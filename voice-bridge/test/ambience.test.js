// Som de fundo: misturado por baixo da voz, teclado só durante as ações, fundo baixa quando o agente fala.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CallSession } from '../src/call-session.js';
import { Ambience, preview } from '../src/ambience.js';
import { FRAME_SAMPLES } from '../src/audio.js';

const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
const frames = (session, n) => {
  let out = [];
  for (let i = 0; i < n; i++) out = out.concat(Array.from(session.nextFrame()));
  return out;
};

test('sem som de fundo: silêncio como antes', () => {
  const s = new CallSession({ callId: 'x', signedUrl: 'ws://x', log: () => {} });
  assert.equal(s.ambience, null);
  assert.equal(rms(frames(s, 10)), 0);
});

test('escritório: há fundo mesmo com o agente calado', () => {
  const s = new CallSession({ callId: 'x', signedUrl: 'ws://x', log: () => {}, ambience: { type: 'escritorio', volume: 'medio' } });
  const level = rms(frames(s, 150)); // 3 s
  assert.ok(level > 50 && level < 2000, `nível discreto (${level.toFixed(0)})`);
});

test('teclado só enquanto o agente usa uma ação', () => {
  const s = new CallSession({ callId: 'x', signedUrl: 'ws://x', log: () => {}, ambience: { type: 'none', typing: true } });
  assert.ok(s.ambience, 'ativo só com o teclado');
  assert.equal(rms(frames(s, 50)), 0, 'sem ação: silêncio');
  s.toolsRunning = 1;
  assert.ok(rms(frames(s, 100)) > 100, 'com ação: ouve-se teclado');
});

test('o fundo baixa quando o agente fala', () => {
  const quiet = new Ambience({ type: 'atendimento', seed: 5 });
  const talking = new Ambience({ type: 'atendimento', seed: 5 });
  const a = quiet.frame(48000 * 3, { speaking: false });
  const b = talking.frame(48000 * 3, { speaking: true });
  assert.ok(rms(b) < rms(a) * 0.8, 'com voz fica mais baixo');
});

test('pré-visualização em WAV', () => {
  const wav = preview({ type: 'cafe', volume: 'alto', typing: true });
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.readUInt32LE(24), 48000);
  assert.ok(wav.length > 48000 * 2 * 7, '8 segundos');
  assert.equal(FRAME_SAMPLES, 960);
});
