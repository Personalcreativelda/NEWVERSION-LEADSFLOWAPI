// Passagem entre colegas a meio da chamada: o áudio do WhatsApp continua, o agente troca, a voz fica a mesma
// (override), o novo agente recebe o resumo + o que já se disse (contextual_update) e o anterior deixa de falar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { RTCPeerConnection, useOPUS } from 'werift';
import { CallSession } from '../src/call-session.js';
import { int16ToBuffer } from '../src/audio.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tone = () => int16ToBuffer(new Int16Array(4000).map((_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16000)))).toString('base64');

/** "ElevenLabs" falso: cada ligação é um agente */
async function fakeAgent(name, onInit) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const seen = { init: null, context: [], closed: false, socket: null };
  wss.on('connection', (ws) => {
    seen.socket = ws;
    ws.on('close', () => { seen.closed = true; });
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'conversation_initiation_client_data') {
        seen.init = msg;
        ws.send(JSON.stringify({ type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: { conversation_id: `conv_${name}`, user_input_audio_format: 'pcm_16000', agent_output_audio_format: 'pcm_16000' } }));
        onInit?.(ws);
      } else if (msg.type === 'contextual_update') {
        seen.context.push(msg.text);
      }
    });
  });
  return { url: `ws://127.0.0.1:${wss.address().port}`, seen, close: () => wss.close() };
}

test('passagem a um colega sem o cliente notar', { timeout: 30000 }, async () => {
  const colega = await fakeAgent('marcacoes');
  const rececao = await fakeAgent('rececao', (ws) => {
    ws.send(JSON.stringify({ type: 'agent_response', agent_response_event: { agent_response: 'Olá, em que posso ajudar?' } }));
    ws.send(JSON.stringify({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Quero marcar uma limpeza' } }));
    // Fala longa por dizer quando passa → tem de ser cortada
    for (let i = 0; i < 20; i++) ws.send(JSON.stringify({ type: 'audio', audio_event: { audio_base_64: tone(), event_id: i } }));
    setTimeout(() => ws.send(JSON.stringify({ type: 'client_tool_call', client_tool_call: { tool_name: 'passar_colega', tool_call_id: 't1', parameters: { colega: 'Marcações' }, event_id: 30, expects_response: true } })), 150);
  });

  let ended = null;
  const session = new CallSession({
    callId: 'wacid.h', signedUrl: rececao.url, peerConfig: {}, log: () => {},
    contextText: '[MEMÓRIA DO CLIENTE] Ana · etapa: Qualificado',
    onEnded: (r) => { ended = r; },
    onToolCall: async (tool) => {
      assert.equal(tool, 'passar_colega');
      return { result: 'Passado.', is_error: false, handoff: {
        signedUrl: colega.url,
        conversationOverride: { agent: { first_message: 'Claro, vamos ver isso.' }, tts: { voice_id: 'voz_da_rececao' } },
        contextText: '[RESUMO DO COLEGA] Quer marcar uma limpeza',
      } };
    },
  });
  // WebRTC mínimo para a sessão arrancar
  const wa = new RTCPeerConnection({ codecs: { audio: [useOPUS()] } });
  wa.addTransceiver('audio', { direction: 'sendrecv' });
  await wa.setLocalDescription(await wa.createOffer());
  await sleep(300);
  await wa.setRemoteDescription({ type: 'answer', sdp: await session.answer(wa.localDescription.sdp) });
  await session.start();

  for (let i = 0; i < 40 && !colega.seen.init; i++) await sleep(100);
  // Memória chegou ao primeiro agente
  assert.ok(rececao.seen.context.some((t) => t.includes('MEMÓRIA DO CLIENTE')), 'memória no início');
  // Troca: o anterior fecha, o novo arranca com a mesma voz e sem se apresentar
  assert.ok(colega.seen.init, 'o colega ligou-se');
  assert.equal(colega.seen.init.conversation_config_override.tts.voice_id, 'voz_da_rececao', 'mesma voz');
  assert.equal(colega.seen.init.conversation_config_override.agent.first_message, 'Claro, vamos ver isso.');
  for (let i = 0; i < 20 && !rececao.seen.closed; i++) await sleep(50);
  assert.ok(rececao.seen.closed, 'o anterior foi desligado');
  for (let i = 0; i < 20 && !colega.seen.context.length; i++) await sleep(50);
  const ctx = colega.seen.context.join('\n');
  assert.match(ctx, /RESUMO DO COLEGA/); assert.match(ctx, /Quero marcar uma limpeza/, 'sabe o que já se disse');
  assert.equal(session.queue.length, 0, 'o que o anterior tinha por dizer foi cortado');
  assert.equal(session.state, 'live', 'a chamada continua (não terminou com o fecho do anterior)');
  assert.equal(ended, null);

  // Fim: as duas conversas ficam registadas, por ordem
  colega.seen.socket.close();
  for (let i = 0; i < 30 && !ended; i++) await sleep(100);
  assert.deepEqual(ended.conversationIds, ['conv_rececao', 'conv_marcacoes']);
  assert.equal(ended.stats.handoffs, 1);
  await wa.close(); rececao.close(); colega.close();
});
