// Agentes de voz: atendem as chamadas do WhatsApp Business.
// O cliente só cria o agente (nome, instruções, primeira frase, voz) e escolhe que número ele atende;
// chaves e contas do ElevenLabs ficam do lado da plataforma (api/src/routes/whatsapp-calls.routes.ts).
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pause, Pencil, PhoneCall, PhoneOutgoing, Play, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { PageAction, PageHeader } from '../base/PageHeader';
import { EmptyState } from '../base/EmptyState';
import { AppModal } from '../base/AppModal';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Textarea } from '../ui/textarea';
import { useConfirm } from '../ui/ConfirmDialog';
import { SkeletonVoiceAgentGrid } from '../ui/skeletons';
import { CallHistory, VoiceUsageCard, WhatsAppNumbers } from '../voice-agents/WhatsAppCallsPanel';
import { CallModal } from '../voice-agents/CallModal';
import { AGENT_TEMPLATES, ALL_ACTIONS, DEFAULT_AGENDA, hasPlaceholders, type AgentTemplate } from '../voice-agents/agentTemplates';
import { ActionsField, AgendaFields, AgentAvatar, AvatarPicker, TemplateCard } from '../voice-agents/AgentSettings';
import { CallLists, ScheduledCalls, fmtPhone } from '../voice-agents/WhatsAppCallsPanel';
import { JoinCallModal } from '../voice-agents/JoinCallModal';
import { CallListModal } from '../voice-agents/CallListModal';
import { CheckList } from '../base/ChoiceList';
import {
  voiceAgentsApi, DEFAULT_AMBIENCE, type AgentAmbience, type CallAgent, type CallAgentInput, type CallVoice, type WhatsAppCallsState,
} from '../../services/api/voice-agents';

interface VoiceAgentsPageProps {
  isDark?: boolean;
}

const LANGUAGES = [
  { value: 'pt', label: 'Português' },
  { value: 'en', label: 'English' },
  { value: 'es', label: 'Español' },
  { value: 'fr', label: 'Français' },
];

// Cartões e secções iguais em toda a página
const CARD = 'flex h-full min-w-0 flex-col rounded-lg border border-border bg-card p-4';
const ICON_BUTTON = 'flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 text-base font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  );
}

