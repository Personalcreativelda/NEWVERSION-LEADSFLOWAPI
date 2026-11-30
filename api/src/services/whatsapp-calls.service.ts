// Chamadas do WhatsApp Business atendidas por um agente de voz (ElevenLabs), pela API de chamadas
// da Meta (Cloud API Calling). O áudio passa pela ponte de voz (voice-bridge/, serviço à parte):
//
//   Meta ──webhook "calls" (connect, oferta SDP)──► API ──POST /calls──► ponte (resposta SDP)
//   API ──pre_accept + accept (resposta SDP)──► Meta;  API ──POST /calls/:id/start──► ponte
//   Meta ──webhook "terminate"──► API ──DELETE /calls/:id──► ponte ──aviso de fim──► API
//
// Desligado por omissão: WHATSAPP_CALLS_ENABLED=true só depois de validar uma chamada real.
// Cada número (canal whatsapp_cloud) guarda em settings.whatsapp_calls { enabled, voice_agent_id }.
// O histórico fica em voice_agent_calls (direction 'inbound', metadata.source 'whatsapp_call').
import { timingSafeEqual } from 'crypto';
import { query } from '../database/connection';
import { callAllowance, callerBlocked, notifyUsageThresholds } from './voice-usage.service';
import { notificationsService } from './notifications.service';
import { getWebSocketService } from './websocket.service';
import { cloudChannelForNumber } from './channels.service';
import { releaseWaitingCallbacks, retryIfUnanswered } from './voice-followup.service';
import { cloudRecipient, sendCloudTemplate } from './whatsapp-cloud.service';
import { SERVICE_WINDOW_MS } from './whatsapp-window.service';
import { callContext, callMemory, defaultToolGroups, noteCallInConversation, toolsPrompt, voiceToolIds } from './voice-tools.service';

// A API de chamadas não existe em versões antigas da Graph API
const GRAPH = 'https://graph.facebook.com/v23.0';
const ELEVEN = 'https://api.elevenlabs.io/v1';
const TIMEOUT_MS = 15_000;
// Aviso fixo antes do agente: só com WHATSAPP_CALLS_DISCLOSURE definido. Por omissão quem fala primeiro é o
// agente, com a primeira frase que o cliente escreveu (o aviso + "Olá" do agente repetia a saudação).
const DISCLOSURE_TEXT = (process.env.WHATSAPP_CALLS_DISCLOSURE || '').trim();

export const callsEnabled = () => process.env.WHATSAPP_CALLS_ENABLED === 'true';
const bridgeUrl = () => (process.env.VOICE_BRIDGE_URL || '').replace(/\/$/, '');
const bridgeToken = () => process.env.VOICE_BRIDGE_TOKEN || '';
export const bridgeConfigured = () => !!(bridgeUrl() && bridgeToken());

/** O pedido vem da ponte de voz (mesmo token partilhado) */
export function isBridgeRequest(authorization: string | undefined): boolean {
  const expected = Buffer.from(`Bearer ${bridgeToken()}`);
  const got = Buffer.from(String(authorization || ''));
  return !!bridgeToken() && got.length === expected.length && timingSafeEqual(got, expected);
}

export class WhatsAppCallError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

// ── Meta ─────────────────────────────────────────────────────────────────────
async function graph(path: string, token: string, body: unknown) {
  const res = await fetch(`${GRAPH}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    const e = data?.error || {};
    console.error(`[WhatsAppCalls] Meta ${path}: ${e.code} ${e.message}`, JSON.stringify(e.error_data || {}));
    throw new WhatsAppCallError(META_ERRORS[e.code] || e.error_data?.details || e.message || `Erro ${res.status} da Meta`, 422);
  }
  return data;
}

// Erros da API de chamadas com o que a pessoa tem de fazer (developers.facebook.com → calling/troubleshooting)
const META_ERRORS: Record<number, string> = {
  131047: 'O cliente não escreveu nas últimas 24 horas. Peça-lhe que mande uma mensagem e depois peça autorização.',
  138015: 'A Meta só liga as chamadas em números com limite de 2000 conversas por dia ou mais. Veja o limite do número no Gestor do WhatsApp.',
  138018: 'Falta subscrever as chamadas no webhook do WhatsApp Business.',
  138014: 'A Meta desativou as chamadas neste número por agora, por causa da qualidade.',
  131055: 'Este número está configurado para chamadas por SIP.',
  // Chamadas feitas pela empresa
  138000: 'As chamadas não estão ativas neste número. Ative "Atender" no número primeiro.',
  138001: 'Este contacto não pode receber chamadas do WhatsApp (número sem WhatsApp ou app desatualizada).',
  138003: 'Já há uma chamada em curso com este contacto.',
  138005: 'Demasiadas chamadas seguidas. Tente daqui a pouco.',
  138006: 'Este cliente ainda não autorizou chamadas. Peça autorização primeiro.',
  138009: 'Já pediu autorização a este cliente recentemente (máximo 1 por dia e 2 por semana).',
  138012: 'Chegou ao limite de chamadas feitas deste número nas últimas 24 horas.',
  138013: 'Este número não pode fazer chamadas pelo WhatsApp.',
  138017: 'Este cliente já autorizou chamadas.',
  138037: 'Chegou ao limite de chamadas deste número nas últimas 24 horas.',
};

async function graphGet(path: string, token: string) {
  const res = await fetch(`${GRAPH}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    const e = data?.error || {};
    throw new WhatsAppCallError(META_ERRORS[e.code] || e.message || `Erro ${res.status} da Meta`, 422);
  }
  return data;
}

const callAction = (phoneId: string, token: string, callId: string, action: string, sdp?: string) =>
  graph(`/${encodeURIComponent(phoneId)}/calls`, token, {
    messaging_product: 'whatsapp',
    call_id: callId,
    action,
    ...(sdp ? { session: { sdp_type: 'answer', sdp } } : {}),
  });

/** Liga ou desliga as chamadas no número (o ícone de chamada aparece aos clientes quando ligado) */
export async function setNumberCalling(phoneId: string, token: string, enabled: boolean) {
  return graph(`/${encodeURIComponent(phoneId)}/settings`, token, {
    calling: enabled
      ? { status: 'enabled', call_icon_visibility: 'DEFAULT', callback_permission_status: 'ENABLED' }
      : { status: 'disabled' },
  });
}

