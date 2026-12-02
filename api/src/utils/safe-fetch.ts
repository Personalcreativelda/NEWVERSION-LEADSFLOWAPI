// Pedidos HTTP para endereços dados por utilizadores ou por webhooks (webhooks da conta, sync do n8n,
// media-proxy, mídia das mensagens). Só destinos públicos: o IP é verificado no momento da ligação
// (também apanha nomes que resolvem para IPs internos e a troca de DNS a meio) e em cada redirecionamento.
// Antes, uma conta podia pôr o servidor a ler serviços internos (MinIO, ponte de voz, metadados da VPS).
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32],
] as const) blocked.addSubnet(addr, prefix, 'ipv6');

export class UnsafeUrlError extends Error {
  constructor(message = 'Endereço não permitido') { super(message); this.name = 'UnsafeUrlError'; }
}

/** IP interno, de loopback, link-local, reservado ou multicast */
export function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (!family) return true;
  if (family === 6) {
    const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return blocked.check(mapped[1], 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return blocked.check(address, 'ipv4');
}

/** Validação rápida (sem DNS): esquema http(s), sem credenciais no endereço, sem IP interno literal */
export function assertPublicUrlSyntax(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new UnsafeUrlError('Endereço inválido'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UnsafeUrlError('Só endereços http(s)');
  if (url.username || url.password) throw new UnsafeUrlError('Endereço com credenciais não é permitido');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new UnsafeUrlError('Endereço interno não é permitido');
  }
  if (net.isIP(host) && isPrivateAddress(host)) throw new UnsafeUrlError('Endereço interno não é permitido');
  // Nomes sem ponto são serviços da rede interna do Docker (api, minio, voice-bridge…)
  if (!net.isIP(host) && !host.includes('.')) throw new UnsafeUrlError('Endereço interno não é permitido');
  return url;
}

/** lookup que recusa IPs internos (usado na própria ligação, por isso não há troca entre verificar e ligar) */
function safeLookup(hostname: string, options: any, callback: any) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses: any) => {
    if (err) return callback(err);
    const list = (Array.isArray(addresses) ? addresses : [{ address: addresses, family: options?.family || 4 }]) as { address: string; family: number }[];
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (!list.length || bad) return callback(new UnsafeUrlError('Endereço interno não é permitido'));
    if (options?.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

/**
 * Mídia de mensagens (URL vindo de webhooks): data: URI, o nosso armazenamento e a Evolution vão
 * diretos; qualquer outro endereço só se for público. Antes o URL vinha do corpo de webhooks sem
 * autenticação e era descarregado sem restrição.
 */
export async function fetchMedia(raw: string, timeoutMs = 60_000): Promise<Response> {
  if (raw.startsWith('data:')) return fetch(raw);
  const { isStorageUrl } = await import('./storage-urls');
  let evolution = false;
  try {
    const evolutionHost = process.env.EVOLUTION_API_URL ? new URL(process.env.EVOLUTION_API_URL).hostname.toLowerCase() : '';
    evolution = !!evolutionHost && new URL(raw).hostname.toLowerCase() === evolutionHost;
  } catch { /* URL inválido: safeFetch recusa */ }
  if (isStorageUrl(raw) || evolution) return fetch(raw, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  return safeFetch(raw, { timeoutMs, maxBytes: 60 * 1024 * 1024 });
}

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

function requestOnce(url: URL, opts: SafeFetchOptions): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const maxBytes = opts.maxBytes ?? 25 * 1024 * 1024;
    const req = lib.request(url, {
      method: opts.method || 'GET',
      headers: opts.headers,
      lookup: safeLookup as any,
      timeout: opts.timeoutMs ?? 15_000,
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) { req.destroy(new Error('Resposta demasiado grande')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Tempo esgotado')));
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

/**
 * fetch para endereços externos: devolve um Response normal. Lança UnsafeUrlError para destinos internos.
 * Redirecionamentos são seguidos à mão (até 3), cada um verificado da mesma forma.
 */
export async function safeFetch(raw: string, opts: SafeFetchOptions = {}): Promise<Response> {
  let url = assertPublicUrlSyntax(raw);
  let method = opts.method || 'GET';
  let body = opts.body;
  for (let hop = 0; hop <= (opts.maxRedirects ?? 3); hop++) {
    const res = await requestOnce(url, { ...opts, method, body });
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      url = assertPublicUrlSyntax(new URL(String(res.headers.location), url).toString());
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) { method = 'GET'; body = undefined; }
      continue;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) v.forEach((x) => headers.append(k, x)); else headers.set(k, String(v));
    }
    const noBody = res.status === 204 || res.status === 304 || (res.status >= 100 && res.status < 200);
    return new Response(noBody ? null : new Uint8Array(res.body), { status: res.status || 502, headers });
  }
  throw new UnsafeUrlError('Demasiados redirecionamentos');
}
