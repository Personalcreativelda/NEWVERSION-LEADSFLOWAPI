// Uma chamada do WhatsApp Business atendida por um agente ElevenLabs.
//
//  WhatsApp ──WebRTC (Opus 48 kHz, DTLS-SRTP)──► ponte ──WebSocket (PCM/μ-law, base64)──► ElevenLabs
//           ◄───────────────────────────────────        ◄──────────────────────────────────
//
// Chamada recebida: answer(oferta) devolve o SDP de resposta (a API faz pre_accept/accept na Meta);
// start() só depois do accept: liga o agente. Chamada feita pela empresa: offer() devolve a oferta
// (a API envia-a à Meta em "connect") e applyAnswer() recebe a resposta do WhatsApp quando o
// cliente atende; depois start(). end() fecha tudo uma vez.
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, useOPUS } from 'werift';
import WebSocket from 'ws';
import { Ambience } from './ambience.js';
import { HumanLeg } from './human-leg.js';
import {
  FRAME_MS, FRAME_SAMPLES, OpusCodec, agentAudioToWebrtc, webrtcToAgentAudio,
} from './audio.js';

const INPUT_CHUNK_SAMPLES = 4800;     // 100 ms a 48 kHz por mensagem enviada ao agente
const MAX_INPUT_BACKLOG = 48000;      // antes de o agente estar pronto guarda no máximo 1 s
const ICE_GATHER_TIMEOUT_MS = 3000;
const SILENCE = new Int16Array(FRAME_SAMPLES);
const MAX_HUMAN_BACKLOG = 48000 * 0.3; // voz da equipa em espera: no máximo 300 ms (sem atraso a crescer)

export class CallSession {
  /**
   * @param {object} opts
   * @param {string} opts.callId           id da chamada na Meta (wacid…)
   * @param {string} opts.signedUrl        URL assinado do agente (a API obtém-no com a chave do cliente)
   * @param {{audioBase64: string, format: string}|null} [opts.disclosure] aviso "está a falar com uma IA"
   * @param {object} [opts.dynamicVariables] variáveis para o agente (ex.: número de quem liga)
   * @param {object} [opts.conversationOverride] conversation_config_override (ex.: primeira frase de uma chamada feita)
   * @param {object} [opts.peerConfig]     configuração do werift (portas UDP, IP público)
   * @param {number} [opts.maxSeconds]     duração máxima da chamada
   * @param {(result: object) => void} [opts.onEnded]
   * @param {(tool: string, parameters: object) => Promise<{result: string, is_error: boolean}>} [opts.onToolCall]
   *        o agente pediu uma ferramenta (marcar, mover o lead…): a API executa e devolve o resultado
   * @param {(...args: any[]) => void} [opts.log]
   */
  constructor(opts) {
    this.callId = opts.callId;
    this.signedUrl = opts.signedUrl;
    this.disclosure = opts.disclosure || null;
    this.dynamicVariables = opts.dynamicVariables || {};
    this.conversationOverride = opts.conversationOverride || null;
    /** Contexto enviado ao agente quando fica pronto (memória do cliente; resumo numa passagem) */
    this.contextText = opts.contextText || '';
    /** Conversas do ElevenLabs anteriores (uma por agente, com passagens entre colegas) */
    this.conversationIds = [];
    this.peerConfig = opts.peerConfig || {};
    this.maxSeconds = opts.maxSeconds || 1800;
    this.onEnded = opts.onEnded || (() => {});
    this.onToolCall = opts.onToolCall || null;
    /** Som de fundo do agente ({ type, volume, typing }); fica o mesmo nas passagens entre colegas */
    const amb = opts.ambience ? new Ambience(opts.ambience) : null;
    this.ambience = amb?.active ? amb : null;
    /** Ações a correr agora (ouve-se teclado enquanto > 0) */
    this.toolsRunning = 0;
    /** Pessoa da equipa na chamada (o agente sai quando o áudio dela liga) */
    this.human = null;
    this.humanActive = false;
    this.log = opts.log || ((...a) => console.log(`[call ${this.callId}]`, ...a));

    this.codec = new OpusCodec();
    this.state = 'new';               // new → answered → live → ended
    this.queue = [];                  // áudio para o WhatsApp: { samples: Int16Array, offset, protected }
    this.inputChunks = [];            // áudio do WhatsApp à espera de ir para o agente
    this.inputSamples = 0;
    this.agentReady = false;
    this.inputFormat = 'pcm_16000';
    this.outputFormat = 'pcm_16000';
    this.conversationId = null;
    this.transcript = [];
    this.stats = { rtpIn: 0, rtpOut: 0, chunksToAgent: 0, audioFromAgent: 0 };
    this.seq = Math.floor(Math.random() * 65535);
    this.timestamp = Math.floor(Math.random() * 0xffffffff);
    this.startedAt = null;
  }