// ── Ponte ────────────────────────────────────────────────────────────────────
async function bridge(method: string, path: string, body?: unknown) {
  const res = await fetch(`${bridgeUrl()}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken()}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new WhatsAppCallError(data?.error || `Ponte de voz: erro ${res.status}`, 502);
  return data;
}

/** Som de fundo de um agente (call_config.ambience): tipo, volume e teclado durante as ações */
export const AMBIENCE_TYPES = ['none', 'sala', 'escritorio', 'atendimento', 'cafe'] as const;
export const AMBIENCE_VOLUMES = ['baixo', 'medio', 'alto'] as const;
export type AgentAmbience = { type: string; volume: string; typing: boolean };
export function readAmbience(v: any): AgentAmbience {
  const type = AMBIENCE_TYPES.includes(v?.type) ? String(v.type) : 'none';
  const volume = AMBIENCE_VOLUMES.includes(v?.volume) ? String(v.volume) : 'medio';
  return { type, volume, typing: !!v?.typing };
}

/** Pré-visualização do som de fundo (WAV da ponte) */
export async function ambiencePreview(input: any): Promise<Buffer> {
  if (!bridgeConfigured()) throw new WhatsAppCallError('Som de fundo indisponível de momento', 503);
  const a = readAmbience({ ...input, typing: input?.typing === true || input?.typing === '1' || input?.typing === 'true' });
  const qs = new URLSearchParams({ type: a.type, volume: a.volume, typing: a.typing ? '1' : '0' });
  const res = await fetch(`${bridgeUrl()}/ambience/preview?${qs}`, {
    headers: { Authorization: `Bearer ${bridgeToken()}` },
    signal: AbortSignal.timeout(80_000) // a primeira vez o som é gerado,
  });
  if (!res.ok) throw new WhatsAppCallError('Não foi possível gerar o som de fundo', 502);
  return Buffer.from(await res.arrayBuffer());
}

// ── ElevenLabs ───────────────────────────────────────────────────────────────
const platformKey = () => process.env.ELEVENLABS_API_KEY || '';

/** Agentes criados na LeadsFlow (managed) vivem na conta ElevenLabs da plataforma; os antigos na do cliente */
async function elevenKey(userId: string, managed = false): Promise<string> {
  if (managed) return platformKey();
  const r = await query('SELECT elevenlabs_api_key FROM users WHERE id = $1', [userId]);
  return r.rows[0]?.elevenlabs_api_key || platformKey();
}

// ── Agentes geridos pela plataforma (o cliente não configura nada do ElevenLabs) ──
export interface ManagedAgentInput {
  name: string;
  instructions: string;
  greeting: string;
  voice_id: string;
  language: string;
  /** Grupos de ações ligados (voice-tools.service TOOL_GROUPS); sem valor = todos */
  tools?: string[];
  /** Colegas de equipa (nome + função): o agente pode passar-lhes a chamada sem o cliente notar */
  team?: { name: string; role: string }[];
}

export const LANGUAGES = ['pt', 'en', 'es', 'fr'] as const;

async function eleven(method: string, path: string, body?: unknown) {
  const key = platformKey();
  if (!key) throw new WhatsAppCallError('Agentes de voz indisponíveis de momento', 503);
  const res = await fetch(`${ELEVEN}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'xi-api-key': key },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data?.detail;
    const msg = typeof detail === 'string' ? detail : detail?.message || (Array.isArray(detail) ? detail.map((d: any) => d.msg).join('; ') : '');
    console.error(`[WhatsAppCalls] ElevenLabs ${method} ${path}: ${res.status}`, msg);
    throw new WhatsAppCallError('Não foi possível guardar o agente de voz', 422);
  }
  return data;
}

const CALL_STYLE = '\n\nEstás numa chamada de voz pelo WhatsApp: responde em frases curtas e naturais, uma ideia de cada vez, '
  + 'sem listas nem formatação. Se não souberes algo, diz que a equipa vai entrar em contacto.'
  + '\nA chamada começa com a tua primeira frase, que já foi dita: não voltes a cumprimentar nem a apresentar-te; '
  + 'continua a conversa a partir da resposta do cliente.';

const SILENCE_END_SECONDS = Number(process.env.VOICE_SILENCE_END_SECONDS) || 20;

/** Instruções completas do agente (as mesmas que ficam no ElevenLabs) */
export function agentPrompt(instructions: string, tools?: unknown, team?: { name: string; role: string }[]) {
  return `${instructions.trim()}${CALL_STYLE}${toolsPrompt(tools)}${teamPrompt(team)}`;
}

/** Colegas a quem pode passar a chamada (só se houver equipa) */
function teamPrompt(team?: { name: string; role: string }[]) {
  if (!team?.length) return '';
  return '\n\nEquipa: quando o pedido do cliente for da área de um colega, usa passar_colega com o nome dele e um resumo '
    + 'do que o cliente quer. Não digas ao cliente que vais passar a chamada: para ele, a conversa continua igual. Colegas:\n'
    + team.map((t) => `- ${t.name}: ${t.role || 'sem função definida'}`).join('\n');
}

/** Grupos de ações efetivos: os escolhidos + "colegas" quando há equipa */
const effectiveTools = (input: ManagedAgentInput) =>
  input.team?.length ? [...(input.tools || defaultToolGroups()), 'colegas'] : input.tools;

/** Corpo do agente no ElevenLabs; toolIds = ferramentas para agir no LeadsFlow (voice-tools.service) */
function agentBody(input: ManagedAgentInput, toolIds: string[] = []) {
  return {
    name: input.name.slice(0, 100),
    conversation_config: {
      agent: {
        // Sempre tool_ids (mesmo vazio): desligar todas as ações tem de as tirar do agente
        prompt: { prompt: agentPrompt(input.instructions, input.tools, input.team), tool_ids: toolIds },
        first_message: input.greeting.trim(),
        language: input.language,
      },
      // Modelos v2.5 aceitam todas as línguas nos agentes de conversa
      tts: { voice_id: input.voice_id, model_id: input.language === 'en' ? 'eleven_flash_v2' : 'eleven_flash_v2_5' },
      // 20 s sem o cliente falar → o agente desliga (não fica a gastar minutos numa linha calada)
      turn: { silence_end_call_timeout: SILENCE_END_SECONDS },
      // Teto do ElevenLabs; o limite real de cada chamada (plano/minutos restantes) é a ponte que corta
      conversation: { max_duration_seconds: 1800 },
    },
    // Guarda o áudio da conversa para o cliente o ouvir no histórico; deixa a ponte trocar a primeira
    // frase e as instruções numa chamada feita pela empresa (o agente liga em vez de atender)
    platform_settings: {
      privacy: { record_voice: true },
      // tts.voice_id: na passagem entre colegas a voz fica a do agente que atendeu (o cliente não nota a troca)
      overrides: { conversation_config_override: { agent: { first_message: true, prompt: { prompt: true } }, tts: { voice_id: true } } },
    },
  };
}

export async function createManagedAgent(input: ManagedAgentInput): Promise<string> {
  const data = await eleven('POST', '/convai/agents/create', agentBody(input, await voiceToolIds(effectiveTools(input))));
  if (!data?.agent_id) throw new WhatsAppCallError('Não foi possível criar o agente de voz', 422);
  return data.agent_id;
}

export async function updateManagedAgent(agentId: string, input: ManagedAgentInput) {
  await eleven('PATCH', `/convai/agents/${encodeURIComponent(agentId)}`, agentBody(input, await voiceToolIds(effectiveTools(input))));
}

/** Monta o agente a partir da linha da base de dados (com os nomes e funções dos colegas) */
export async function agentInputFromRow(a: any): Promise<ManagedAgentInput | null> {
  const cfg = parse(a.call_config);
  const voiceId = parse(a.voice_config).voice_id;
  if (!voiceId || !a.greeting_message) return null;
  const teamIds: string[] = Array.isArray(cfg.team) ? cfg.team.filter((x: any) => x && x !== a.id) : [];
  const team = teamIds.length
    ? (await query(
        `SELECT name, call_config->>'role' AS role FROM voice_agents WHERE user_id = $1 AND id = ANY($2::uuid[])`,
        [a.user_id, teamIds],
      )).rows.map((t: any) => ({ name: t.name, role: t.role || '' }))
    : [];
  return {
    name: a.name, instructions: a.instructions || '', greeting: a.greeting_message, voice_id: voiceId,
    language: String(a.language || 'pt').slice(0, 2), tools: cfg.tools, team,
  };
}