function CardGrid({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">{children}</div>;
}

const EMPTY: CallAgentInput = {
  name: '', instructions: '', greeting: '', voice_id: '', language: 'pt',
  tools: ALL_ACTIONS, agenda: DEFAULT_AGENDA, avatar_url: null, template_id: null,
  after_call_message: true, retry_no_answer: true, role: '', team: [], ambience: DEFAULT_AMBIENCE, human_transfer: true,
};
const AMBIENCES: { value: AgentAmbience['type']; label: string }[] = [
  { value: 'none', label: 'Sem som de fundo' },
  { value: 'sala', label: 'Sala silenciosa' },
  { value: 'escritorio', label: 'Escritório' },
  { value: 'atendimento', label: 'Centro de atendimento' },
  { value: 'cafe', label: 'Café' },
];
const VOLUMES: { value: AgentAmbience['volume']; label: string }[] = [
  { value: 'baixo', label: 'Baixo' },
  { value: 'medio', label: 'Médio' },
  { value: 'alto', label: 'Alto' },
];
const PLAN_RANK: Record<string, number> = { free: 0, business: 1, enterprise: 2 };
const showUpgrade = () => window.dispatchEvent(new CustomEvent('leadflow:show-upgrade'));

export default function VoiceAgentsPage(_props: VoiceAgentsPageProps) {
  const confirm = useConfirm();
  const [state, setState] = useState<WhatsAppCallsState | null>(null);
  const [loading, setLoading] = useState(true);
  const [voices, setVoices] = useState<CallVoice[]>([]);
  const [editing, setEditing] = useState<CallAgent | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<CallAgentInput>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [playing, setPlaying] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const load = useCallback(async () => {
    try {
      setState(await voiceAgentsApi.getWhatsAppCalls());
    } catch {
      setState(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Chamada a tocar ou em curso: atualiza o estado e os minutos a cada 5 s
  const live = !!state?.calls.some((c) => ['initiated', 'ringing', 'answered'].includes(c.status));
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(t);
  }, [live, load]);

  const [calling, setCalling] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  // Pessoa da equipa a atender uma chamada em curso
  const [joining, setJoining] = useState<WhatsAppCallsState['calls'][number] | null>(null);
  // Clientes à espera de uma pessoa (o agente pediu e ainda ninguém entrou)
  const waitingHuman = (state?.calls || []).filter((c) => c.status === 'answered' && c.human_requested_at && !c.human_joined_at);
  const canCall = !!state?.channels.some((c) => c.enabled && c.voice_agent_id);
  useEffect(() => () => { audioRef.current?.pause(); }, []);

  const loadVoices = async () => {
    if (voices.length) return;
    try {
      setVoices(await voiceAgentsApi.getCallVoices());
    } catch {
      toast.error('Não foi possível carregar as vozes');
    }
  };

  const limit = state?.limit ?? 0;
  const atLimit = limit !== -1 && (state?.agents.length ?? 0) >= limit;

  // Agente pronto de um plano acima do atual: aparece com cadeado e abre o upgrade
  const locked = (t: AgentTemplate) =>
    (PLAN_RANK[state?.plan || 'free'] ?? 0) < (PLAN_RANK[state?.template_plans?.[t.id] || t.plan] ?? 1);

  const openCreate = (template?: AgentTemplate) => {
    if (limit === 0 || (template && locked(template))) {
      showUpgrade();
      return;
    }
    if (atLimit) {
      toast.error('Chegou ao limite de agentes do seu plano');
      showUpgrade();
      return;
    }
    setEditing(null);
    setForm(template
      ? {
        ...EMPTY, name: template.name, greeting: template.greeting, instructions: template.instructions,
        tools: template.tools, agenda: template.agenda, template_id: template.id,
        // Agentes prontos soam como uma pessoa num escritório: fundo baixo e teclado ao usar as ações
        ambience: { type: 'escritorio', volume: 'baixo', typing: true },
      }
      : EMPTY);
    setOpen(true);
    void loadVoices();
  };

  const openEdit = (agent: CallAgent) => {
    setEditing(agent);
    setForm({
      name: agent.name, instructions: agent.instructions, greeting: agent.greeting, voice_id: agent.voice_id,
      language: agent.language || 'pt', tools: agent.tools || ALL_ACTIONS, agenda: agent.agenda || DEFAULT_AGENDA,
      avatar_url: agent.avatar_url || null, template_id: agent.template_id || null,
      after_call_message: agent.after_call_message !== false, retry_no_answer: agent.retry_no_answer !== false,
      role: agent.role || '', team: agent.team || [], ambience: agent.ambience || DEFAULT_AMBIENCE,
      human_transfer: agent.human_transfer !== false,
    });
    setOpen(true);
    void loadVoices();
  };

  const stopPreview = () => {
    audioRef.current?.pause();
    setPlaying(null);
  };

  const preview = (voice: CallVoice | undefined) => {
    if (!voice?.preview_url) return;
    if (playing === voice.voice_id) return stopPreview();
    audioRef.current?.pause();
    const audio = new Audio(voice.preview_url);
    audio.onended = () => setPlaying(null);
    audioRef.current = audio;
    setPlaying(voice.voice_id);
    audio.play().catch(() => setPlaying(null));
  };

  // Ouvir o som de fundo escolhido (o mesmo que o cliente vai ouvir, com teclado a meio se ligado)
  const [loadingAmbience, setLoadingAmbience] = useState(false);
  const previewAmbience = async () => {
    if (playing === 'ambience') return stopPreview();
    audioRef.current?.pause();
    setLoadingAmbience(true);
    try {
      const blob = await voiceAgentsApi.getAmbiencePreview(form.ambience || DEFAULT_AMBIENCE);
      const src = URL.createObjectURL(blob);
      const audio = new Audio(src);
      audio.onended = () => { setPlaying(null); URL.revokeObjectURL(src); };
      audioRef.current = audio;
      setPlaying('ambience');
      await audio.play().catch(() => setPlaying(null));
    } catch {
      toast.error('Não foi possível ouvir o som de fundo');
    } finally {
      setLoadingAmbience(false);
    }
  };
  const setAmbience = (patch: Partial<AgentAmbience>) => {
    if (playing === 'ambience') stopPreview();
    setForm({ ...form, ambience: { ...(form.ambience || DEFAULT_AMBIENCE), ...patch } });
  };

  const save = async () => {
    setSaving(true);
    try {
      await voiceAgentsApi.saveCallAgent(editing?.id || null, form);
      toast.success(editing ? 'Agente guardado' : 'Agente criado');
      stopPreview();
      setOpen(false);
      await load();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Não foi possível guardar');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (agent: CallAgent) => {
    const ok = await confirm(`O agente "${agent.name}" deixa de atender as chamadas.`, {
      title: 'Apagar agente',
      confirmLabel: 'Apagar',
      variant: 'danger',
    });
    if (!ok) return;
    try {
      await voiceAgentsApi.deleteCallAgent(agent.id);
      toast.success('Agente apagado');
      await load();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Não foi possível apagar');
    }
  };

  const voiceName = (id: string) => voices.find((v) => v.voice_id === id)?.name;
  const usedOn = (agentId: string) => state?.channels.filter((c) => c.voice_agent_id === agentId && c.enabled) || [];
  const selectedVoice = voices.find((v) => v.voice_id === form.voice_id);
  const unfilled = hasPlaceholders(`${form.greeting}\n${form.instructions}`);
  const canSave = form.name.trim() && form.instructions.trim() && form.greeting.trim() && form.voice_id && !unfilled;

  return (
    // Página normal: as margens e o deslizar vêm do PageContainer do Dashboard (como Campanhas, Funil…)
    <div className="w-full min-w-0">
      <PageHeader
        title="Agentes de voz"
        description="Atendem e fazem chamadas pelo WhatsApp"
        icon={PhoneCall}
        actions={state?.available && canCall
          ? <PageAction icon={PhoneOutgoing} label="Ligar" onClick={() => setCalling(true)} />
          : undefined}
        create={state?.available ? { label: 'Criar agente', onClick: () => openCreate() } : undefined}
      />

      <div className="space-y-8">
        {loading ? (
          <SkeletonVoiceAgentGrid count={3} />
        ) : !state?.available ? (
          <EmptyState icon={PhoneCall} title="Disponível em breve" description="Os agentes de voz ainda não estão ativos." />
        ) : (
          <>
            {/* Cliente em linha à espera de uma pessoa: atender aqui (o agente sai quando o áudio liga) */}
            {waitingHuman.map((c) => (
              <div key={c.id} className="flex items-center gap-3 rounded-lg border border-foreground/25 bg-card p-4">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                  <PhoneCall className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">
                    <span translate="no">{c.caller_name || fmtPhone(c.phone_number)}</span> quer falar com alguém
                  </p>
                  {c.human_reason && <p className="truncate text-xs text-muted-foreground" translate="no">{c.human_reason}</p>}
                </div>
                <Button onClick={() => setJoining(c)}>Atender</Button>
              </div>
            ))}

            {state.usage && limit !== 0 && <VoiceUsageCard usage={state.usage} />}

            <Section title="Agentes">
              {state.agents.length === 0 ? (
                <EmptyState
                  icon={PhoneCall}
                  title="Ainda sem agentes"
                  description={limit === 0 ? 'O seu plano não inclui agentes de voz.' : 'Crie um agente ou escolha um dos prontos.'}
                  action={limit === 0
                    ? <Button onClick={showUpgrade}>Melhorar plano</Button>
                    : <Button onClick={() => openCreate()}>Criar agente</Button>}
                />
              ) : (
                <CardGrid>
                  {state.agents.map((agent) => {
                    const numbers = usedOn(agent.id);
                    return (
                      <div key={agent.id} className={CARD}>
                        <div className="flex items-start gap-3">
                          <AgentAvatar name={agent.name} url={agent.avatar_url} />
                          <div className="min-w-0 flex-1">
                            <h3 className="truncate text-sm font-semibold text-foreground" translate="no">{agent.name}</h3>
                            <p className="mt-0.5 truncate text-xs text-muted-foreground">
                              {numbers.length
                                ? `Atende ${numbers.map((n) => n.phone || n.name).join(', ')}`
                                : agent.ready ? 'Sem número' : 'Por concluir'}
                            </p>
                          </div>
                          <div className="-mr-2 -mt-2 flex shrink-0">
                            <button type="button" onClick={() => openEdit(agent)} className={ICON_BUTTON} aria-label="Editar">
                              <Pencil className="h-4 w-4" />
                            </button>
                            <button type="button" onClick={() => void remove(agent)} className={`${ICON_BUTTON} hover:text-red-600`} aria-label="Apagar">
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </div>
                        {agent.greeting && (
                          <p className="mt-3 line-clamp-2 text-sm text-muted-foreground" translate="no">“{agent.greeting}”</p>
                        )}
                      </div>
                    );
                  })}
                </CardGrid>
              )}
            </Section>

            <Section title="Agentes prontos">
              <CardGrid>
                {AGENT_TEMPLATES.map((t) => (
                  <TemplateCard key={t.id} template={t} locked={locked(t)} onClick={() => openCreate(t)} className={CARD} />
                ))}
              </CardGrid>
            </Section>

            <Section title="Números">
              <WhatsAppNumbers state={state} onChanged={() => void load()} />
            </Section>

            {(state.lists?.length ?? 0) > 0 && (
              <Section title="Listas de chamadas">
                <CallLists lists={state.lists!} onChanged={() => void load()} />
              </Section>
            )}

            {(state.callbacks?.length ?? 0) > 0 && (
              <Section title="Chamadas agendadas">
                <ScheduledCalls items={state.callbacks!} onChanged={() => void load()} />
              </Section>
            )}

            <Section title="Chamadas">
              <CallHistory calls={state.calls} onChanged={() => void load()} onJoin={setJoining} />
            </Section>
            <CallModal open={calling} onOpenChange={setCalling} state={state} onStarted={() => void load()} onList={() => setListOpen(true)} />
            <CallListModal open={listOpen} onOpenChange={setListOpen} state={state} onCreated={() => void load()} />
            <JoinCallModal
              call={joining}
              onClose={() => setJoining(null)}
              onEnded={() => { setJoining(null); void load(); }}
            />
          </>
        )}
      </div>

      <AppModal
        open={open}
        onOpenChange={(v) => { if (!saving) { if (!v) stopPreview(); setOpen(v); } }}
        size="md"
        title={editing ? 'Editar agente' : 'Novo agente'}
        footer={(
          <>
            <Button variant="outline" onClick={() => { stopPreview(); setOpen(false); }} disabled={saving}>Cancelar</Button>
            <Button onClick={save} disabled={saving || !canSave}>{saving ? 'A guardar…' : 'Guardar'}</Button>
          </>
        )}
      >
        <div className="space-y-4">
          {unfilled && (
            <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground">
              Troque os campos entre [ ] pelos dados da sua empresa.
            </p>
          )}
          <AvatarPicker name={form.name} url={form.avatar_url} onChange={(url) => setForm({ ...form, avatar_url: url })} />

          <div>
            <Label htmlFor="va-name" className="mb-1.5 block">Nome</Label>
            <Input id="va-name" value={form.name} maxLength={100} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Ex.: Receção" />
          </div>

          <div>
            <Label htmlFor="va-greeting" className="mb-1.5 block">Primeira frase</Label>
            <Input
              id="va-greeting"
              value={form.greeting}
              maxLength={500}
              onChange={(e) => setForm({ ...form, greeting: e.target.value })}
              placeholder="Olá, em que posso ajudar?"
            />
          </div>

          <div>
            <Label htmlFor="va-instructions" className="mb-1.5 block">Instruções</Label>
            <Textarea
              id="va-instructions"
              value={form.instructions}
              maxLength={8000}
              rows={7}
              onChange={(e) => setForm({ ...form, instructions: e.target.value })}
              placeholder="Quem é, o que vende, horários, preços e o que deve fazer em cada caso."
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="va-voice" className="mb-1.5 block">Voz</Label>
              <div className="flex gap-2">
                <select
                  id="va-voice"
                  value={form.voice_id}
                  onChange={(e) => { stopPreview(); setForm({ ...form, voice_id: e.target.value }); }}
                  className="min-w-0 flex-1"
                >
                  <option value="">{voices.length ? 'Escolher voz' : 'A carregar…'}</option>
                  {form.voice_id && !voiceName(form.voice_id) && voices.length > 0 && <option value={form.voice_id}>Voz atual</option>}
                  {voices.map((v) => (
                    <option key={v.voice_id} value={v.voice_id}>
                      {v.name}{v.gender ? ` · ${v.gender === 'female' ? 'feminina' : v.gender === 'male' ? 'masculina' : v.gender}` : ''}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => preview(selectedVoice)}
                  disabled={!selectedVoice?.preview_url}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-border text-foreground hover:bg-muted disabled:opacity-40"
                  aria-label={playing ? 'Parar' : 'Ouvir'}
                >
                  {playing && playing === form.voice_id ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                </button>
              </div>
            </div>
            <div>
              <Label htmlFor="va-lang" className="mb-1.5 block">Idioma</Label>
              <select
                id="va-lang"
                value={form.language}
                onChange={(e) => setForm({ ...form, language: e.target.value })}
                className="w-full"
                translate="no"
              >
                {LANGUAGES.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
              </select>
            </div>
          </div>

          {/* Equipa: este agente pode passar a chamada a colegas sem o cliente notar (mesma voz, mesmo contexto) */}
          <details className="group rounded-lg border border-border">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between px-3 text-sm font-medium text-foreground">
              Equipa
              <span className="text-xs font-normal text-muted-foreground">
                {(form.team || []).length ? `${(form.team || []).length} colegas` : 'Sozinho'}
              </span>
            </summary>
            <div className="space-y-4 border-t border-border p-3">
              <div>
                <Label htmlFor="va-role" className="mb-1.5 block">Função</Label>
                <Input
                  id="va-role"
                  value={form.role || ''}
                  maxLength={200}
                  onChange={(e) => setForm({ ...form, role: e.target.value })}
                  placeholder="Ex.: marca consultas e remarca"
                />
              </div>
              <div>
                <Label className="mb-1.5 block">Pode passar a chamada a</Label>
                <CheckList
                  items={(state?.agents || []).filter((a) => a.id !== editing?.id).map((a) => ({ value: a.id, label: a.name }))}
                  selected={form.team || []}
                  onToggle={(id) => {
                    const team = form.team || [];
                    setForm({ ...form, team: team.includes(id) ? team.filter((x) => x !== id) : [...team, id] });
                  }}
                  empty="Crie outro agente para formar uma equipa."
                />
              </div>
              {/* Pessoa da equipa: atende no LeadsFlow, na mesma chamada e no mesmo número */}
              <CheckList
                items={[{ value: 'human_transfer', label: 'Passar a uma pessoa da equipa quando o cliente pedir' }]}
                selected={form.human_transfer !== false ? ['human_transfer'] : []}
                onToggle={() => setForm({ ...form, human_transfer: form.human_transfer === false })}
              />
            </div>
          </details>

          <details className="group rounded-lg border border-border">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between px-3 text-sm font-medium text-foreground">
              Depois da chamada
              <span className="text-xs font-normal text-muted-foreground">
                {[form.after_call_message !== false, form.retry_no_answer !== false].filter(Boolean).length} de 2
              </span>
            </summary>
            <div className="border-t border-border p-3">
              <CheckList
                items={[
                  { value: 'after_call_message', label: 'Mensagem no WhatsApp com o combinado' },
                  { value: 'retry_no_answer', label: 'Voltar a ligar se não atender' },
                ]}
                selected={[
                  ...(form.after_call_message !== false ? ['after_call_message'] : []),
                  ...(form.retry_no_answer !== false ? ['retry_no_answer'] : []),
                ]}
                onToggle={(v) => setForm({ ...form, [v]: (form as any)[v] === false })}
              />
            </div>
          </details>

          {/* Som de fundo: gerado na ponte por baixo da voz (baixa quando o agente fala) */}
          <details className="group rounded-lg border border-border">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between px-3 text-sm font-medium text-foreground">
              Som de fundo
              <span className="text-xs font-normal text-muted-foreground">
                {(form.ambience?.type || 'none') === 'none'
                  ? (form.ambience?.typing ? 'Teclado' : 'Desligado')
                  : AMBIENCES.find((a) => a.value === form.ambience?.type)?.label}
              </span>
            </summary>
            <div className="space-y-4 border-t border-border p-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="va-ambience" className="mb-1.5 block">Ambiente</Label>
                  <select
                    id="va-ambience"
                    value={form.ambience?.type || 'none'}
                    onChange={(e) => setAmbience({ type: e.target.value as AgentAmbience['type'] })}
                    className="w-full"
                  >
                    {AMBIENCES.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
                  </select>
                </div>
                <div>
                  <Label htmlFor="va-ambience-volume" className="mb-1.5 block">Volume</Label>
                  <select
                    id="va-ambience-volume"
                    value={form.ambience?.volume || 'medio'}
                    onChange={(e) => setAmbience({ volume: e.target.value as AgentAmbience['volume'] })}
                    disabled={(form.ambience?.type || 'none') === 'none' && !form.ambience?.typing}
                    className="w-full"
                  >
                    {VOLUMES.map((v) => <option key={v.value} value={v.value}>{v.label}</option>)}
                  </select>
                </div>
              </div>
              <CheckList
                items={[{ value: 'typing', label: 'Som de teclado enquanto usa as ações' }]}
                selected={form.ambience?.typing ? ['typing'] : []}
                onToggle={() => setAmbience({ typing: !form.ambience?.typing })}
              />
              {((form.ambience?.type || 'none') !== 'none' || form.ambience?.typing) && (
                <Button type="button" variant="outline" onClick={() => void previewAmbience()} disabled={loadingAmbience}>
                  {playing === 'ambience' ? 'Parar' : loadingAmbience ? 'A preparar…' : 'Ouvir'}
                </Button>
              )}
            </div>
          </details>

          <details className="group rounded-lg border border-border">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between px-3 text-sm font-medium text-foreground">
              Ações na chamada
              <span className="text-xs font-normal text-muted-foreground">{(form.tools || ALL_ACTIONS).length} de {ALL_ACTIONS.length}</span>
            </summary>
            <div className="border-t border-border p-3">
              <ActionsField value={form.tools} onChange={(tools) => setForm({ ...form, tools })} />
            </div>
          </details>

          {(form.tools || ALL_ACTIONS).includes('agenda') && (
            <details className="group rounded-lg border border-border">
              <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between px-3 text-sm font-medium text-foreground">
                Agenda
                <span className="text-xs font-normal text-muted-foreground" translate="no">
                  {(form.agenda || DEFAULT_AGENDA).business_hours_start}–{(form.agenda || DEFAULT_AGENDA).business_hours_end}
                </span>
              </summary>
              <div className="border-t border-border p-3">
                <AgendaFields value={form.agenda} onChange={(agenda) => setForm({ ...form, agenda })} />
              </div>
            </details>
          )}
        </div>
      </AppModal>
    </div>
  );
}
