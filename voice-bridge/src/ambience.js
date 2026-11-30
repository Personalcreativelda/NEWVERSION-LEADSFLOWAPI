// Som de fundo das chamadas. Usa as gravações realistas (ambience-sounds.js: geradas uma vez com os efeitos
// sonoros do ElevenLabs e servidas pela API) quando existem; sem elas, este som sintetizado em tempo real:
//
//   sala         "ar" de sala (ruído castanho suave) — tira o silêncio digital
//   escritorio   sala + murmúrio de vozes ao longe + teclado distante de vez em quando
//   atendimento  sala + várias vozes ao longe (centro de atendimento) + teclado distante
//   cafe         sala + murmúrio + loiça/chávenas de vez em quando
//
// E "teclado": cliques de teclas enquanto o agente usa uma ação (ver horários, marcar…),
// como uma pessoa a escrever no computador. Tudo a 48 kHz mono, em amostras float (-1..1).
// O fundo baixa quando o agente fala (nunca tapa a voz).

import { getSound } from './ambience-sounds.js';

export const AMBIENCE_TYPES = ['none', 'sala', 'escritorio', 'atendimento', 'cafe'];
const RATE = 48000;
const VOLUMES = { baixo: 0.55, medio: 1, alto: 1.6 };

/** Aleatório com semente (o mesmo som numa pré-visualização e numa chamada) */
function rng(seed) {
  let s = seed >>> 0 || 0x9e3779b9;
  return () => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s / 0xffffffff;
  };
}

/** Filtro passa-banda (biquad RBJ) */
function bandpass(freq, q) {
  const w = (2 * Math.PI * freq) / RATE;
  const alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha;
  const b0 = alpha / a0;
  const b2 = -alpha / a0;
  const a1 = (-2 * Math.cos(w)) / a0;
  const a2 = (1 - alpha) / a0;
  let x1 = 0; let x2 = 0; let y1 = 0; let y2 = 0;
  return (x) => {
    const y = b0 * x + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    return y;
  };
}

/** Uma "voz" ao longe: ruído filtrado na banda da fala, com sílabas (3–5/s) e pausas entre frases */
function distantVoice(rand, level) {
  const f1 = bandpass(350 + rand() * 300, 1.2);
  const f2 = bandpass(900 + rand() * 600, 1.5);
  let env = 0;
  let talking = rand() < 0.5;
  let left = Math.floor(RATE * (0.5 + rand() * 2));
  let syllPhase = rand() * Math.PI * 2;
  const syllRate = 3 + rand() * 2;
  return () => {
    if (--left <= 0) {
      talking = !talking;
      left = Math.floor(RATE * (talking ? 1 + rand() * 2.5 : 0.6 + rand() * 2));
    }
    syllPhase += (2 * Math.PI * syllRate) / RATE;
    const syll = 0.5 + 0.5 * Math.sin(syllPhase);
    const target = talking ? syll * syll : 0;
    env += (target - env) * 0.0015;
    const n = rand() * 2 - 1;
    return (f1(n) * 0.7 + f2(n) * 0.5) * env * level;
  };
}

/** Teclado: cliques de 3–8 teclas com pausas; cada tecla = estalido curto + "toque" grave */
function keyboard(rand, level) {
  let wait = Math.floor(RATE * 0.05);
  let inBurst = 0;
  let clickLeft = 0;
  let clickAmp = 0;
  let thockPhase = 0;
  let thockFreq = 150;
  let hpPrev = 0;
  let hpOut = 0;
  return (active) => {
    if (clickLeft <= 0) {
      if (!active) return 0;
      if (--wait > 0) return 0;
      // Nova tecla
      clickLeft = Math.floor(RATE * 0.012);
      clickAmp = level * (0.6 + rand() * 0.4);
      thockFreq = 120 + rand() * 80;
      thockPhase = 0;
      if (inBurst <= 0) inBurst = 3 + Math.floor(rand() * 6);
      inBurst -= 1;
      wait = Math.floor(RATE * (inBurst > 0 ? 0.06 + rand() * 0.12 : 0.25 + rand() * 0.45));
    }
    const t = (Math.floor(RATE * 0.012) - clickLeft) / RATE;
    clickLeft -= 1;
    // Estalido: ruído com passa-alto e decaimento rápido
    const n = rand() * 2 - 1;
    hpOut = 0.92 * (hpOut + n - hpPrev);
    hpPrev = n;
    const click = hpOut * Math.exp(-t / 0.0015);
    thockPhase += (2 * Math.PI * thockFreq) / RATE;
    const thock = Math.sin(thockPhase) * Math.exp(-t / 0.004) * 0.6;
    return (click + thock) * clickAmp;
  };
}

