// Botão "Ligar com agente" no cabeçalho de uma conversa do WhatsApp Business: só aparece quando o número
// da conversa tem um agente de voz a atender. Abre o "Ligar" com o cliente e o número já escolhidos.
import { useEffect, useState } from 'react';
import { Phone } from 'lucide-react';
import { voiceAgentsApi, type WhatsAppCallsState } from '../../services/api/voice-agents';
import { CallModal } from './CallModal';

// Estado dos agentes partilhado por todas as conversas (evita um pedido por conversa)
let cached: { at: number; promise: Promise<WhatsAppCallsState | null> } | null = null;
function callsState(): Promise<WhatsAppCallsState | null> {
  if (!cached || Date.now() - cached.at > 60_000) {
    cached = { at: Date.now(), promise: voiceAgentsApi.getWhatsAppCalls().catch(() => null) };
  }
  return cached.promise;
}

interface Props {
  channelId: string | null | undefined;
  channelType: string | undefined;
  remoteJid: string | null | undefined;
  phone?: string | null;
}

export function ChatCallButton({ channelId, channelType, remoteJid, phone }: Props) {
  const [state, setState] = useState<WhatsAppCallsState | null>(null);
  const [open, setOpen] = useState(false);
  const jid = String(remoteJid || '');
  const eligible = channelType === 'whatsapp_cloud' && !!channelId && /@s\.whatsapp\.net$/.test(jid);

  useEffect(() => {
    if (!eligible) return;
    let alive = true;
    void callsState().then((s) => { if (alive) setState(s); });
    return () => { alive = false; };
  }, [eligible, channelId]);

  const channel = state?.available ? state.channels.find((c) => c.id === channelId) : null;
  if (!eligible || !channel?.enabled || !channel.voice_agent_id || !state?.agents.some((a) => a.ready)) return null;

  const to = jid.split('@')[0] || String(phone || '').replace(/\D/g, '');
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="p-2 rounded-lg text-muted-foreground hover:bg-muted/50 transition-all"
        title="Ligar com agente"
        aria-label="Ligar com agente"
      >
        <Phone size={16} />
      </button>
      <CallModal
        open={open}
        onOpenChange={setOpen}
        state={state!}
        onStarted={() => { cached = null; }}
        initialTo={to}
        initialChannelId={channelId!}
      />
    </>
  );
}
