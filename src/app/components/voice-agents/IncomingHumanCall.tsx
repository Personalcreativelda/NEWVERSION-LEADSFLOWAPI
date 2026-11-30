// Popup "cliente à espera" em qualquer página do LeadsFlow: o agente de voz passou a chamada a uma pessoa.
// Chega em tempo real (voice:human_request) e, ao abrir o LeadsFlow ou ao voltar a ligação, pergunta à API
// (/whatsapp-calls/waiting). Toca um aviso enquanto está aberto. "Atender" entra na chamada (JoinCallModal);
// quando alguém atende noutro ecrã ou a chamada acaba (voice:human_done), o popup fecha sozinho.
import { useCallback, useEffect, useRef, useState } from 'react';
import { PhoneIncoming } from 'lucide-react';
import { AppModal } from '../base/AppModal';
import { Button } from '../ui/button';
import { isSocketConnected, useWebSocket } from '../../hooks/useWebSocket';
import { voiceAgentsApi } from '../../services/api/voice-agents';
import { JoinCallModal } from './JoinCallModal';
import { fmtPhone } from './WhatsAppCallsPanel';

interface Waiting {
  callId: string;
  name: string | null;
  phone: string;
  reason: string | null;
  agentName?: string;
}

/** Toque curto (dois tons) a cada 3 s, feito no navegador */
function useRing(active: boolean) {
  useEffect(() => {
    if (!active) return;
    let ctx: AudioContext | null = null;
    try { ctx = new (window.AudioContext || (window as any).webkitAudioContext)(); } catch { return; }
    const beep = () => {
      if (!ctx) return;
      [0, 0.25].forEach((delay, i) => {
        const osc = ctx!.createOscillator();
        const gain = ctx!.createGain();
        osc.frequency.value = i ? 660 : 880;
        gain.gain.setValueAtTime(0.0001, ctx!.currentTime + delay);
        gain.gain.exponentialRampToValueAtTime(0.15, ctx!.currentTime + delay + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx!.currentTime + delay + 0.2);
        osc.connect(gain).connect(ctx!.destination);
        osc.start(ctx!.currentTime + delay);
        osc.stop(ctx!.currentTime + delay + 0.22);
      });
    };
    beep();
    const t = setInterval(beep, 3000);
    return () => { clearInterval(t); void ctx?.close().catch(() => {}); };
  }, [active]);
}

export function IncomingHumanCall() {
  const [queue, setQueue] = useState<Waiting[]>([]);
  const [joining, setJoining] = useState<Waiting | null>(null);
  const dismissed = useRef(new Set<string>());

  const add = useCallback((w: Waiting) => {
    if (!w?.callId || dismissed.current.has(w.callId)) return;
    setQueue((q) => (q.some((x) => x.callId === w.callId) ? q : [...q, w]));
  }, []);
  const remove = useCallback((callId: string) => setQueue((q) => q.filter((x) => x.callId !== callId)), []);

  // Também pergunta à API (não depende só do tempo real): a cada 5 s com uma chamada em curso,
  // senão a cada 30 s (60 s com a ligação em tempo real ativa)
  const [live, setLive] = useState(false);
  const check = useCallback(() => {
    if (document.visibilityState === 'hidden') return;
    voiceAgentsApi.waitingHuman()
      .then((r) => { setLive(!!r?.live); (r?.waiting || []).forEach(add); })
      .catch(() => {});
  }, [add]);

  useEffect(() => { check(); }, [check]);
  useEffect(() => {
    const t = setInterval(check, live ? 5000 : isSocketConnected() ? 60_000 : 30_000);
    return () => clearInterval(t);
  }, [check, live]);
  // Só em desenvolvimento: simular um pedido na consola (window.__lfHumanCall({ callId, name, phone, reason }))
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    (window as any).__lfHumanCall = add;
    return () => { delete (window as any).__lfHumanCall; };
  }, [add]);
  useWebSocket({
    onVoiceHumanRequest: add,
    onVoiceHumanDone: (d) => remove(d.callId),
    onReconnect: check,
  });

  const current = joining ? null : queue[0] || null;
  useRing(!!current);

  const dismiss = (w: Waiting) => { dismissed.current.add(w.callId); remove(w.callId); };

  return (
    <>
      <AppModal
        open={!!current}
        onOpenChange={(v) => { if (!v && current) dismiss(current); }}
        size="sm"
        logo={(
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
            <PhoneIncoming className="h-5 w-5" />
          </span>
        )}
        title="Cliente à espera"
        footer={current ? (
          <>
            <Button variant="outline" onClick={() => dismiss(current)}>Agora não</Button>
            <Button onClick={() => { setJoining(current); remove(current.callId); }}>Atender</Button>
          </>
        ) : null}
      >
        {current && (
          <div className="space-y-1 text-center">
            <p className="text-base font-medium text-foreground" translate="no">{current.name || fmtPhone(current.phone)}</p>
            {current.reason && <p className="text-sm text-muted-foreground" translate="no">{current.reason}</p>}
            {current.agentName && (
              <p className="text-xs text-muted-foreground">
                <span translate="no">{current.agentName}</span> passou a chamada
              </p>
            )}
          </div>
        )}
      </AppModal>
      <JoinCallModal
        call={joining ? { id: joining.callId, phone_number: joining.phone, caller_name: joining.name, human_reason: joining.reason } : null}
        onClose={() => setJoining(null)}
        onEnded={() => setJoining(null)}
      />
    </>
  );
}
