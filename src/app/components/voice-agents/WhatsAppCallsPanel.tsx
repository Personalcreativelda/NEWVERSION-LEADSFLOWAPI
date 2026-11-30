// Números WhatsApp Business (que agente atende) e histórico das chamadas atendidas.
import { useEffect, useState } from 'react';
import { PhoneIncoming, PhoneOutgoing } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../ui/button';
import { Switch } from '../ui/switch';
import { saveFile } from '../../lib/saveFile';
import { voiceAgentsApi, type CallList, type VoiceCallback, type VoiceUsage, type WhatsAppCallsState } from '../../services/api/voice-agents';

const fmtDuration = (s: number | null) => {
  const n = Number(s) || 0;
  if (!n) return '—';
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
};

/** 258849998877 → +258 84 999 8877 (igual aos números da empresa); outros países em grupos de 3 */
export const fmtPhone = (raw: string) => {
  const d = String(raw || '').replace(/\D/g, '');
  if (!d) return raw;
  if (d.startsWith('258') && d.length === 12) return `+258 ${d.slice(3, 5)} ${d.slice(5, 8)} ${d.slice(8)}`;
  return `+${d.replace(/(\d{3})(?=\d)/g, '$1 ')}`;
};

const fmtWhen = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString('pt-PT', {
    day: '2-digit', month: '2-digit', ...(sameYear ? {} : { year: 'numeric' }), hour: '2-digit', minute: '2-digit',
  });
};

const STATUS: Record<string, string> = {
  ringing: 'A tocar',
  answered: 'Em curso',
  completed: 'Atendida',
  'no-answer': 'Não atendida',
  failed: 'Falhou',
  initiated: 'A ligar',
  rejected: 'Recusada',
};

// Porque é que a chamada recebida foi recusada (voice-usage.service)
const REJECT_REASON: Record<string, string> = {
  NO_MINUTES: 'Recusada porque os minutos do plano acabaram.',
  PLAN: 'Recusada porque o plano não inclui chamadas.',
  CALLER_LIMIT: 'Recusada: este número já ligou muitas vezes nas últimas 24 horas.',
};