/** Atualiza no ElevenLabs os agentes que têm este como colega (nome ou função mudaram) */
export async function refreshTeammates(userId: string, agentId: string): Promise<void> {
  const rows = (await query(
    `SELECT * FROM voice_agents WHERE user_id = $1 AND id <> $2 AND call_config->'team' ? $2
        AND call_config->>'managed' = 'true' AND call_config->>'elevenlabs_agent_id' IS NOT NULL`,
    [userId, agentId],
  )).rows;
  for (const a of rows) {
    const input = await agentInputFromRow(a);
    if (input) await updateManagedAgent(parse(a.call_config).elevenlabs_agent_id, input).catch((err) => console.warn('[WhatsAppCalls] Colega:', err?.message));
  }
}

/** Sessão do ElevenLabs para um agente (usada na passagem entre colegas a meio da chamada) */
export async function agentSessionUrl(userId: string, agentRow: any): Promise<string> {
  const call = parse(agentRow.call_config);
  if (!call.elevenlabs_agent_id) throw new WhatsAppCallError('O colega ainda não está pronto');
  const apiKey = await elevenKey(userId, !!call.managed);
  if (!apiKey) throw new WhatsAppCallError('Agentes de voz indisponíveis de momento', 503);
  return signedUrl(apiKey, call.elevenlabs_agent_id);
}

/** Sobe quando CALL_STYLE/agentBody mudam: os agentes com versão anterior são atualizados ao arrancar */
export const AGENT_PROMPT_VERSION = 8;

export async function resyncManagedAgents(): Promise<void> {
  if (!platformKey()) return;
  const rows = (await query(
    `SELECT id, user_id, name, instructions, greeting_message, language, voice_config, call_config FROM voice_agents
      WHERE call_config->>'managed' = 'true' AND call_config->>'elevenlabs_agent_id' IS NOT NULL
        AND COALESCE((call_config->>'prompt_v')::int, 1) < $1`,
    [AGENT_PROMPT_VERSION],
  )).rows;
  for (const a of rows) {
    try {
      const input = await agentInputFromRow(a);
      if (!input) continue;
      await updateManagedAgent(parse(a.call_config).elevenlabs_agent_id, input);
      await query(
        `UPDATE voice_agents SET call_config = call_config || $2::jsonb WHERE id = $1`,
        [a.id, JSON.stringify({ prompt_v: AGENT_PROMPT_VERSION })],
      );
    } catch (err: any) {
      console.warn(`[WhatsAppCalls] Agente ${a.id} não atualizado:`, err?.message);
    }
  }
  if (rows.length) console.log(`[WhatsAppCalls] ${rows.length} agente(s) de voz atualizados para a versão ${AGENT_PROMPT_VERSION}`);
}

export async function deleteManagedAgent(agentId: string) {
  await eleven('DELETE', `/convai/agents/${encodeURIComponent(agentId)}`).catch(() => {});
}

/** Vozes prontas da biblioteca (nunca as vozes clonadas da conta da plataforma) */
let voicesCache: { at: number; voices: any[] } | null = null;
export async function listVoices() {
  if (voicesCache && Date.now() - voicesCache.at < 3600_000) return voicesCache.voices;
  const data = await eleven('GET', '/voices');
  const voices = (data?.voices || [])
    .filter((v: any) => v.category === 'premade' || v.category === 'professional')
    .map((v: any) => ({
      voice_id: v.voice_id,
      name: v.name,
      gender: v.labels?.gender || null,
      accent: v.labels?.accent || null,
      preview_url: v.preview_url || null,
    }));
  voicesCache = { at: Date.now(), voices };
  return voices;
}

async function signedUrl(apiKey: string, agentId: string): Promise<string> {
  const res = await fetch(`${ELEVEN}/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(agentId)}`, {
    headers: { 'xi-api-key': apiKey },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data?.signed_url) throw new WhatsAppCallError(data?.detail?.message || 'O ElevenLabs recusou o agente', 422);
  return data.signed_url;
}

// O aviso "está a falar com uma IA" é dito pela ponte antes do agente (não depende de overrides no agente)
const disclosureCache = new Map<string, string>();
async function disclosureAudio(apiKey: string, voiceId: string | null): Promise<{ audioBase64: string; format: string } | null> {
  const voice = voiceId || process.env.ELEVENLABS_DEFAULT_VOICE_ID;
  if (!voice || !DISCLOSURE_TEXT) return null;
  const key = `${voice}|${DISCLOSURE_TEXT}`;
  const cached = disclosureCache.get(key);
  if (cached) return { audioBase64: cached, format: 'pcm_16000' };
  const res = await fetch(`${ELEVEN}/text-to-speech/${encodeURIComponent(voice)}?output_format=pcm_16000`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'xi-api-key': apiKey },
    body: JSON.stringify({ text: DISCLOSURE_TEXT, model_id: 'eleven_multilingual_v2' }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const b64 = Buffer.from(await res.arrayBuffer()).toString('base64');
  if (disclosureCache.size > 50) disclosureCache.clear();
  disclosureCache.set(key, b64);
  return { audioBase64: b64, format: 'pcm_16000' };
}

async function fetchConversation(apiKey: string, conversationId: string) {
  const res = await fetch(`${ELEVEN}/convai/conversations/${encodeURIComponent(conversationId)}`, {
    headers: { 'xi-api-key': apiKey },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return res.ok ? res.json() : null;
}

// ── Dados ────────────────────────────────────────────────────────────────────
const parse = (v: any) => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return {}; } })() : v || {});
const digits = (s: string) => String(s || '').replace(/\D/g, '');

/** Espera no máximo `ms` (a memória do cliente não pode atrasar o atender) */
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);
}

/** Conversas do ElevenLabs de uma chamada (uma por agente, com passagens entre colegas) */
function conversationIdsOf(result: any): string[] {
  const list = Array.isArray(result?.conversationIds) ? result.conversationIds : [];
  const ids = [...list, result?.conversationId].filter((x) => typeof x === 'string' && x);
  return [...new Set(ids)] as string[];
}

const channelForNumber = (phoneId: string) => cloudChannelForNumber(phoneId, { activeOnly: true });

/** Pela id da Meta (wacid…) ou pela chave da ponte (chamadas feitas usam a id da linha) */
async function callRow(callId: string) {
  if (!callId) return null;
  const r = await query(
    `SELECT * FROM voice_agent_calls
      WHERE (call_provider_id = $1 OR metadata->>'bridge_key' = $1) AND metadata->>'source' = 'whatsapp_call'
      ORDER BY created_at DESC LIMIT 1`,
    [callId],
  );
  return r.rows[0] || null;
}

/** Chave da sessão na ponte: a id da Meta nas recebidas, a id da linha nas feitas */
const bridgeKey = (row: any, fallback: string) => parse(row?.metadata).bridge_key || fallback;

async function findLeadByPhone(userId: string, phone: string) {
  if (phone.length < 7) return null;
  return (await query(
    `SELECT id, name FROM leads WHERE user_id = $1
        AND (RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 9) = $2
          OR RIGHT(regexp_replace(COALESCE(whatsapp, ''), '\\D', '', 'g'), 9) = $2) LIMIT 1`,
    [userId, phone.slice(-9)],
  )).rows[0] || null;
}

/**
 * Conversas possíveis para um número escrito à mão.
 *
 * O wa_id recebido da Meta é a referência principal. O telefone do lead pode estar sem indicativo
 * ou ter uma formatação diferente, por isso só usamos os últimos dígitos como último recurso.
 * Também procuramos noutros números empresariais com chamadas ativas: a janela e a autorização
 * pertencem ao par contacto + número empresarial.
 */
