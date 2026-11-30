// Pessoa da equipa ligada a uma chamada em curso, pelo LeadsFlow (navegador ou app, WebRTC com Opus).
//
//   cliente (WhatsApp) ──► ponte ──► pessoa da equipa     pacotes Opus reencaminhados sem descodificar
//   cliente (WhatsApp) ◄── ponte ◄── pessoa da equipa     descodificado e misturado no envio de 20 ms
//                                                          (mantém o som de fundo, sem mudar de linha)
//
// O cliente continua na mesma chamada e no mesmo número da empresa: só deixa de ouvir o agente.
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, useOPUS } from 'werift';
import { OpusCodec } from './audio.js';

const ICE_GATHER_TIMEOUT_MS = 3000;

export class HumanLeg {
  /**
   * @param {object} opts
   * @param {object} [opts.peerConfig]
   * @param {(pcm: Int16Array) => void} opts.onAudio       voz da pessoa (48 kHz mono)
   * @param {() => void} [opts.onConnected]                  o áudio ligou (só então o agente sai)
   * @param {(reason: string) => void} [opts.onClosed]
   * @param {(...a: any[]) => void} [opts.log]
   */
  constructor(opts) {
    this.peerConfig = opts.peerConfig || {};
    this.onAudio = opts.onAudio;
    this.onConnected = opts.onConnected || (() => {});
    this.onClosed = opts.onClosed || (() => {});
    this.log = opts.log || (() => {});
    this.codec = new OpusCodec();
    this.connected = false;
    this.closed = false;
    this.seq = Math.floor(Math.random() * 65535);
    this.tsOffset = Math.floor(Math.random() * 0xffffffff);
    this.stats = { rtpIn: 0, rtpOut: 0 };
  }

  /** Oferta SDP do navegador → resposta SDP (com os candidatos ICE) */
  async answer(offerSdp) {
    this.pc = new RTCPeerConnection({ codecs: { audio: [useOPUS()] }, ...this.peerConfig });
    this.track = new MediaStreamTrack({ kind: 'audio' });
    this.pc.onTrack.subscribe((track) => {
      track.onReceiveRtp.subscribe((rtp) => {
        if (this.closed || !rtp?.payload?.length) return;
        this.stats.rtpIn += 1;
        const pcm = this.codec.decode(rtp.payload);
        if (pcm.length) this.onAudio(pcm);
      });
    });
    this.pc.connectionStateChange.subscribe((s) => {
      this.log('Equipa WebRTC:', s);
      if (s === 'connected' && !this.connected) {
        this.connected = true;
        this.onConnected();
      }
      // "disconnected" pode ser passageiro (rede do telemóvel): só desiste se não voltar em 10 s
      clearTimeout(this.dropTimer);
      if (s === 'disconnected') this.dropTimer = setTimeout(() => this.close('human_left'), 10_000);
      if (s === 'failed' || s === 'closed') this.close(s === 'failed' ? 'human_failed' : 'human_left');
    });
    await this.pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    const audio = this.pc.getTransceivers().find((t) => t.kind === 'audio');
    if (!audio) throw new Error('A oferta não tem áudio');
    audio.setDirection('sendrecv');
    await audio.sender.replaceTrack(this.track);
    this.transceiver = audio;
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await new Promise((resolve) => {
      if (this.pc.iceGatheringState === 'complete') return resolve();
      const timer = setTimeout(resolve, ICE_GATHER_TIMEOUT_MS);
      this.pc.iceGatheringStateChange.subscribe((s) => { if (s === 'complete') { clearTimeout(timer); resolve(); } });
    });
    return this.pc.localDescription.sdp;
  }

  /** Voz do cliente: o pacote Opus do WhatsApp segue tal como veio (mesma duração e carimbo de tempo) */
  forward(rtp) {
    if (!this.connected || this.closed) return;
    const payloadType = this.transceiver?.sender?.codec?.payloadType ?? 111;
    this.seq = (this.seq + 1) & 0xffff;
    const header = new RtpHeader({
      payloadType, sequenceNumber: this.seq, timestamp: (rtp.header.timestamp + this.tsOffset) >>> 0, marker: false,
    });
    try {
      this.track.writeRtp(new RtpPacket(header, rtp.payload));
      this.stats.rtpOut += 1;
    } catch (err) {
      this.log('Equipa: erro ao enviar áudio', err?.message);
    }
  }

  close(reason = 'human_left') {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.dropTimer);
    try { this.pc?.close(); } catch { /* já fechado */ }
    this.codec.close();
    this.onClosed(reason);
  }
}
