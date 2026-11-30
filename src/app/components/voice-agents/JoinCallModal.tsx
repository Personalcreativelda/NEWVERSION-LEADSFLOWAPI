// Atender uma chamada em curso: a pessoa da equipa fala com o cliente pelo LeadsFlow (microfone do
// computador ou do telemóvel). O cliente continua na mesma chamada e no mesmo número da empresa; o agente
// sai assim que o áudio liga. Desligar aqui termina a chamada.
import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff } from 'lucide-react';
import { toast } from 'sonner';
import { AppModal } from '../base/AppModal';
import { LogoBox } from '../base/LogoBox';
import { Button } from '../ui/button';
import { voiceAgentsApi } from '../../services/api/voice-agents';
import { fmtPhone } from './WhatsAppCallsPanel';

interface Props {
  call: { id: string; phone_number: string; caller_name: string | null; human_reason: string | null } | null;
  onClose: () => void;
  onEnded: () => void;
}

type Phase = 'connecting' | 'live' | 'error';

/** Espera pelos candidatos ICE (no máximo 3 s): a ponte só recebe a oferta completa */
function gathered(pc: RTCPeerConnection) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 3000);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
    });
  });
}

export function JoinCallModal({ call, onClose, onEnded }: Props) {
  const [phase, setPhase] = useState<Phase>('connecting');
  const [error, setError] = useState('');
  const [muted, setMuted] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [ending, setEnding] = useState(false);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const cleanup = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    try { pcRef.current?.close(); } catch { /* já fechada */ }
    pcRef.current = null;
    if (audioRef.current) audioRef.current.srcObject = null;
  };

  useEffect(() => {
    if (!call) return;
    let cancelled = false;
    setPhase('connecting');
    setError('');
    setMuted(false);
    setSeconds(0);
    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;
        const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
        pcRef.current = pc;
        stream.getTracks().forEach((t) => pc.addTrack(t, stream));
        pc.ontrack = (e) => {
          if (audioRef.current) {
            audioRef.current.srcObject = e.streams[0] || new MediaStream([e.track]);
            void audioRef.current.play().catch(() => {});
          }
        };
        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'connected') setPhase('live');
          if (pc.connectionState === 'failed') { setPhase('error'); setError('A ligação caiu.'); }
        };
        await pc.setLocalDescription(await pc.createOffer());
        await gathered(pc);
        if (cancelled) return;
        const { sdp } = await voiceAgentsApi.joinCall(call.id, pc.localDescription!.sdp);
        if (cancelled) return;
        await pc.setRemoteDescription({ type: 'answer', sdp });
      } catch (err: any) {
        if (cancelled) return;
        cleanup();
        setPhase('error');
        setError(err?.name === 'NotAllowedError'
          ? 'Permita o acesso ao microfone para atender.'
          : err?.response?.data?.error || 'Não foi possível entrar na chamada.');
      }
    })();
    return () => { cancelled = true; cleanup(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call?.id]);

  useEffect(() => {
    if (phase !== 'live') return;
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [phase]);

  const toggleMute = () => {
    const next = !muted;
    streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = !next; });
    setMuted(next);
  };

  // Desligar: termina a chamada (na Meta e na ponte); antes de entrar, só fecha
  const hangup = async () => {
    if (!call) return;
    if (phase !== 'live') { cleanup(); onClose(); return; }
    setEnding(true);
    try {
      await voiceAgentsApi.hangupCall(call.id);
      toast.success('Chamada terminada');
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Não foi possível desligar');
    } finally {
      cleanup();
      setEnding(false);
      onEnded();
    }
  };

  const who = call ? call.caller_name || fmtPhone(call.phone_number) : '';
  const timer = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

  return (
    <AppModal
      open={!!call}
      onOpenChange={(v) => { if (!v && !ending) void hangup(); }}
      size="sm"
      logo={<LogoBox brand="whatsapp" />}
      title={phase === 'live' ? 'Em chamada' : phase === 'error' ? 'Atender chamada' : 'A entrar na chamada…'}
      footer={(
        <>
          {phase === 'live' && (
            <Button variant="outline" onClick={toggleMute}>{muted ? 'Ligar microfone' : 'Silenciar'}</Button>
          )}
          <Button variant={phase === 'error' ? 'outline' : 'destructive'} onClick={() => void hangup()} disabled={ending}>
            {phase === 'error' ? 'Fechar' : ending ? 'A desligar…' : phase === 'live' ? 'Desligar' : 'Cancelar'}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col items-center gap-3 py-4 text-center">
        <span className={`flex h-16 w-16 items-center justify-center rounded-full ${phase === 'live' ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' : 'bg-muted text-muted-foreground'}`}>
          {muted ? <MicOff className="h-6 w-6" /> : <Mic className="h-6 w-6" />}
        </span>
        <p className="text-base font-medium text-foreground" translate="no">{who}</p>
        {phase === 'live' && <p className="text-sm tabular-nums text-muted-foreground">{timer}</p>}
        {phase === 'connecting' && <p className="text-sm text-muted-foreground">O agente continua até a ligação estar pronta.</p>}
        {phase === 'error' && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        {call?.human_reason && phase !== 'error' && (
          <p className="text-sm text-muted-foreground" translate="no">{call.human_reason}</p>
        )}
      </div>
      <audio ref={audioRef} autoPlay playsInline />
    </AppModal>
  );
}