async function matchingCallConversations(userId: string, preferredChannelId: string, phone: string) {
  const exactJid = `${phone}@s.whatsapp.net`;
  const r = await query(
    `WITH candidates AS (
       SELECT c.id, c.channel_id, c.remote_jid, c.lead_id, c.metadata,
              ch.credentials, ch.settings,
              l.phone AS lead_phone, l.whatsapp AS lead_whatsapp,
              (SELECT MAX(m.created_at)
                 FROM messages m
                WHERE m.conversation_id = c.id AND m.direction = 'in') AS last_in,
              CASE
                WHEN c.remote_jid = $4 THEN 3
                WHEN regexp_replace(split_part(c.remote_jid, '@', 1), '\\D', '', 'g') = $3
                  OR regexp_replace(COALESCE(c.metadata->>'phone', ''), '\\D', '', 'g') = $3
                  OR regexp_replace(COALESCE(l.phone, ''), '\\D', '', 'g') = $3
                  OR regexp_replace(COALESCE(l.whatsapp, ''), '\\D', '', 'g') = $3 THEN 2
                ELSE 1
              END AS match_rank
         FROM conversations c
         JOIN channels ch ON ch.id = c.channel_id AND ch.user_id = $1
         LEFT JOIN leads l ON l.id = c.lead_id AND l.user_id = $1
        WHERE c.user_id = $1
          AND ch.type = 'whatsapp_cloud' AND ch.status = 'active'
          AND (c.channel_id = $2 OR ch.settings->'whatsapp_calls'->>'enabled' = 'true')
          AND c.remote_jid LIKE '%@s.whatsapp.net'
          AND $3 <> ''
          AND (
            c.remote_jid = $4
            OR regexp_replace(split_part(c.remote_jid, '@', 1), '\\D', '', 'g') = $3
            OR regexp_replace(COALESCE(c.metadata->>'phone', ''), '\\D', '', 'g') = $3
            OR regexp_replace(COALESCE(l.phone, ''), '\\D', '', 'g') = $3
            OR regexp_replace(COALESCE(l.whatsapp, ''), '\\D', '', 'g') = $3
            OR (LENGTH($3) >= 8 AND (
              RIGHT(regexp_replace(split_part(c.remote_jid, '@', 1), '\\D', '', 'g'), LEAST(9, LENGTH($3))) = RIGHT($3, LEAST(9, LENGTH($3)))
              OR RIGHT(regexp_replace(COALESCE(c.metadata->>'phone', ''), '\\D', '', 'g'), LEAST(9, LENGTH($3))) = RIGHT($3, LEAST(9, LENGTH($3)))
              OR RIGHT(regexp_replace(COALESCE(l.phone, ''), '\\D', '', 'g'), LEAST(9, LENGTH($3))) = RIGHT($3, LEAST(9, LENGTH($3)))
              OR RIGHT(regexp_replace(COALESCE(l.whatsapp, ''), '\\D', '', 'g'), LEAST(9, LENGTH($3))) = RIGHT($3, LEAST(9, LENGTH($3)))
            ))
          )
     )
     SELECT * FROM candidates
      ORDER BY match_rank DESC, (last_in > NOW() - INTERVAL '24 hours') DESC,
               (channel_id = $2) DESC, last_in DESC NULLS LAST
      LIMIT 10`,
    [userId, preferredChannelId, phone, exactJid],
  );
  return r.rows;
}

interface ResolvedCallTarget {
  channel: any;
  phoneId: string;
  token: string;
  to: string;
  conversation: any | null;
  windowOpen: boolean;
}

// ── Eventos ──────────────────────────────────────────────────────────────────
export class WhatsAppCallsService {
  /** Webhook "calls" do WhatsApp Business. Nunca lança: os erros ficam no registo. */
  async handleCallsChange(value: any): Promise<void> {
    if (!callsEnabled() || !bridgeConfigured()) return;
    const phoneId = String(value?.metadata?.phone_number_id || '');
    for (const st of value?.statuses || []) {
      if (st?.type === 'call' || st?.id) await this.onOutboundStatus(st).catch((err) => console.error('[WhatsAppCalls] estado:', err?.message));
    }
    for (const call of value?.calls || []) {
      try {
        if (call.event === 'connect' && call.direction === 'BUSINESS_INITIATED') {
          await this.onOutboundAnswered(call);
        } else if (call.event === 'connect' && call.session?.sdp) {
          await this.onConnect(phoneId, call, value?.contacts?.[0]);
        } else if (call.event === 'terminate') {
          await this.onTerminate(call);
        }
      } catch (err: any) {
        console.error(`[WhatsAppCalls] ${call?.event} ${call?.id}:`, err?.message || err);
      }
    }
  }

  private async onConnect(phoneId: string, call: any, contact: any) {
    if (await callRow(call.id)) return; // a Meta reenviou o evento
    const channel = await channelForNumber(phoneId);
    if (!channel) return;
    const token: string = channel.credentials?.access_token || '';
    const cfg = parse(channel.settings).whatsapp_calls || {};
    if (!cfg.enabled || !cfg.voice_agent_id || !token) {
      if (token) await callAction(phoneId, token, call.id, 'reject').catch(() => {});
      return;
    }

    const agentRes = await query('SELECT * FROM voice_agents WHERE id = $1 AND user_id = $2', [cfg.voice_agent_id, channel.user_id]);
    const agent = agentRes.rows[0];
    if (!agent) { // agente apagado depois de escolhido
      await callAction(phoneId, token, call.id, 'reject').catch(() => {});
      return;
    }
    const agentId: string | undefined = parse(agent.call_config).elevenlabs_agent_id;
    const from = digits(call.from || contact?.wa_id || '');
    const lead = await findLeadByPhone(channel.user_id, from);
    const baseMeta = {
      source: 'whatsapp_call', channel_id: channel.id, phone_number_id: phoneId, bridge_key: call.id,
      caller_name: contact?.profile?.name || null, managed: !!parse(agent.call_config).managed,
    };

    // Minutos do plano esgotados, ou o mesmo número a ligar sem parar: recusa sem gastar o agente
    const allowance = await callAllowance(channel.user_id);
    const blocked = allowance.ok && await callerBlocked(channel.user_id, from);
    if (!allowance.ok || blocked) {
      await callAction(phoneId, token, call.id, 'reject').catch(() => {});
      await query(
        `INSERT INTO voice_agent_calls (voice_agent_id, user_id, phone_number, direction, status, lead_id, call_provider_id, metadata, started_at, ended_at)
         VALUES ($1, $2, $3, 'inbound', 'rejected', $4, $5, $6, NOW(), NOW())`,
        [agent.id, channel.user_id, from || 'desconhecido', lead?.id || null, call.id,
          JSON.stringify({ ...baseMeta, reject_reason: !allowance.ok ? allowance.code : 'CALLER_LIMIT' })],
      );
      if (!allowance.ok) void notifyUsageThresholds(channel.user_id);
      return;
    }

    const row = (await query(
      `INSERT INTO voice_agent_calls (voice_agent_id, user_id, phone_number, direction, status, lead_id, call_provider_id, metadata, started_at)
       VALUES ($1, $2, $3, 'inbound', 'ringing', $4, $5, $6, NOW()) RETURNING id`,
      [agent.id, channel.user_id, from || 'desconhecido', lead?.id || null, call.id, JSON.stringify(baseMeta)],
    )).rows[0];
    // Memória do cliente (WhatsApp, funil, notas, marcações): o agente recebe-a em silêncio ao atender
    const memory = callContext(call.id).then((c) => (c ? callMemory(c) : '')).catch(() => '');

    const fail = async (message: string) => {
      await callAction(phoneId, token, call.id, 'reject').catch(() => {});
      await bridge('DELETE', `/calls/${encodeURIComponent(call.id)}?reason=failed`).catch(() => {});
      await query(
        `UPDATE voice_agent_calls SET status = 'failed', ended_at = NOW(), metadata = metadata || $2::jsonb WHERE id = $1`,
        [row.id, JSON.stringify({ error: message.slice(0, 300) })],
      );
    };

    try {
      if (!agentId) throw new WhatsAppCallError('O agente de voz não tem um agente ElevenLabs');
      const apiKey = await elevenKey(channel.user_id, !!parse(agent.call_config).managed);
      if (!apiKey) throw new WhatsAppCallError('Sem chave do ElevenLabs');
      const [url, disclosure] = await Promise.all([
        signedUrl(apiKey, agentId),
        disclosureAudio(apiKey, parse(agent.voice_config).voice_id || null).catch(() => null),
      ]);

      const answer = await bridge('POST', '/calls', {
        callId: call.id,
        sdp: call.session.sdp,
        signedUrl: url,
        disclosure,
        dynamicVariables: { caller_number: from, caller_name: contact?.profile?.name || '' },
        contextText: await withTimeout(memory, 2000, ''),
        ambience: readAmbience(parse(agent.call_config).ambience),
        maxSeconds: allowance.maxSeconds,
      });
      await callAction(phoneId, token, call.id, 'pre_accept', answer.sdp);
      await callAction(phoneId, token, call.id, 'accept', answer.sdp);
      await bridge('POST', `/calls/${encodeURIComponent(call.id)}/start`);
      await query(`UPDATE voice_agent_calls SET status = 'answered', started_at = NOW() WHERE id = $1`, [row.id]);
    } catch (err: any) {
      await fail(String(err?.message || 'Não foi possível atender'));
      throw err;
    }
  }