/** Minutos de chamadas usados neste período (recebidas + feitas) */
export function VoiceUsageCard({ usage }: { usage: VoiceUsage }) {
  const used = Math.ceil(usage.used_seconds / 60);
  const unlimited = usage.minutes_limit === -1;
  const pct = unlimited ? 0 : Math.min(100, (usage.used_seconds / Math.max(1, usage.minutes_limit * 60)) * 100);
  const out = !unlimited && usage.remaining_seconds < 30;
  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-medium text-foreground">Minutos de chamadas</p>
        <p className="text-sm tabular-nums text-foreground">
          {unlimited ? `${used} min` : `${used} de ${usage.minutes_limit} min`}
        </p>
      </div>
      {!unlimited && (
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted">
          <div
            className={`h-full rounded-full ${out ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-primary'}`}
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {`Até ${usage.call_max_minutes} min por chamada · recebidas e feitas`}
        </p>
        {out && (
          <Button onClick={() => window.dispatchEvent(new CustomEvent('leadflow:show-upgrade'))}>Melhorar plano</Button>
        )}
      </div>
    </div>
  );
}

export function WhatsAppNumbers({ state, onChanged }: { state: WhatsAppCallsState; onChanged: () => void }) {
  const [saving, setSaving] = useState<string | null>(null);
  const readyAgents = state.agents.filter((a) => a.ready);

  const save = async (channelId: string, enabled: boolean, voiceAgentId: string | null) => {
    if (enabled && !voiceAgentId) {
      toast.error('Escolha o agente');
      return;
    }
    setSaving(channelId);
    try {
      await voiceAgentsApi.setWhatsAppCalls(channelId, { enabled, voice_agent_id: voiceAgentId });
      toast.success(enabled ? 'Chamadas ativadas' : 'Guardado');
      onChanged();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Não foi possível guardar');
    } finally {
      setSaving(null);
    }
  };

  if (state.channels.length === 0) {
    return (
      <p className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
        Ligue um número WhatsApp Business na caixa de entrada.
      </p>
    );
  }

  return (
    <div className="divide-y divide-border rounded-lg border border-border bg-card">
      {state.channels.map((ch) => (
        <div key={ch.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground">{ch.name}</p>
            {ch.phone && <p className="text-xs text-muted-foreground" translate="no">{ch.phone}</p>}
          </div>
          <div className="flex items-center gap-3">
            <select
              value={ch.voice_agent_id || ''}
              disabled={saving === ch.id || readyAgents.length === 0}
              // Trocar de agente mantém o estado; escolher um agente num número desligado não liga sozinho
              onChange={(e) => void save(ch.id, ch.enabled && !!e.target.value, e.target.value || null)}
              className="min-w-0 flex-1 sm:w-56 sm:flex-none"
              aria-label="Agente"
            >
              <option value="">{readyAgents.length ? 'Escolher agente' : 'Crie um agente primeiro'}</option>
              {readyAgents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
            <label className="flex shrink-0 items-center gap-2 text-sm text-foreground">
              <Switch
                checked={ch.enabled}
                // Sem agente fica visível (desativado ficava quase invisível): ao tocar pede o agente
                disabled={saving === ch.id}
                onCheckedChange={(v) => void save(ch.id, v, ch.voice_agent_id)}
              />
              Atender
            </label>
          </div>
        </div>
      ))}
    </div>
  );
}

type Call = WhatsAppCallsState['calls'][number];

/** Gravação da chamada: descarrega só quando a pessoa carrega em "Ouvir chamada" */
function CallRecording({ call }: { call: Call }) {
  const [blob, setBlob] = useState<Blob | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [missing, setMissing] = useState(false);

  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);

  const load = async () => {
    setLoading(true);
    try {
      const b = await voiceAgentsApi.getCallRecording(call.id);
      setBlob(b);
      setUrl(URL.createObjectURL(b));
    } catch (err: any) {
      if (err?.response?.status === 404) setMissing(true);
      else toast.error('Não foi possível carregar a gravação');
    } finally {
      setLoading(false);
    }
  };

  if (!call.has_audio || missing) return <p className="text-xs text-muted-foreground">Sem gravação.</p>;
  if (!url) {
    return (
      <Button variant="outline" onClick={() => void load()} disabled={loading}>
        {loading ? 'A carregar…' : 'Ouvir chamada'}
      </Button>
    );
  }
  const date = call.started_at ? new Date(call.started_at).toISOString().slice(0, 16).replace(/[T:]/g, '-') : call.id;
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <audio controls autoPlay src={url} className="h-10 w-full min-w-0 sm:flex-1" />
      <Button
        variant="outline"
        onClick={() => blob && void saveFile(`chamada-${date}.mp3`, blob, blob.type || 'audio/mpeg')}
      >
        Descarregar
      </Button>
    </div>
  );
}

const LIVE = ['initiated', 'ringing', 'answered'];


export function CallHistory({ calls, onChanged, onJoin }: {
  calls: WhatsAppCallsState['calls']; onChanged?: () => void; onJoin?: (call: Call) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [hanging, setHanging] = useState<string | null>(null);
  if (calls.length === 0) {
    return <p className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">Ainda sem chamadas.</p>;
  }

  // Desligar pelo painel uma chamada em curso (ou a tocar)
  const hangup = async (id: string) => {
    setHanging(id);
    try {
      await voiceAgentsApi.hangupCall(id);
      toast.success('Chamada desligada');
      onChanged?.();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Não foi possível desligar');
    } finally {
      setHanging(null);
    }
  };

  return (
    <div className="divide-y divide-border rounded-lg border border-border bg-card">
      {calls.map((c) => (
        <div key={c.id} className="p-4">
          <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setOpen(open === c.id ? null : c.id)}
            aria-expanded={open === c.id}
            className="flex min-w-0 flex-1 items-center gap-3 text-left"
          >
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
              title={c.direction === 'outbound' ? 'Feita' : 'Recebida'}
            >
              {c.direction === 'outbound' ? <PhoneOutgoing className="h-4 w-4" /> : <PhoneIncoming className="h-4 w-4" />}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-foreground" translate="no">{c.caller_name || fmtPhone(c.phone_number)}</p>
              <p className="truncate text-xs text-muted-foreground" translate="no">
                {c.caller_name ? `${fmtPhone(c.phone_number)} · ` : ''}{fmtWhen(c.started_at)}
              </p>
            </div>
            <div className="shrink-0 text-right">
              <p className="text-sm tabular-nums text-foreground">{fmtDuration(c.duration_seconds)}</p>
              <p className="text-xs text-muted-foreground">{STATUS[c.status] || c.status}</p>
            </div>
          </button>
          {LIVE.includes(c.status) && (
            <div className="flex shrink-0 gap-2">
              {/* Atender: a pessoa da equipa entra na chamada (o agente sai) */}
              {c.status === 'answered' && !c.human_joined_at && onJoin && (
                <Button onClick={() => onJoin(c)}>Atender</Button>
              )}
              <Button variant="destructive" onClick={() => void hangup(c.id)} disabled={hanging === c.id}>
                {hanging === c.id ? 'A desligar…' : 'Desligar'}
              </Button>
            </div>
          )}
          </div>
          {open === c.id && (
            <div className="mt-3 space-y-3 sm:pl-[52px]">
              <p className="text-xs text-muted-foreground">
                {c.direction === 'outbound' ? 'Feita' : 'Recebida'}{c.agent_name ? ` · ${c.agent_name}` : ''}
                {c.human_joined_at ? ' · Atendida pela equipa' : ''}
              </p>
              {c.status === 'rejected' && c.reject_reason && REJECT_REASON[c.reject_reason] && (
                <p className="text-sm text-foreground">{REJECT_REASON[c.reject_reason]}</p>
              )}
              {c.purpose && <p className="text-sm text-muted-foreground" translate="no">Objetivo: {c.purpose}</p>}
              <CallRecording call={c} />
              <p className="whitespace-pre-wrap rounded-md bg-muted p-3 text-sm text-foreground" translate="no">
                {c.transcript || 'Sem transcrição.'}
              </p>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

const CALLBACK_STATUS: Record<string, string> = {
  pending: 'Agendada',
  waiting_permission: 'À espera de autorização',
  calling: 'A ligar',
};

/** Chamadas que os agentes vão fazer: pedidas pelo cliente ou novas tentativas */
export function ScheduledCalls({ items, onChanged }: { items: VoiceCallback[]; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const cancel = async (id: string) => {
    setBusy(id);
    try {
      await voiceAgentsApi.cancelCallback(id);
      toast.success('Chamada cancelada');
      onChanged();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Não foi possível cancelar');
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="divide-y divide-border rounded-lg border border-border bg-card">
      {items.map((c) => (
        <div key={c.id} className="flex items-center gap-3 p-4">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <PhoneOutgoing className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground" translate="no">{c.lead_name || fmtPhone(c.phone)}</p>
            <p className="truncate text-xs text-muted-foreground" translate="no">
              {fmtWhen(c.scheduled_at)}{c.agent_name ? ` · ${c.agent_name}` : ''}{c.reason ? ` · ${c.reason}` : ''}
            </p>
          </div>
          <div className="shrink-0 text-right">
            <p className="text-xs text-muted-foreground">
              {c.source === 'retry' ? `Nova tentativa ${c.attempt}` : CALLBACK_STATUS[c.status] || c.status}
            </p>
            {c.status !== 'calling' && (
              <button
                type="button"
                onClick={() => void cancel(c.id)}
                disabled={busy === c.id}
                className="h-8 text-xs font-medium text-muted-foreground hover:text-red-600 disabled:opacity-50"
              >
                Cancelar
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Listas de chamadas: progresso e cancelar o que falta */
export function CallLists({ lists, onChanged }: { lists: CallList[]; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const cancel = async (id: string) => {
    setBusy(id);
    try {
      const r = await voiceAgentsApi.cancelCallList(id);
      toast.success(r.cancelled ? `${r.cancelled} chamadas canceladas` : 'Nada por cancelar');
      onChanged();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Não foi possível cancelar');
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="divide-y divide-border rounded-lg border border-border bg-card">
      {lists.map((l) => {
        const open = l.pending + l.waiting;
        const pct = l.total ? Math.round(((l.done + l.failed) / l.total) * 100) : 0;
        return (
          <div key={l.id} className="space-y-2 p-4">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-foreground" translate="no">{l.name || l.purpose || 'Lista'}</p>
                <p className="truncate text-xs text-muted-foreground" translate="no">
                  {fmtWhen(l.created_at)}{l.agent_name ? ` · ${l.agent_name}` : ''} · {l.total} números
                </p>
              </div>
              {open > 0 && (
                <button
                  type="button"
                  onClick={() => void cancel(l.id)}
                  disabled={busy === l.id}
                  className="h-8 shrink-0 text-xs font-medium text-muted-foreground hover:text-red-600 disabled:opacity-50"
                >
                  Cancelar
                </button>
              )}
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div className="h-full rounded-full bg-primary" style={{ width: `${pct}%` }} />
            </div>
            <p className="text-xs text-muted-foreground">
              {`${l.done} feitas · ${l.pending} por ligar · ${l.waiting} à espera de autorização · ${l.failed} sem chamada`}
            </p>
          </div>
        );
      })}
    </div>
  );
}
