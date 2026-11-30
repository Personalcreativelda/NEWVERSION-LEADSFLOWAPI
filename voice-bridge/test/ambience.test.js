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

test('sons gravados: laço sem corte, nivelado e usado em vez do sintetizado', async () => {
  const { prepareLoop, setSound, configureSounds, loadSound } = await import('../src/ambience-sounds.js');
  // 4 s de "murmúrio" a 24 kHz → 48 kHz, 1 s fundido no início
  const src = new Int16Array(24000 * 4);
  for (let i = 0; i < src.length; i++) src[i] = Math.round(3000 * Math.sin(i / 7) + 2000 * Math.sin(i / 3.1));
  const loop = prepareLoop(src, 24000, 0.016);
  assert.equal(loop.length, 48000 * 3, '4 s menos 1 s de fusão');
  assert.ok(Math.abs(rms(loop) - 0.016) < 0.004, `nivelado (${rms(loop).toFixed(4)})`);
  const jump = Math.abs(loop[0] - loop[loop.length - 1]);
  assert.ok(jump < 0.02, `volta sem corte (${jump.toFixed(4)})`);

  setSound('escritorio', loop);
  const amb = new Ambience({ type: 'escritorio', seed: 3 });
  assert.equal(amb.bed, loop, 'usa a gravação');
  assert.ok(rms(amb.frame(48000)) > 0.008, 'ouve-se');

  // Teclado gravado só durante as ações
  setSound('teclado', loop);
  const keys = new Ambience({ type: 'none', typing: true, seed: 3 });
  assert.equal(rms(keys.frame(48000, { typingNow: false })), 0);
  assert.ok(rms(keys.frame(48000, { typingNow: true })) > 0.005);

  // API indisponível: não rebenta (fica o sintetizado)
  configureSounds({ url: 'http://127.0.0.1:9', token: 't' });
  assert.equal(await loadSound('cafe'), null);
});
