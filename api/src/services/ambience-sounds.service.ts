// Sons de fundo realistas dos agentes de voz (escritório, centro de atendimento, café, sala, teclado).
// Gerados UMA vez com os efeitos sonoros do ElevenLabs (conta da plataforma, uso comercial nos planos pagos),
// em PCM 16 bits a 24 kHz, 30 s em laço, e guardados na tabela voice_ambience_sounds. A ponte de voz
// descarrega-os (GET /api/webhooks/voice-bridge/ambience/:nome) e mistura-os por baixo da voz.
// Mudar um texto → subir AMBIENCE_SOUND_VERSION (os sons são gerados de novo).
import { query } from '../database/connection';

export const AMBIENCE_SOUND_VERSION = 1;
const RATE = 24000;
const SECONDS = 30;

// Sem vozes percetíveis (palavras soltas distraem o cliente): só murmúrio ao longe
const PROMPTS: Record<string, string> = {
  sala: 'Quiet small office room tone, soft air conditioning hum, very faint distant city ambience, no voices, seamless loop',
  escritorio: 'Modern open-plan office ambience, distant indistinct murmur of colleagues, occasional keyboard typing and mouse clicks far away, soft footsteps, no clear words, seamless loop',
  atendimento: 'Busy call center ambience, many people talking softly on headsets in the background, indistinct murmur with no clear words, keyboards typing around, seamless loop',
  cafe: 'Coffee shop ambience, indistinct background chatter with no clear words, cups and saucers clinking softly, espresso machine in the distance, seamless loop',
  teclado: 'Close-up of one person typing on a computer keyboard at a natural relaxed pace, a few mouse clicks, quiet room, no voices, seamless loop',
};
export const AMBIENCE_SOUND_NAMES = Object.keys(PROMPTS);

const inflight = new Map<string, Promise<Buffer | null>>();

async function generate(name: string): Promise<Buffer | null> {
  const key = process.env.ELEVENLABS_API_KEY || '';
  if (!key) return null;
  const attempt = async (body: Record<string, unknown>) => fetch(
    `https://api.elevenlabs.io/v1/sound-generation?output_format=pcm_${RATE}`,
    {
      method: 'POST',
      headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(80_000),
    },
  );
  const base = { text: PROMPTS[name], duration_seconds: SECONDS, prompt_influence: 0.5 };
  let res = await attempt({ ...base, loop: true, model_id: 'eleven_text_to_sound_v2' });
  // Conta/versão sem laço ou sem o modelo v2: sem essas opções (a ponte junta o fim ao início)
  if (res.status === 400 || res.status === 422) res = await attempt(base);
  if (!res.ok) {
    console.warn(`[Ambience] ElevenLabs recusou "${name}":`, res.status, (await res.text().catch(() => '')).slice(0, 200));
    return null;
  }
  const pcm = Buffer.from(await res.arrayBuffer());
  if (pcm.length < RATE * 2 * 5) return null; // menos de 5 s: algo correu mal
  return pcm;
}

/** Som pronto (gera e guarda na primeira vez). null = indisponível (a ponte usa o sintetizado). */
export async function ambienceSound(name: string): Promise<{ rate: number; pcm: Buffer } | null> {
  if (!PROMPTS[name]) return null;
  const row = (await query(
    'SELECT sample_rate, pcm FROM voice_ambience_sounds WHERE name = $1 AND version = $2',
    [name, AMBIENCE_SOUND_VERSION],
  )).rows[0];
  if (row?.pcm) return { rate: Number(row.sample_rate) || RATE, pcm: Buffer.from(row.pcm) };

  if (!inflight.has(name)) {
    inflight.set(name, (async () => {
      try {
        const pcm = await generate(name);
        if (pcm) {
          await query(
            `INSERT INTO voice_ambience_sounds (name, version, sample_rate, pcm, created_at) VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (name) DO UPDATE SET version = EXCLUDED.version, sample_rate = EXCLUDED.sample_rate, pcm = EXCLUDED.pcm, created_at = NOW()`,
            [name, AMBIENCE_SOUND_VERSION, RATE, pcm],
          );
          console.log(`[Ambience] Som "${name}" gerado (${Math.round(pcm.length / 1024)} KB)`);
        }
        return pcm;
      } catch (err: any) {
        console.warn(`[Ambience] Som "${name}" falhou:`, err?.message);
        return null;
      } finally {
        inflight.delete(name);
      }
    })());
  }
  const pcm = await inflight.get(name)!;
  return pcm ? { rate: RATE, pcm } : null;
}