  private async onTerminate(call: any) {
    const row = await callRow(call.id) || await callRow(String(call.biz_opaque_callback_data || ''));
    await bridge('DELETE', `/calls/${encodeURIComponent(bridgeKey(row, call.id))}?reason=terminate`).catch(() => {});
    if (!row) return;
    if (row.status === 'rejected') return;
    const status = call.status === 'FAILED' ? 'failed'
      : ['ringing', 'initiated'].includes(row.status) ? 'no-answer' : 'completed';
    await query(
      `UPDATE voice_agent_calls
          SET status = CASE WHEN status = 'failed' THEN status ELSE $2 END,
              duration_seconds = GREATEST(duration_seconds, $3), ended_at = COALESCE(ended_at, NOW()),
              metadata = metadata || $4::jsonb
        WHERE id = $1`,
      [row.id, status, Number(call.duration) || 0, JSON.stringify({ meta_status: call.status || null })],
    );
    // Chamada feita que não foi atendida: volta a tentar mais tarde (voice-followup.service)
    if (status === 'no-answer' && row.direction === 'outbound') void retryIfUnanswered(row.id);
  }

  /** Resolve o wa_id e o número empresarial a partir da conversa real, quando ela existe. */
  private async resolveCallTargets(userId: string, channelId: string, toRaw: string) {
    const typed = digits(toRaw);
    if (typed.length < 8) throw new WhatsAppCallError('Número inválido. Use o indicativo do país (ex.: 258…).');

    const selectedChannel = await this.callChannel(userId, channelId);
    const rows = await matchingCallConversations(userId, channelId, typed);

    // Um número sem indicativo pode coincidir pelos últimos dígitos. Só aceitamos esse fallback
    // quando todas as coincidências apontam para o mesmo wa_id, para nunca enviar ao contacto errado.
    const exactRows = rows.filter((row: any) => Number(row.match_rank) >= 2);
    const suffixRows = rows.filter((row: any) => Number(row.match_rank) === 1);
    const suffixRecipients = new Set(suffixRows.map((row: any) => cloudRecipient(row.remote_jid)));
    const usableRows = exactRows.length ? exactRows : suffixRecipients.size === 1 ? suffixRows : [];

    const fromRow = (row: any): ResolvedCallTarget | null => {
      const credentials = parse(row.credentials);
      const phoneId = String(credentials.phone_number_id || '');
      const token = String(credentials.access_token || '');
      if (!phoneId || !token) return null;
      const metadata = parse(row.metadata);
      const to = cloudRecipient(row.remote_jid, metadata.phone || row.lead_phone || row.lead_whatsapp || typed);
      const lastIn = row.last_in ? new Date(row.last_in).getTime() : 0;
      return {
        channel: { id: row.channel_id, credentials, settings: parse(row.settings) },
        phoneId,
        token,
        to: to || typed,
        conversation: row,
        windowOpen: lastIn > Date.now() - SERVICE_WINDOW_MS,
      };
    };

    const selectedRow = usableRows.find((row: any) => String(row.channel_id) === channelId);
    const selectedFromConversation = selectedRow ? fromRow(selectedRow) : null;
    const selected: ResolvedCallTarget = selectedFromConversation || {
      ...selectedChannel,
      to: typed,
      conversation: null,
      windowOpen: false,
    };
    const open = usableRows.map(fromRow).find((target): target is ResolvedCallTarget => !!target?.windowOpen) || null;
    return { selected, open };
  }

  /** A ponte terminou a sessão: guarda a transcrição; se foi o agente a desligar, termina a chamada na Meta */
  async onBridgeEnded(result: any): Promise<void> {
    const row = await callRow(String(result?.callId || ''));
    if (!row) return;
    if (parse(row.metadata).human_requested_at) getWebSocketService()?.emitToUser(row.user_id, 'voice:human_done', { callId: row.id });
    const lines = Array.isArray(result.transcript)
      ? result.transcript.map((t: any) => `${t.role === 'agent' ? 'Agente' : 'Cliente'}: ${t.message}`).join('\n')
      : null;
    await query(
      `UPDATE voice_agent_calls
          SET voice_provider_id = COALESCE($2, voice_provider_id), transcript = COALESCE($3, transcript),
              duration_seconds = GREATEST(duration_seconds, $4), ended_at = COALESCE(ended_at, NOW()),
              status = CASE WHEN status = 'answered' THEN 'completed' ELSE status END,
              metadata = metadata || $5::jsonb
        WHERE id = $1`,
      [row.id, result.conversationId || null, lines, Number(result.durationSecs) || 0,
        JSON.stringify({
          bridge_reason: result.reason || null, bridge_stats: result.stats || null,
          // Uma conversa do ElevenLabs por agente (passagens entre colegas): gravação e transcrição juntam-nas
          conversation_ids: conversationIdsOf(result),
        })],
    );

    const meta = parse(row.metadata);
    if (['agent_closed', 'max_duration', 'media_failed', 'human_left', 'human_failed'].includes(result.reason) && meta.phone_number_id) {
      const ch = (await query('SELECT * FROM channels WHERE id = $1', [meta.channel_id])).rows[0];
      const token = ch?.credentials?.access_token;
      if (token) await callAction(meta.phone_number_id, token, row.call_provider_id, 'terminate').catch(() => {});
    }

    // Transcrição final, duração e custo do ElevenLabs (prontos uns segundos depois)
    const convIds = conversationIdsOf(result);
    if (convIds.length) {
      setTimeout(() => {
        void this.syncConversation(row.id, row.user_id, convIds, !!meta.managed).then(() => noteCallInConversation(row.id));
      }, 20_000).unref?.();
    } else {
      void noteCallInConversation(row.id);
    }
    void notifyUsageThresholds(row.user_id).catch(() => {});
  }

