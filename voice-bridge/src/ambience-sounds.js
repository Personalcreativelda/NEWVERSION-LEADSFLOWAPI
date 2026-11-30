// Sons de fundo realistas: gravações de 30 s (geradas uma vez pela API com os efeitos sonoros do
// ElevenLabs e guardadas na base de dados). A ponte descarrega-as da API, passa-as a 48 kHz, nivela o
// volume e junta o fim ao início (sem corte audível). Sem elas, o som de fundo é o sintetizado (ambience.js).
import { resample } from './audio.js';

export const SOUND_NAMES = ['sala', 'escritorio', 'atendimento', 'cafe', 'teclado'];
const RATE = 48000;
// Nível médio (RMS) de cada som antes do volume do agente: o fundo discreto, o teclado mais perto
const TARGET_RMS = { sala: 0.008, escritorio: 0.016, atendimento: 0.016, cafe: 0.016, teclado: 0.03 };
const CROSSFADE = RATE; // 1 s

/** @type {Map<string, Float32Array|null>} */
const cache = new Map();
/** @type {Map<string, Promise<Float32Array|null>>} */
const loading = new Map();
let config = { url: '', token: '' };

/** url = endereço base (ex.: http://api:4000/api/webhooks/voice-bridge/ambience) */
export function configureSounds(c) {
  config = { url: String(c.url || '').replace(/\/$/, ''), token: c.token || '' };
}

/** Som pronto (ou undefined se ainda não foi carregado) */
export function getSound(name) {
  return cache.get(name) || null;
}

/** Para os testes: põe um som na cache */
export function setSound(name, samples) {
  cache.set(name, samples);
}

/** PCM 16 bits → float 48 kHz, nivelado e com o fim fundido no início (volta sem corte) */
export function prepareLoop(int16, rate, targetRms = 0.016) {
  const pcm48 = rate === RATE ? int16 : resample(int16, rate, RATE);
  let sum = 0;
  for (let i = 0; i < pcm48.length; i++) sum += (pcm48[i] / 32768) ** 2;
  const rms = Math.sqrt(sum / Math.max(1, pcm48.length)) || 1;
  const gain = Math.min(targetRms / rms, 20);
  const fade = Math.min(CROSSFADE, Math.floor(pcm48.length / 4));
  const out = new Float32Array(pcm48.length - fade);
  for (let i = 0; i < out.length; i++) out[i] = (pcm48[i] / 32768) * gain;
  // Os últimos `fade` segundos entram por cima do início, a desvanecer: o laço não tem costura
  for (let i = 0; i < fade; i++) {
    const t = i / fade;
    const tail = (pcm48[out.length + i] / 32768) * gain;
    out[i] = out[i] * t + tail * (1 - t);
  }
  return out;
}

async function fetchSound(name) {
  if (!config.url || !config.token) return null;
  try {
    const res = await fetch(`${config.url}/${encodeURIComponent(name)}`, {
      headers: { Authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(90_000), // a primeira vez a API gera o som (alguns segundos)
    });
    if (!res.ok) return null;
    const rate = Number(res.headers.get('x-sample-rate')) || 24000;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < rate * 2 * 3) return null;
    const int16 = new Int16Array(buf.buffer, buf.byteOffset, buf.length >> 1);
    return prepareLoop(Int16Array.from(int16), rate, TARGET_RMS[name]);
  } catch (err) {
    console.warn('[bridge] Som de fundo', name, 'indisponível:', err?.message);
    return null;
  }
}

/** Carrega um som (uma vez; pedidos ao mesmo tempo partilham o mesmo pedido) */
export function loadSound(name) {
  if (!SOUND_NAMES.includes(name)) return Promise.resolve(null);
  if (cache.get(name)) return Promise.resolve(cache.get(name));
  if (!loading.has(name)) {
    loading.set(name, fetchSound(name).then((s) => {
      loading.delete(name);
      if (s) cache.set(name, s);
      return s;
    }));
  }
  return loading.get(name);
}

/** Sons de que este agente precisa, à espera no máximo `ms` (depois segue com o sintetizado) */
export async function prepareSounds(ambience, ms = 2500) {
  if (!ambience) return;
  const names = [];
  if (SOUND_NAMES.includes(ambience.type)) names.push(ambience.type);
  if (ambience.typing) names.push('teclado');
  if (!names.length) return;
  await Promise.race([
    Promise.all(names.map(loadSound)),
    new Promise((r) => setTimeout(r, ms)),
  ]);
}

/** Ao arrancar: carrega todos (a API gera os que faltarem), um de cada vez */
export async function prewarmSounds() {
  for (const name of SOUND_NAMES) await loadSound(name);
}