  /** Oferta SDP do WhatsApp → resposta SDP (com os candidatos ICE já incluídos) */
  createPeer() {
    this.pc = new RTCPeerConnection({ codecs: { audio: [useOPUS()] }, ...this.peerConfig });
    this.localTrack = new MediaStreamTrack({ kind: 'audio' });
    this.pc.onTrack.subscribe((track) => {
      track.onReceiveRtp.subscribe((rtp) => this.onRemoteRtp(rtp));
    });
    this.pc.connectionStateChange.subscribe((s) => {
      this.log('WebRTC:', s);
      if (s === 'failed' || s === 'closed') this.end(s === 'failed' ? 'media_failed' : 'media_closed');
    });
  }

  /** Chamada feita pela empresa: oferta SDP (com os candidatos ICE) para o "connect" da Meta */
  async offer() {
    if (this.state !== 'new') throw new Error('A chamada já começou');
    this.createPeer();
    this.transceiver = this.pc.addTransceiver(this.localTrack, { direction: 'sendrecv' });
    await this.pc.setLocalDescription(await this.pc.createOffer());
    await this.waitForIceGathering();
    this.state = 'offered';
    return this.pc.localDescription.sdp;
  }

  /** Resposta SDP do WhatsApp (o cliente atendeu) */
  async applyAnswer(answerSdp) {
    if (this.state !== 'offered') throw new Error('Não há oferta à espera de resposta');
    await this.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    this.state = 'answered';
  }

  async answer(offerSdp) {
    if (this.state !== 'new') throw new Error('A chamada já foi atendida');
    this.createPeer();

    await this.pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    const audio = this.pc.getTransceivers().find((t) => t.kind === 'audio');
    if (!audio) throw new Error('A oferta não tem áudio');
    audio.setDirection('sendrecv');
    await audio.sender.replaceTrack(this.localTrack);
    this.transceiver = audio;

    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await this.waitForIceGathering();
    this.state = 'answered';
    return this.pc.localDescription.sdp;
  }