  // ── Chamadas feitas pela empresa ──────────────────────────────────────────
  /**
   * O agente liga a um cliente. A Meta exige autorização do cliente (pedido por mensagem, válida 7 dias).
   * Ordem: oferta SDP da ponte → "connect" na Meta → (o cliente atende) webhook connect com a resposta SDP
   * → ponte liga o agente. A chave da sessão na ponte é a id da linha (a da Meta só chega depois).
   */
  async startOutbound(userId: string, input: {
    channel_id: string; voice_agent_id: string; to: string; greeting: string; purpose?: string;
    /** Dados extra da linha (ex.: chamada agendada que a originou) */
    extraMeta?: Record<string, unknown>;
  }) {
    if (!callsEnabled() || !bridgeConfigured()) throw new WhatsAppCallError('Ainda não disponível', 403);
    const greeting = String(input.greeting || '').trim();
    if (!greeting) throw new WhatsAppCallError('Escreva a primeira frase');
    const purpose = String(input.purpose || '').trim().slice(0, 1500);

    const targets = await this.resolveCallTargets(userId, input.channel_id, input.to);
    let target = targets.selected;
    if (!parse(target.channel.settings).whatsapp_calls?.enabled) {
      throw new WhatsAppCallError('Ative as chamadas neste número primeiro (secção Números)');
    }
    const agent = (await query('SELECT * FROM voice_agents WHERE id = $1 AND user_id = $2', [input.voice_agent_id, userId])).rows[0];
    const call = parse(agent?.call_config);
    if (!agent || !call.elevenlabs_agent_id) throw new WhatsAppCallError('Escolha um agente', 404);

    const allowance = await callAllowance(userId);
    if (!allowance.ok) throw Object.assign(new WhatsAppCallError(allowance.reason, 403), { code: allowance.code });

    let permission = await this.permissionStatus(target.phoneId, target.token, target.to);
    if (!permission.can_call && targets.open
      && (targets.open.channel.id !== target.channel.id || targets.open.to !== target.to)) {
      target = targets.open;
      permission = await this.permissionStatus(target.phoneId, target.token, target.to);
    }
    if (!permission.can_call) {
      throw Object.assign(new WhatsAppCallError('Este cliente ainda não autorizou chamadas', 409), {
        code: 'NEEDS_PERMISSION', can_request: permission.can_request,
        channel_id: target.channel.id, to: target.to,
      });
    }

    const { channel, phoneId, token, to } = target;
    const lead = await findLeadByPhone(userId, to);
    const row = (await query(
      `INSERT INTO voice_agent_calls (voice_agent_id, user_id, phone_number, direction, status, lead_id, metadata)
       VALUES ($1, $2, $3, 'outbound', 'initiated', $4, $5) RETURNING id`,
      [agent.id, userId, to, lead?.id || null,
        JSON.stringify({
          source: 'whatsapp_call', channel_id: channel.id, phone_number_id: phoneId,
          conversation_id: target.conversation?.id || null, managed: !!call.managed,
          caller_name: lead?.name || null, purpose: purpose || null, ...(input.extraMeta || {}),
        })],
    )).rows[0];
    await query(`UPDATE voice_agent_calls SET metadata = metadata || $2::jsonb WHERE id = $1`, [row.id, JSON.stringify({ bridge_key: row.id })]);
    const memory = callContext(row.id).then((c) => (c ? callMemory(c) : '')).catch(() => '');

    try {
      const apiKey = await elevenKey(userId, !!call.managed);
      if (!apiKey) throw new WhatsAppCallError('Agentes de voz indisponíveis de momento', 503);
      const url = await signedUrl(apiKey, call.elevenlabs_agent_id);
      const outboundNote = '\n\nEsta chamada foi feita por ti: foste tu que ligaste ao cliente, ele não te ligou. '
        + 'Se a pessoa não puder falar agora, agradece e despede-te.'
        + (purpose ? `\nObjetivo desta chamada: ${purpose}` : '');
      const offer = await bridge('POST', '/calls/outbound', {
        callId: row.id,
        signedUrl: url,
        dynamicVariables: { caller_number: to, caller_name: lead?.name || '' },
        conversationOverride: { agent: { first_message: greeting.slice(0, 500), prompt: { prompt: agentPrompt(agent.instructions || '', call.tools, (await agentInputFromRow(agent))?.team) + outboundNote } } },
        contextText: await withTimeout(memory, 2000, ''),
        ambience: readAmbience(call.ambience),
        maxSeconds: allowance.maxSeconds,
      });
      const res = await graph(`/${encodeURIComponent(phoneId)}/calls`, token, {
        messaging_product: 'whatsapp',
        to,
        action: 'connect',
        session: { sdp_type: 'offer', sdp: offer.sdp },
        biz_opaque_callback_data: row.id,
      });
      const wacid = res?.calls?.[0]?.id || null;
      await query(`UPDATE voice_agent_calls SET call_provider_id = $2, status = 'ringing' WHERE id = $1`, [row.id, wacid]);
      return { id: row.id };
    } catch (err: any) {
      await bridge('DELETE', `/calls/${encodeURIComponent(row.id)}?reason=failed`).catch(() => {});
      await query(
        `UPDATE voice_agent_calls SET status = 'failed', ended_at = NOW(), metadata = metadata || $2::jsonb WHERE id = $1`,
        [row.id, JSON.stringify({ error: String(err?.message || 'Não foi possível ligar').slice(0, 300) })],
      );
      throw err;
    }
  }

  /** O cliente atendeu: a resposta SDP vai para a ponte, que liga o agente */
  private async onOutboundAnswered(call: any) {
    const row = await callRow(String(call.biz_opaque_callback_data || '')) || await callRow(call.id);
    if (!row || row.direction !== 'outbound') return;
    const sdp = call.session?.sdp;
    if (!sdp) return;
    if (['answered', 'completed', 'failed'].includes(row.status)) return; // evento repetido
    await query(
      `UPDATE voice_agent_calls SET status = 'answered', started_at = NOW(), call_provider_id = COALESCE(call_provider_id, $2) WHERE id = $1`,
      [row.id, call.id],
    );
    try {
      await bridge('POST', `/calls/${encodeURIComponent(bridgeKey(row, row.id))}/answer`, { sdp });
    } catch (err: any) {
      const meta = parse(row.metadata);
      const ch = (await query('SELECT credentials FROM channels WHERE id = $1', [meta.channel_id])).rows[0];
      if (ch?.credentials?.access_token) await callAction(meta.phone_number_id, ch.credentials.access_token, call.id, 'terminate').catch(() => {});
      await query(
        `UPDATE voice_agent_calls SET status = 'failed', ended_at = NOW(), metadata = metadata || $2::jsonb WHERE id = $1`,
        [row.id, JSON.stringify({ error: String(err?.message || 'Falhou o áudio').slice(0, 300) })],
      );
    }
  }

