// Passar a chamada a uma pessoa da equipa: o agente sai quando o áudio dela liga; cliente e pessoa
// ouvem-se nos dois sentidos, na mesma chamada. Se ninguém entrar a tempo, o agente volta a falar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, useOPUS } from 'werift';
import { CallSession } from '../src/call-session.js';
import { FRAME_SAMPLES, OpusCodec } from '../src/audio.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const energy = (pcm) => { let s = 0; for (const v of pcm) s += Math.abs(v); return pcm.length ? s / pcm.length : 0; };
function tone(freq, amp = 8000) {
  const out = new Int16Array(FRAME_SAMPLES);
  for (let i = 0; i < FRAME_SAMPLES; i++) out[i] = Math.round(amp * Math.sin((2 * Math.PI * freq * i) / 48000));
  return out;
}

/** Um peer WebRTC (faz de WhatsApp ou de navegador): oferta, envia tom, conta o que ouve */
async function makePeer() {
  const pc = new RTCPeerConnection({ codecs: { audio: [useOPUS()] } });
  const track = new MediaStreamTrack({ kind: 'audio' });
  const tr = pc.addTransceiver(track, { direction: 'sendrecv' });
  const codec = new OpusCodec();
  const peer = { pc, codec, heard: 0, seq: 1, ts: 1 };
  pc.onTrack.subscribe((t) => t.onReceiveRtp.subscribe((rtp) => { if (energy(codec.decode(rtp.payload)) > 500) peer.heard += 1; }));
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((r) => {
    if (pc.iceGatheringState === 'complete') return r();
    pc.iceGatheringStateChange.subscribe((s) => s === 'complete' && r());
    setTimeout(r, 3000);
  });
  peer.send = async (packets, freq) => {
    const pt = tr.sender.codec?.payloadType ?? 111;
    for (let i = 0; i < packets; i++) {
      peer.seq = (peer.seq + 1) & 0xffff; peer.ts += FRAME_SAMPLES;
      track.writeRtp(new RtpPacket(new RtpHeader({ payloadType: pt, sequenceNumber: peer.seq, timestamp: peer.ts }), codec.encode(tone(freq))));
      await sleep(20);
    }
  };
  peer.waitConnected = async () => { for (let i = 0; i < 50 && pc.connectionState !== 'connected'; i++) await sleep(100); };
  return peer;
}

function fakeAgent() {
  const wss = new WebSocketServer({ port: 0 });
  const st = { wss, sockets: [], userMessages: [], userChunks: 0, closed: 0 };
  wss.on('connection', (ws) => {
    st.sockets.push(ws);
    ws.on('close', () => { st.closed += 1; });
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'conversation_initiation_client_data') {
        ws.send(JSON.stringify({ type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: { conversation_id: 'conv_a', user_input_audio_format: 'pcm_16000', agent_output_audio_format: 'pcm_16000' } }));
      } else if (msg.type === 'user_message') st.userMessages.push(msg.text);
      else if (msg.user_audio_chunk) st.userChunks += 1;
    });
  });
  return st;
}

async function liveSession(agent, extra = {}) {
  await new Promise((r) => (agent.wss.address() ? r() : agent.wss.once('listening', r)));
  const wa = await makePeer();
  let ended = null;
  const session = new CallSession({
    callId: 'wacid.h', signedUrl: `ws://127.0.0.1:${agent.wss.address().port}`, peerConfig: {}, log: () => {},
    onEnded: (r) => { ended = r; }, ...extra,
  });
  await wa.pc.setRemoteDescription({ type: 'answer', sdp: await session.answer(wa.pc.localDescription.sdp) });
  await wa.waitConnected();
  await session.start();
  await sleep(300);
  return { wa, session, ended: () => ended };
}

test('a pessoa da equipa entra: o agente sai e cliente e pessoa ouvem-se', { timeout: 40000 }, async () => {
  const agent = fakeAgent();
  const { wa, session, ended } = await liveSession(agent);
  assert.equal(agent.sockets.length, 1, 'agente ligado');

  const human = await makePeer();
  const answer = await session.attachHuman(human.pc.localDescription.sdp);
  assert.match(answer, /opus/i);
  await human.pc.setRemoteDescription({ type: 'answer', sdp: answer });
  await human.waitConnected();
  for (let i = 0; i < 30 && !session.humanActive; i++) await sleep(100);
  assert.ok(session.humanActive, 'a pessoa está na chamada');
  await sleep(300);
  assert.equal(agent.closed, 1, 'o agente saiu');
  assert.ok(session.transcript.some((t) => /pessoa da equipa/.test(t.message)));

  const chunksBefore = agent.userChunks;
  await Promise.all([wa.send(75, 440), human.send(75, 660)]);
  await sleep(400);
  assert.ok(human.heard >= 20, `a pessoa ouve o cliente (${human.heard})`);
  assert.ok(wa.heard >= 20, `o cliente ouve a pessoa (${wa.heard})`);
  assert.equal(agent.userChunks, chunksBefore, 'nada do cliente vai para o agente');
  await assert.rejects(session.attachHuman(human.pc.localDescription.sdp), /Já está alguém/);

  // A ligação da pessoa cai → a chamada termina (o agente já não está)
  session.human.close('human_left');
  for (let i = 0; i < 30 && !ended(); i++) await sleep(100);
  assert.ok(ended(), 'a chamada terminou');
  assert.equal(ended().humanJoined, true);
  assert.equal(ended().reason, 'human_left');
  wa.codec.close(); human.codec.close();
  await wa.pc.close(); await human.pc.close();
  agent.wss.close();
});

test('ninguém da equipa entra a tempo: o agente volta a falar', { timeout: 20000 }, async () => {
  const agent = fakeAgent();
  const { wa, session } = await liveSession(agent);
  // Espera encurtada para o teste
  const orig = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => orig(fn, Math.min(ms, 200), ...a);
  try { session.waitForHuman({ seconds: 10, fallback: 'ninguém' }); } finally { global.setTimeout = orig; }
  await sleep(500);
  assert.deepEqual(agent.userMessages, ['ninguém'], 'o agente foi avisado');
  assert.equal(session.state, 'live', 'a chamada continua com o agente');
  session.end('test');
  wa.codec.close();
  await wa.pc.close();
  agent.wss.close();
});