  waitForIceGathering() {
    if (this.pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ICE_GATHER_TIMEOUT_MS);
      this.pc.iceGatheringStateChange.subscribe((s) => {
        if (s === 'complete') { clearTimeout(timer); resolve(); }
      });
    });
  }

  /** Espera que o áudio WebRTC esteja ligado (no máximo `ms`), para a primeira frase não se perder */
  waitConnected(ms = 2500) {
    if (!this.pc || this.pc.connectionState === 'connected') return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.pc.connectionStateChange.subscribe((s) => {
        if (s === 'connected') { clearTimeout(timer); resolve(); }
      });
    });
  }

  /** Depois do accept na Meta (ou da resposta do cliente): agente e envio de áudio a cada 20 ms */
  async start() {
    if (this.state !== 'answered') throw new Error('A chamada ainda não foi atendida');
    this.state = 'starting';
    await this.waitConnected();
    if (this.state !== 'starting') return; // terminou enquanto esperava
    this.state = 'live';
    this.startedAt = new Date();
    if (this.disclosure?.audioBase64) {
      this.enqueue(agentAudioToWebrtc(this.disclosure.audioBase64, this.disclosure.format), true);
    }
    this.startPacer();
    this.connectAgent();
    this.maxTimer = setTimeout(() => this.end('max_duration'), this.maxSeconds * 1000);
  }

  // ── WhatsApp → agente ──────────────────────────────────────────────────────
  onRemoteRtp(rtp) {
    if (this.state === 'ended' || !rtp?.payload?.length) return;
    this.stats.rtpIn += 1;
    // Com uma pessoa da equipa na chamada, a voz do cliente vai para ela (o agente já saiu)
    if (this.humanActive) { this.human?.forward(rtp); return; }
    const pcm = this.codec.decode(rtp.payload);
    if (!pcm.length) return;
    this.inputChunks.push(pcm);
    this.inputSamples += pcm.length;
    // Agente ainda a ligar: não acumula mais do que 1 s
    while (!this.agentReady && this.inputSamples > MAX_INPUT_BACKLOG) {
      this.inputSamples -= this.inputChunks.shift().length;
    }
    if (this.agentReady && this.inputSamples >= INPUT_CHUNK_SAMPLES) this.flushInput();
  }

  flushInput() {
    if (!this.inputSamples || this.ws?.readyState !== WebSocket.OPEN) return;
    const all = new Int16Array(this.inputSamples);
    let o = 0;
    for (const c of this.inputChunks) { all.set(c, o); o += c.length; }
    this.inputChunks = [];
    this.inputSamples = 0;
    this.ws.send(JSON.stringify({ user_audio_chunk: webrtcToAgentAudio(all, this.inputFormat) }));
    this.stats.chunksToAgent += 1;
  }

  // ── Agente → WhatsApp ──────────────────────────────────────────────────────
  enqueue(samples, isProtected = false) {
    if (samples.length) this.queue.push({ samples, offset: 0, protected: isProtected });
  }

  /** O cliente começou a falar por cima do agente: corta o que falta dizer (o aviso de IA não se corta) */
  interrupt() {
    this.queue = this.queue.filter((c) => c.protected);
  }

  nextFrame() {
    const frame = new Int16Array(FRAME_SAMPLES);
    let filled = 0;
    while (filled < FRAME_SAMPLES && this.queue.length) {
      const chunk = this.queue[0];
      const take = Math.min(FRAME_SAMPLES - filled, chunk.samples.length - chunk.offset);
      frame.set(chunk.samples.subarray(chunk.offset, chunk.offset + take), filled);
      filled += take;
      chunk.offset += take;
      if (chunk.offset >= chunk.samples.length) this.queue.shift();
    }
    // Som de fundo (escritório, teclado ao usar ações…) por baixo da voz; baixa quando o agente fala
    if (this.ambience) {
      const bg = this.ambience.frame(FRAME_SAMPLES, { typingNow: this.toolsRunning > 0, speaking: filled > 0 });
      for (let i = 0; i < FRAME_SAMPLES; i++) {
        const v = frame[i] + bg[i] * 32767;
        frame[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
      }
      return frame;
    }
    return filled ? frame : SILENCE;
  }

  /** Envia um pacote Opus a cada 20 ms (silêncio quando o agente está calado), sem acumular atraso */
  startPacer() {
    const t0 = Date.now();
    let sent = 0;
    this.pacer = setInterval(() => {
      if (this.state !== 'live') return;
      const due = Math.floor((Date.now() - t0) / FRAME_MS);
      let burst = 0;
      while (sent < due && burst < 5) {
        this.sendFrame(this.nextFrame());
        sent += 1;
        burst += 1;
      }
      if (due - sent > 50) sent = due; // ficou muito para trás (ex.: pausa do processo): recomeça
    }, FRAME_MS);
  }

  sendFrame(frame) {
    const payloadType = this.transceiver?.sender?.codec?.payloadType ?? 111;
    this.seq = (this.seq + 1) & 0xffff;
    this.timestamp = (this.timestamp + FRAME_SAMPLES) >>> 0;
    const header = new RtpHeader({ payloadType, sequenceNumber: this.seq, timestamp: this.timestamp, marker: false });
    try {
      this.localTrack.writeRtp(new RtpPacket(header, this.codec.encode(frame)));
      this.stats.rtpOut += 1;
    } catch (err) {
      this.log('Erro ao enviar áudio:', err?.message);
    }
  }

  // ── Pessoa da equipa ───────────────────────────────────────────────────────
  /**
   * Uma pessoa da equipa entra na chamada (oferta WebRTC do navegador/app). Devolve a resposta SDP.
   * O agente continua a falar até o áudio da pessoa ligar; só então sai (se nunca ligar, nada muda).
   */
  async attachHuman(offerSdp) {
    if (this.state !== 'live') throw new Error('A chamada não está em curso');
    if (this.humanActive) throw new Error('Já está alguém da equipa nesta chamada');
    this.human?.close('replaced');
    const leg = new HumanLeg({
      peerConfig: this.peerConfig,
      log: this.log,
      onAudio: (pcm) => this.onHumanAudio(leg, pcm),
      onConnected: () => this.switchToHuman(leg),
      onClosed: (reason) => {
        if (this.human !== leg) return;
        this.human = null;
        // Depois de a pessoa entrar, se ela sair a chamada termina (o agente já não está)
        if (this.humanActive) this.end(reason);
      },
    });
    this.human = leg;
    try {
      return await leg.answer(offerSdp);
    } catch (err) {
      leg.close('human_failed');
      throw err;
    }
  }

  /** O áudio da pessoa ligou: o agente sai (corta o que tinha por dizer) e a conversa segue com ela */
  switchToHuman(leg) {
    if (this.state === 'ended' || this.human !== leg || this.humanActive) return;
    this.humanActive = true;
    clearTimeout(this.humanWaitTimer);
    clearInterval(this.holdTimer);
    if (this.conversationId) this.conversationIds.push(this.conversationId);
    this.conversationId = null;
    const old = this.ws;
    this.ws = null;
    try { old?.close(); } catch { /* já fechado */ }
    this.agentReady = false;
    this.queue = [];
    this.inputChunks = [];
    this.inputSamples = 0;
    this.toolsRunning = 0;
    this.transcript.push({ role: 'agent', message: '[A chamada passou para uma pessoa da equipa]', at: this.elapsed() });
    this.stats.human = true;
    this.log('Pessoa da equipa na chamada');
  }

  onHumanAudio(leg, pcm) {
    if (!this.humanActive || this.human !== leg || this.state !== 'live') return;
    this.enqueue(pcm);
    let queued = this.queue.reduce((n, c) => n + c.samples.length - c.offset, 0);
    while (queued > MAX_HUMAN_BACKLOG && this.queue.length > 1) {
      const c = this.queue.shift();
      queued -= c.samples.length - c.offset;
    }
  }

  /**
   * O agente pediu uma pessoa: espera por ela. Se ninguém entrar a tempo, o agente volta a falar
   * (pede desculpa e combina outra forma: agendar chamada, mensagem).
   */
  waitForHuman({ seconds = 40, fallback } = {}) {
    clearTimeout(this.humanWaitTimer);
    clearInterval(this.holdTimer);
    // Cliente calado à espera: sinais de atividade para o agente não desligar por silêncio
    this.holdTimer = setInterval(() => {
      if (this.humanActive || this.state !== 'live') return clearInterval(this.holdTimer);
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'user_activity' }));
    }, 5000);
    this.humanWaitTimer = setTimeout(() => {
      clearInterval(this.holdTimer);
      if (this.humanActive || this.state !== 'live' || this.ws?.readyState !== WebSocket.OPEN) return;
      this.log('Ninguém da equipa entrou a tempo');
      this.ws.send(JSON.stringify({
        type: 'user_message',
        text: fallback || '[Sistema] Ninguém da equipa pode atender agora. Pede desculpa pela espera e combina outra forma: agendar uma chamada ou a equipa responder por mensagem.',
      }));
    }, Math.min(Math.max(Number(seconds) || 40, 10), 120) * 1000);
  }

  // ── ElevenLabs ─────────────────────────────────────────────────────────────
  connectAgent() {
    const ws = new WebSocket(this.signedUrl);
    this.ws = ws;
    ws.on('open', () => {
      ws.send(JSON.stringify({
        type: 'conversation_initiation_client_data',
        dynamic_variables: this.dynamicVariables,
        ...(this.conversationOverride ? { conversation_config_override: this.conversationOverride } : {}),
      }));
    });
    // Só conta o agente atual: depois de uma passagem, nada do anterior chega ao cliente
    ws.on('message', (data) => { if (ws === this.ws) this.onAgentMessage(data); });
    ws.on('error', (err) => this.log('Agente: erro', err?.message));
    ws.on('close', (code, reason) => {
      if (ws !== this.ws) return; // fechado de propósito numa passagem entre colegas
      this.log('Agente: ligação fechada', code, String(reason || ''));
      this.end('agent_closed');
    });
  }

  /**
   * Passagem a um colega a meio da chamada: o áudio do WhatsApp continua, troca só o agente.
   * O novo agente recebe a mesma voz (override), o resumo e a memória (contextual_update) e o que já
   * se disse; não se apresenta. Para o cliente é a mesma conversa.
   */
  switchAgent(handoff) {
    if (this.state === 'ended' || !handoff?.signedUrl) return;
    if (this.conversationId) this.conversationIds.push(this.conversationId);
    const old = this.ws;
    this.ws = null;
    try { old?.close(); } catch { /* já fechado */ }
    this.queue = []; // o que o anterior ainda tinha por dizer não se diz
    this.agentReady = false;
    this.conversationId = null;
    this.signedUrl = handoff.signedUrl;
    this.conversationOverride = handoff.conversationOverride || null;
    const said = this.transcript.slice(-16).map((t) => `${t.role === 'agent' ? 'Tu (antes)' : 'Cliente'}: ${t.message}`).join('\n');
    this.contextText = [handoff.contextText, said && `[O QUE JÁ SE DISSE NESTA CHAMADA]\n${said}`].filter(Boolean).join('\n\n');
    this.stats.handoffs = (this.stats.handoffs || 0) + 1;
    this.log('Passagem para outro agente');
    this.connectAgent();
  }

  onAgentMessage(data) {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    switch (msg.type) {
      case 'conversation_initiation_metadata': {
        const m = msg.conversation_initiation_metadata_event || {};
        this.conversationId = m.conversation_id || null;
        if (m.user_input_audio_format) this.inputFormat = m.user_input_audio_format;
        if (m.agent_output_audio_format) this.outputFormat = m.agent_output_audio_format;
        this.agentReady = true;
        this.log('Agente pronto', this.conversationId, this.inputFormat, '→', this.outputFormat);
        // Memória do cliente (e, numa passagem, o resumo e o que já se disse): contexto sem interromper
        if (this.contextText) {
          this.ws?.send(JSON.stringify({ type: 'contextual_update', text: this.contextText }));
          this.contextText = '';
        }
        this.flushInput();
        break;
      }
      case 'audio': {
        const b64 = msg.audio_event?.audio_base_64;
        if (b64) {
          this.enqueue(agentAudioToWebrtc(b64, this.outputFormat));
          this.stats.audioFromAgent += 1;
        }
        break;
      }
      case 'interruption':
        this.interrupt();
        break;
      case 'client_tool_call':
        void this.handleToolCall(msg.client_tool_call || {});
        break;
      case 'ping':
        this.ws?.send(JSON.stringify({ type: 'pong', event_id: msg.ping_event?.event_id }));
        break;
      case 'user_transcript': {
        const text = msg.user_transcription_event?.user_transcript;
        if (text) this.transcript.push({ role: 'user', message: text, at: this.elapsed() });
        break;
      }
      case 'agent_response': {
        const text = msg.agent_response_event?.agent_response;
        if (text) this.transcript.push({ role: 'agent', message: text, at: this.elapsed() });
        break;
      }
      case 'agent_response_correction': {
        const fixed = msg.agent_response_correction_event?.corrected_agent_response;
        const last = [...this.transcript].reverse().find((t) => t.role === 'agent');
        if (fixed && last) last.message = fixed;
        break;
      }
      default:
        break;
    }
  }

  /** Ferramenta pedida pelo agente: executa na API e devolve o resultado (se o agente espera resposta) */
  async handleToolCall(call) {
    const { tool_name: tool, tool_call_id: id, parameters, expects_response: expects } = call;
    if (!tool || !id) return;
    this.stats.toolCalls = (this.stats.toolCalls || 0) + 1;
    let out = { result: 'Ferramenta indisponível.', is_error: true };
    if (this.onToolCall) {
      try {
        // Teclado durante a ação (pelo menos 1,2 s, para soar a alguém a escrever)
        this.toolsRunning += 1;
        const started = Date.now();
        try {
          out = await this.onToolCall(tool, parameters || {});
        } finally {
          const rest = 1200 - (Date.now() - started);
          if (rest > 0 && tool !== 'passar_colega') await new Promise((r) => setTimeout(r, rest));
          this.toolsRunning = Math.max(0, this.toolsRunning - 1);
        }
      } catch (err) {
        this.log('Ferramenta falhou:', tool, err?.message);
        out = { result: 'Não foi possível concluir agora.', is_error: true };
      }
    }
    // Pediu uma pessoa: a equipa foi avisada; se ninguém entrar a tempo o agente volta a falar
    if (out?.waitHuman) this.waitForHuman(out.waitHuman);
    // Passagem a um colega: troca de agente em vez de devolver o resultado ao anterior
    if (out?.handoff) {
      this.switchAgent(out.handoff);
      return;
    }
    if (expects === false || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({
      type: 'client_tool_result', tool_call_id: id, result: String(out.result ?? ''), is_error: !!out.is_error,
    }));
  }

  elapsed() {
    return this.startedAt ? Math.round((Date.now() - this.startedAt.getTime()) / 1000) : 0;
  }

  // ── Fim ────────────────────────────────────────────────────────────────────
  end(reason = 'ended') {
    if (this.state === 'ended') return;
    const wasLive = this.state === 'live';
    this.state = 'ended';
    clearInterval(this.pacer);
    clearTimeout(this.maxTimer);
    clearTimeout(this.humanWaitTimer);
    clearInterval(this.holdTimer);
    const leg = this.human;
    this.human = null;
    leg?.close('ended');
    try { this.ws?.close(); } catch { /* já fechado */ }
    try { this.pc?.close(); } catch { /* já fechado */ }
    this.codec.close();
    const endedAt = new Date();
    this.log('Fim:', reason, this.stats);
    this.onEnded({
      callId: this.callId,
      reason,
      wasLive,
      conversationId: this.conversationId,
      conversationIds: [...this.conversationIds, this.conversationId].filter(Boolean),
      transcript: this.transcript,
      startedAt: this.startedAt?.toISOString() || null,
      endedAt: endedAt.toISOString(),
      humanJoined: this.humanActive,
      durationSecs: this.startedAt ? Math.round((endedAt.getTime() - this.startedAt.getTime()) / 1000) : 0,
      stats: this.stats,
    });
  }
}