  /** RINGING / ACCEPTED / REJECTED das chamadas feitas */
  private async onOutboundStatus(st: any) {
    const row = await callRow(String(st.biz_opaque_callback_data || '')) || await callRow(String(st.id || ''));
    if (!row || row.direction !== 'outbound') return;
    const s = String(st.status || '').toUpperCase();
    if (s === 'RINGING' && row.status === 'initiated') {
      await query(`UPDATE voice_agent_calls SET status = 'ringing' WHERE id = $1`, [row.id]);
    } else if (s === 'REJECTED') {
      await bridge('DELETE', `/calls/${encodeURIComponent(bridgeKey(row, row.id))}?reason=rejected`).catch(() => {});
      await query(
        `UPDATE voice_agent_calls SET status = 'no-answer', ended_at = COALESCE(ended_at, NOW()) WHERE id = $1 AND status IN ('initiated', 'ringing')`,
        [row.id],
      );
      void retryIfUnanswered(row.id);
    }
  }

  /** O cliente pode receber chamadas deste número? (e ainda se pode pedir autorização?) */
  async permissionStatus(phoneId: string, token: string, to: string) {
    const data = await graphGet(`/${encodeURIComponent(phoneId)}/call_permissions?user_wa_id=${encodeURIComponent(to)}`, token);
    const action = (name: string) => (data?.actions || []).find((a: any) => a.action_name === name);
    const status = String(data?.permission?.status || 'no_permission');
    return {
      status,
      expires_at: data?.permission?.expiration_time ? new Date(Number(data.permission.expiration_time) * 1000).toISOString() : null,
      can_call: action('start_call')?.can_perform_action ?? status !== 'no_permission',
      can_request: action('send_call_permission_request')?.can_perform_action ?? status === 'no_permission',
    };
  }

  async permissionForUser(userId: string, channelId: string, to: string) {
    const targets = await this.resolveCallTargets(userId, channelId, to);
    let target = targets.selected;
    let permission = await this.permissionStatus(target.phoneId, target.token, target.to);
    if (!permission.can_call && targets.open
      && (targets.open.channel.id !== target.channel.id || targets.open.to !== target.to)) {
      target = targets.open;
      permission = await this.permissionStatus(target.phoneId, target.token, target.to);
    }
    return { ...permission, channel_id: target.channel.id, to: target.to };
  }

  private async callChannel(userId: string, channelId: string) {
    const channel = (await query(
      `SELECT * FROM channels WHERE id = $1 AND user_id = $2 AND type = 'whatsapp_cloud' AND status = 'active'`,
      [channelId, userId],
    )).rows[0];
    const phoneId = channel?.credentials?.phone_number_id;
    const token = channel?.credentials?.access_token;
    if (!channel || !phoneId || !token) throw new WhatsAppCallError('Número WhatsApp Business não encontrado', 404);
    return { channel, phoneId: String(phoneId), token: String(token) };
  }

  /**
   * Pede autorização para ligar. Com a janela de 24 horas aberta: mensagem interativa "call_permission_request".
   * Fora dela só com um modelo aprovado que tenha o pedido de autorização (template). A Meta deixa 1 pedido
   * por dia e 2 por semana (os dois tipos contam).
   */
  async requestPermission(userId: string, channelId: string, toRaw: string, text?: string,
    template?: { name: string; language: string; params: string[] } | null) {
    const targets = await this.resolveCallTargets(userId, channelId, toRaw);
    const target = targets.open;
    if (!target && template) {
      const sel = targets.selected;
      const res = await sendCloudTemplate(sel.channel.credentials, sel.to, {
        name: template.name, language: template.language, params: template.params.filter(Boolean),
      });
      if (sel.conversation) {
        await query(
          `INSERT INTO messages (user_id, conversation_id, lead_id, direction, channel, content, status, external_id, metadata)
           VALUES ($1, $2, $3, 'out', 'whatsapp_cloud', $4, 'pending', $5, $6)`,
          [userId, sel.conversation.id, sel.conversation.lead_id, `📞 Pedido de autorização (${template.name})`, res?.messages?.[0]?.id || null,
            JSON.stringify({ source: 'call_permission_request', template: template.name })],
        ).catch(() => {});
      }
      return { ok: true, channel_id: sel.channel.id, to: sel.to, via: 'template' };
    }
    if (!target) {
      throw new WhatsAppCallError('O cliente não escreveu nas últimas 24 horas. Peça-lhe que mande uma mensagem e depois peça autorização.', 422);
    }
    const { channel, phoneId, token, to, conversation } = target;
    const body = String(text || '').trim().slice(0, 1024) || 'Podemos ligar-lhe pelo WhatsApp?';
    const res = await graph(`/${encodeURIComponent(phoneId)}/messages`, token, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'interactive',
      interactive: { type: 'call_permission_request', action: { name: 'call_permission_request' }, body: { text: body } },
    });
    // Fica também na conversa da caixa de entrada
    if (conversation) {
      await query(
        `INSERT INTO messages (user_id, conversation_id, lead_id, direction, channel, content, status, external_id, metadata)
         VALUES ($1, $2, $3, 'out', 'whatsapp_cloud', $4, 'pending', $5, $6)`,
        [userId, conversation.id, conversation.lead_id, `📞 ${body}`, res?.messages?.[0]?.id || null, JSON.stringify({ source: 'call_permission_request' })],
      ).catch((err: any) => console.warn('[WhatsAppCalls] Pedido não guardado na conversa:', err?.message));
    }
    return { ok: true, channel_id: channel.id, to };
  }

  /** Resposta do cliente ao pedido de autorização (webhook messages → interactive call_permission_reply) */
  async onPermissionReply(phoneId: string, from: string, reply: any): Promise<void> {
    try {
      const channel = await channelForNumber(phoneId);
      if (!channel) return;
      const accepted = reply?.response === 'accept';
      // Chamadas agendadas que esperavam por esta autorização ficam para já
      if (accepted) await releaseWaitingCallbacks(channel.user_id, digits(from)).catch(() => {});
      const who = (await findLeadByPhone(channel.user_id, digits(from)))?.name || `+${digits(from)}`;
      await notificationsService.createNotification(
        channel.user_id, 'call_permission',
        accepted ? `${who} autorizou chamadas` : `${who} recusou chamadas`,
        accepted
          ? (reply?.is_permanent ? 'Pode ligar-lhe com um agente de voz.' : 'Pode ligar-lhe com um agente de voz nos próximos 7 dias.')
          : undefined,
        'phone',
        { actionUrl: '/dashboard/voice-agents', phone: digits(from) },
        { actionUrl: '/dashboard/voice-agents' },
      );
    } catch (err: any) {
      console.warn('[WhatsAppCalls] Resposta de autorização:', err?.message);
    }
  }

  private async syncConversation(rowId: string, userId: string, conversationIds: string[], managed = false) {
    try {
      const apiKey = await elevenKey(userId, managed);
      if (!apiKey) return;
      // Várias conversas (passagens entre colegas): transcrições por ordem, custos somados
      const convs: any[] = (await Promise.all(conversationIds.map((id) => fetchConversation(apiKey, id).catch(() => null)))).filter(Boolean);
      if (!convs.length) return;
      const conv: any = {
        transcript: convs.flatMap((c) => c.transcript || []),
        has_audio: convs.some((c) => c.has_audio),
        metadata: {
          call_duration_secs: convs.reduce((s, c) => s + (Number(c.metadata?.call_duration_secs) || 0), 0),
          cost: convs.some((c) => c.metadata?.cost != null) ? convs.reduce((s, c) => s + (Number(c.metadata?.cost) || 0), 0) : null,
          cost_fiat: convs.find((c) => c.metadata?.cost_fiat != null)?.metadata?.cost_fiat ?? null,
        },
      };
      const lines = (conv.transcript || [])
        .filter((t: any) => t?.message)
        .map((t: any) => `${t.role === 'agent' ? 'Agente' : 'Cliente'}: ${t.message}`)
        .join('\n');
      await query(
        `UPDATE voice_agent_calls
            SET transcript = COALESCE(NULLIF($2, ''), transcript),
                duration_seconds = GREATEST(duration_seconds, $3),
                metadata = metadata || $4::jsonb
          WHERE id = $1`,
        [rowId, lines, Number(conv.metadata?.call_duration_secs) || 0,
          JSON.stringify({
            elevenlabs_cost: conv.metadata?.cost ?? null,
            elevenlabs_cost_fiat: conv.metadata?.cost_fiat ?? null,
            has_audio: conv.has_audio ?? null,
          })],
      );
    } catch (err: any) {
      console.warn('[WhatsAppCalls] Conversa do ElevenLabs não sincronizada:', err?.message);
    }
  }
}