/** Loiça / chávena ao longe (café): tom agudo curto, raro */
function clinks(rand, level) {
  let wait = Math.floor(RATE * (4 + rand() * 8));
  let left = 0;
  let freq = 3000;
  let phase = 0;
  return () => {
    if (left <= 0) {
      if (--wait > 0) return 0;
      left = Math.floor(RATE * 0.25);
      freq = 2400 + rand() * 1800;
      wait = Math.floor(RATE * (6 + rand() * 14));
    }
    const t = (Math.floor(RATE * 0.25) - left) / RATE;
    left -= 1;
    phase += (2 * Math.PI * freq) / RATE;
    return Math.sin(phase) * Math.exp(-t / 0.05) * level;
  };
}

/**
 * Gerador de som de fundo para uma chamada.
 * @param {{type?: string, volume?: string, typing?: boolean, seed?: number}} opts
 */
export class Ambience {
  constructor(opts = {}) {
    this.type = AMBIENCE_TYPES.includes(opts.type) ? opts.type : 'none';
    this.typing = !!opts.typing;
    this.gain = VOLUMES[opts.volume] ?? VOLUMES.medio;
    const rand = rng(opts.seed ?? Math.floor(Math.random() * 1e9));
    this.rand = rand;
    this.brown = 0;
    this.duck = 1;
    const t = this.type;
    this.voices = t === 'escritorio' ? [distantVoice(rand, 0.14), distantVoice(rand, 0.11)]
      : t === 'atendimento' ? [0, 1, 2, 3, 4].map(() => distantVoice(rand, 0.11))
      : t === 'cafe' ? [distantVoice(rand, 0.15), distantVoice(rand, 0.13), distantVoice(rand, 0.1)]
      : [];
    this.farKeys = t === 'escritorio' || t === 'atendimento' ? keyboard(rand, 0.03) : null;
    this.farKeysOn = false;
    this.farKeysLeft = Math.floor(RATE * 3);
    this.keys = keyboard(rand, 0.2);
    this.clink = t === 'cafe' ? clinks(rand, 0.03) : null;
    // Gravações realistas (quando a API já as tem): substituem o som sintetizado
    this.bed = t !== 'none' ? getSound(t) : null;
    this.bedPos = this.bed ? Math.floor(rand() * this.bed.length) : 0;
    this.keysLoop = this.typing ? getSound('teclado') : null;
    this.keysPos = this.keysLoop ? Math.floor(rand() * this.keysLoop.length) : 0;
    this.keysEnv = 0;
  }

  get active() {
    return this.type !== 'none' || this.typing;
  }

  /**
   * Próximas `n` amostras (float). typingNow = o agente está a usar uma ação; speaking = o agente fala agora.
   * @returns {Float32Array}
   */
  frame(n, { typingNow = false, speaking = false } = {}) {
    const out = new Float32Array(n);
    const targetDuck = speaking ? 0.55 : 1;
    for (let i = 0; i < n; i++) {
      this.duck += (targetDuck - this.duck) * 0.0005;
      let s = 0;
      if (this.bed) {
        s += this.bed[this.bedPos] * this.duck;
        this.bedPos = (this.bedPos + 1) % this.bed.length;
      } else if (this.type !== 'none') {
        // "Ar" de sala: ruído castanho suave
        this.brown = (this.brown + (this.rand() * 2 - 1) * 0.02) * 0.995;
        s += this.brown * 0.028;
        for (const v of this.voices) s += v();
        if (this.farKeys) {
          if (--this.farKeysLeft <= 0) {
            this.farKeysOn = !this.farKeysOn;
            this.farKeysLeft = Math.floor(RATE * (this.farKeysOn ? 1 + this.rand() * 3 : 4 + this.rand() * 10));
          }
          s += this.farKeys(this.farKeysOn);
        }
        if (this.clink) s += this.clink();
        s *= this.duck;
      }
      if (this.keysLoop) {
        // Teclado gravado: entra em ~30 ms e sai em ~150 ms
        this.keysEnv += ((typingNow ? 1 : 0) - this.keysEnv) * (typingNow ? 0.0007 : 0.00014);
        if (this.keysEnv > 0.001) {
          s += this.keysLoop[this.keysPos] * this.keysEnv;
          this.keysPos = (this.keysPos + 1) % this.keysLoop.length;
        }
      } else if (this.typing) s += this.keys(typingNow);
      out[i] = s * this.gain;
    }
    return out;
  }
}

/** Amostras float → WAV 16 bits mono (pré-visualização no painel) */
export function toWav(samples, rate = RATE) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    data.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** Pré-visualização: alguns segundos do ambiente, com teclado a meio (como durante uma ação) */
export function preview({ type, volume, typing, seconds = 8 }) {
  const amb = new Ambience({ type, volume, typing, seed: 7 });
  const total = Math.floor(RATE * Math.min(Math.max(Number(seconds) || 8, 2), 15));
  const out = new Float32Array(total);
  const chunk = 960;
  for (let i = 0; i < total; i += chunk) {
    const t = i / RATE;
    const f = amb.frame(Math.min(chunk, total - i), { typingNow: t > 2 && t < 5 });
    out.set(f, i);
  }
  return toWav(out);
}