export const whatsappCallsService = new WhatsAppCallsService();

/** Gravação da chamada (MP3, as duas vozes) guardada pelo ElevenLabs. null = sem gravação. */
/**
 * Uma pessoa da equipa entra numa chamada em curso pelo LeadsFlow (WebRTC do navegador/app → ponte).
 * O cliente fica na mesma chamada e no mesmo número; o agente sai quando o áudio da pessoa liga.
 */
/**
 * Clientes em linha à espera de uma pessoa (popup em qualquer página). live = há uma chamada em curso:
 * o painel pergunta mais vezes enquanto for verdade (não depende só da ligação em tempo real).
 */
export async function waitingHumanCalls(userId: string) {
  const live = (await query(
    `SELECT 1 FROM voice_agent_calls
      WHERE user_id = $1 AND status IN ('initiated', 'ringing', 'answered') AND metadata->>'source' = 'whatsapp_call'
        AND created_at > NOW() - INTERVAL '40 minutes' LIMIT 1`,
    [userId],
  )).rows.length > 0;
  if (!live) return { waiting: [], live };
  const waiting = (await query(
    `SELECT id AS "callId", phone_number AS phone, metadata->>'caller_name' AS name, metadata->>'human_reason' AS reason
       FROM voice_agent_calls
      WHERE user_id = $1 AND status = 'answered' AND metadata->>'source' = 'whatsapp_call'
        AND metadata ? 'human_requested_at' AND NOT (metadata ? 'human_joined_at')
        AND created_at > NOW() - INTERVAL '40 minutes'
      ORDER BY created_at DESC LIMIT 5`,
    [userId],
  )).rows;
  return { waiting, live };
}

export async function joinCall(userId: string, callId: string, sdp: string): Promise<{ sdp: string }> {
  if (!bridgeConfigured()) throw new WhatsAppCallError('Ainda não disponível', 403);
  if (!/^v=0/.test(String(sdp || '')) || sdp.length > 20000) throw new WhatsAppCallError('Pedido inválido');
  const row = (await query(
    `SELECT * FROM voice_agent_calls WHERE id = $1 AND user_id = $2 AND metadata->>'source' = 'whatsapp_call'`,
    [callId, userId],
  )).rows[0];
  if (!row) throw new WhatsAppCallError('Chamada não encontrada', 404);
  if (row.status !== 'answered') throw new WhatsAppCallError(row.status === 'ringing' || row.status === 'initiated' ? 'A chamada ainda não foi atendida' : 'Esta chamada já terminou', 409);
  const meta = parse(row.metadata);
  if (meta.human_joined_at) throw new WhatsAppCallError('Já está alguém da equipa nesta chamada', 409);
  const answer = await bridge('POST', `/calls/${encodeURIComponent(bridgeKey(row, row.call_provider_id || row.id))}/human`, { sdp });
  await query(
    `UPDATE voice_agent_calls SET metadata = metadata || $2::jsonb WHERE id = $1`,
    [row.id, JSON.stringify({ human_joined_at: new Date().toISOString(), human_user_id: userId })],
  );
  getWebSocketService()?.emitToUser(row.user_id, 'voice:human_done', { callId: row.id });
  return { sdp: String(answer.sdp || '') };
}

/**
 * Desligar pelo painel uma chamada em curso (ou a tocar): termina na Meta e fecha o agente na ponte.
 * A ponte avisa o fim como sempre (transcrição, duração, nota na conversa e follow-up).
 */
export async function hangupCall(userId: string, callId: string): Promise<void> {
  const row = (await query(
    `SELECT * FROM voice_agent_calls WHERE id = $1 AND user_id = $2 AND metadata->>'source' = 'whatsapp_call'`,
    [callId, userId],
  )).rows[0];
  if (!row) throw new WhatsAppCallError('Chamada não encontrada', 404);
  if (!['initiated', 'ringing', 'answered'].includes(row.status)) throw new WhatsAppCallError('Esta chamada já terminou', 409);
  const meta = parse(row.metadata);
  const ch = meta.channel_id ? (await query('SELECT credentials FROM channels WHERE id = $1', [meta.channel_id])).rows[0] : null;
  const token = ch?.credentials?.access_token;
  if (token && meta.phone_number_id && row.call_provider_id) {
    await callAction(meta.phone_number_id, token, row.call_provider_id, 'terminate').catch((err) =>
      console.warn('[WhatsAppCalls] Desligar na Meta:', err?.message));
  }
  await bridge('DELETE', `/calls/${encodeURIComponent(bridgeKey(row, row.call_provider_id || row.id))}?reason=hangup_panel`).catch(() => {});
  // Ainda a tocar: não chegou a ser atendida; atendida: fica concluída (a ponte completa os dados)
  await query(
    `UPDATE voice_agent_calls
        SET status = CASE WHEN status = 'answered' THEN 'completed' ELSE 'no-answer' END,
            ended_at = COALESCE(ended_at, NOW()),
            metadata = metadata || '{"hangup_by": "panel", "retry_scheduled": true}'::jsonb
      WHERE id = $1 AND status IN ('initiated', 'ringing', 'answered')`,
    [row.id],
  );
}

export async function callRecording(userId: string, callId: string): Promise<Response | null> {
  const row = (await query(
    `SELECT voice_provider_id, metadata FROM voice_agent_calls
      WHERE id = $1 AND user_id = $2 AND metadata->>'source' = 'whatsapp_call'`,
    [callId, userId],
  )).rows[0];
  if (!row?.voice_provider_id) return null;
  const meta = parse(row.metadata);
  if (meta.has_audio === false) return null;
  const apiKey = await elevenKey(userId, !!meta.managed);
  if (!apiKey) return null;
  const audioOf = (id: string) => fetch(`${ELEVEN}/convai/conversations/${encodeURIComponent(id)}/audio`, {
    headers: { 'xi-api-key': apiKey },
    signal: AbortSignal.timeout(60_000),
  });
  const ids: string[] = Array.isArray(meta.conversation_ids) && meta.conversation_ids.length > 1 ? meta.conversation_ids : [];
  if (!ids.length) {
    const res = await audioOf(row.voice_provider_id);
    return res.ok && res.body ? res : null;
  }
  // Chamada com passagens entre colegas: uma gravação por agente, juntas por ordem (MP3 junta-se tal e qual)
  const parts: Buffer[] = [];
  for (const id of ids) {
    const r = await audioOf(id).catch(() => null);
    if (r?.ok) parts.push(Buffer.from(await r.arrayBuffer()));
  }
  if (!parts.length) return null;
  const all = Buffer.concat(parts);
  return new Response(all, { status: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': String(all.length) } });
}
