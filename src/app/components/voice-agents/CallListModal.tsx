// Lista de chamadas: o agente liga a vários números, um de cada vez, dentro da agenda dele.
// Números colados ou de um ficheiro CSV, ou leads por etiqueta/etapa. Quem ainda não autorizou chamadas
// recebe primeiro o pedido (mensagem com a janela de 24 h aberta; fora dela, um modelo aprovado com o
// pedido de autorização). O agente liga quando o cliente aceitar.
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AppModal } from '../base/AppModal';
import { LogoBox } from '../base/LogoBox';
import { CheckList } from '../base/ChoiceList';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Textarea } from '../ui/textarea';
import { voiceAgentsApi, type WhatsAppCallsState } from '../../services/api/voice-agents';
import { whatsappBusinessApi, type WaTemplate } from '../../services/api/whatsapp-business';
import { conversationTagsApi } from '../../services/api/inbox';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  state: WhatsAppCallsState;
  onCreated: () => void;
}

const MAX = 1000;
const DEFAULT_PERMISSION = 'Olá {nome}! Podemos ligar-lhe pelo WhatsApp?';

/** Números com indicativo (10 a 15 dígitos) de um texto colado ou de um CSV */
export function extractNumbers(text: string): string[] {
  const found = String(text || '').match(/\+?\d[\d\s().-]{8,20}\d/g) || [];
  const out = new Set<string>();
  for (const raw of found) {
    const d = raw.replace(/\D/g, '');
    if (d.length >= 10 && d.length <= 15) out.add(d);
  }
  return [...out];
}

const hasCallPermission = (t: WaTemplate) => t.components.some((c) => /call_permission/i.test(String(c.type)));
const varsIn = (t: WaTemplate) => {
  const body = t.components.find((c) => c.type === 'BODY')?.text || '';
  return [...new Set([...body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
};

export function CallListModal({ open, onOpenChange, state, onCreated }: Props) {
  const numbers = state.channels.filter((c) => c.enabled && c.voice_agent_id);
  const agents = state.agents.filter((a) => a.ready);
  const [channelId, setChannelId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [name, setName] = useState('');
  const [pasted, setPasted] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [stages, setStages] = useState<string[]>([]);
  const [tagOptions, setTagOptions] = useState<{ value: string; label: string }[]>([]);
  const [stageOptions, setStageOptions] = useState<{ value: string; label: string }[]>([]);
  const [purpose, setPurpose] = useState('');
  const [greeting, setGreeting] = useState('');
  const [permissionText, setPermissionText] = useState(DEFAULT_PERMISSION);
  const [templates, setTemplates] = useState<WaTemplate[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [params, setParams] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const ch = numbers[0];
    setChannelId(ch?.id || '');
    setAgentId((agents.find((a) => a.id === ch?.voice_agent_id) || agents[0])?.id || '');
    setName(''); setPasted(''); setTags([]); setStages([]); setPurpose(''); setGreeting('');
    setPermissionText(DEFAULT_PERMISSION); setTemplateId(''); setParams([]);
    void conversationTagsApi.getCombinedTags().then((r) => {
      setTagOptions(r.lead_tags.map((t) => ({ value: t.name, label: t.name })));
      setStageOptions(r.funnel_stages
        .filter((s) => !['funnel:convertido', 'funnel:perdido'].includes(s.id))
        .map((s) => ({ value: s.id.replace(/^funnel:/, ''), label: `${s.name} (${s.count})` })));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Modelos aprovados com pedido de autorização de chamada, do número escolhido
  useEffect(() => {
    if (!open || !channelId) return;
    setTemplates([]);
    setTemplateId('');
    whatsappBusinessApi.templates(channelId)
      .then((list) => setTemplates(list.filter((t) => t.status === 'APPROVED' && hasCallPermission(t))))
      .catch(() => setTemplates([]));
  }, [open, channelId]);

  const parsed = useMemo(() => extractNumbers(pasted), [pasted]);
  const template = templates.find((t) => t.id === templateId) || null;
  const templateVars = template ? varsIn(template) : [];

  const pickTemplate = (id: string) => {
    setTemplateId(id);
    const t = templates.find((x) => x.id === id);
    // {{1}} costuma ser o nome do cliente
    setParams(t ? varsIn(t).map((_, i) => (i === 0 ? '{nome}' : '')) : []);
  };

  const loadCsv = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) { toast.error('Ficheiro demasiado grande (máximo 2 MB)'); return; }
    const found = extractNumbers(await file.text());
    if (!found.length) { toast.error('Não encontrei números com indicativo neste ficheiro'); return; }
    setPasted((p) => [p.trim(), found.join('\n')].filter(Boolean).join('\n'));
    toast.success(`${found.length} números encontrados`);
  };

  const submit = async () => {
    setBusy(true);
    try {
      const r = await voiceAgentsApi.createCallList({
        channel_id: channelId,
        voice_agent_id: agentId,
        name: name || undefined,
        numbers: parsed,
        tags,
        statuses: stages,
        purpose,
        greeting: greeting || undefined,
        permission_text: permissionText || undefined,
        permission_template: template ? { name: template.name, language: template.language, params } : null,
      });
      toast.success(`${r.added} números na lista${r.skipped ? ` · ${r.skipped} saltados (já agendados ou não querem contacto)` : ''}`);
      onOpenChange(false);
      onCreated();
    } catch (err: any) {
      const data = err?.response?.data;
      toast.error(data?.error || 'Não foi possível criar a lista');
      if (data?.code === 'NO_MINUTES' || data?.code === 'PLAN') window.dispatchEvent(new CustomEvent('leadflow:show-upgrade'));
    } finally {
      setBusy(false);
    }
  };

  const hasTargets = parsed.length > 0 || tags.length > 0 || stages.length > 0;
  const paramsOk = !template || params.length >= templateVars.length && params.slice(0, templateVars.length).every((p) => p.trim());
  const canSubmit = channelId && agentId && hasTargets && purpose.trim().length >= 5 && parsed.length <= MAX && paramsOk;
  const toggle = (list: string[], set: (v: string[]) => void) => (v: string) => set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  return (
    <AppModal
      open={open}
      onOpenChange={(v) => { if (!busy) onOpenChange(v); }}
      size="lg"
      logo={<LogoBox brand="whatsapp" />}
      title="Ligar a uma lista"
      footer={(
        <>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>Cancelar</Button>
          <Button onClick={() => void submit()} disabled={busy || !canSubmit}>{busy ? 'A criar…' : 'Começar'}</Button>
        </>
      )}
    >
      {numbers.length === 0 ? (
        <p className="text-sm text-muted-foreground">Ative "Atender" num número primeiro (secção Números).</p>
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {state.channels.length > 1 && (
              <div>
                <Label htmlFor="list-channel" className="mb-1.5 block">Ligar de</Label>
                <select id="list-channel" value={channelId} onChange={(e) => setChannelId(e.target.value)} className="w-full" translate="no">
                  {numbers.map((c) => <option key={c.id} value={c.id}>{c.phone || c.name}</option>)}
                </select>
              </div>
            )}
            <div className={state.channels.length > 1 ? '' : 'sm:col-span-2'}>
              <Label htmlFor="list-agent" className="mb-1.5 block">Agente</Label>
              <select id="list-agent" value={agentId} onChange={(e) => setAgentId(e.target.value)} className="w-full">
                {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </div>
          </div>

          <div>
            <Label htmlFor="list-name" className="mb-1.5 block">Nome da lista (opcional)</Label>
            <Input id="list-name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="Ex.: Promoção de dezembro" />
          </div>

          <div>
            <div className="mb-1.5 flex items-baseline justify-between">
              <Label htmlFor="list-numbers">Números</Label>
              <button type="button" onClick={() => fileRef.current?.click()} className="text-sm font-medium text-primary">Carregar CSV</button>
            </div>
            <Textarea
              id="list-numbers"
              rows={4}
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder={'258 84 123 4567\n258 85 765 4321'}
            />
            <p className={`mt-1 text-xs ${parsed.length > MAX ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}>
              {parsed.length > MAX ? `${parsed.length} números (máximo ${MAX})` : `${parsed.length} números`}
            </p>
            <input ref={fileRef} type="file" accept=".csv,.txt,text/csv,text/plain" className="hidden" onChange={(e) => { void loadCsv(e.target.files?.[0]); e.target.value = ''; }} />
          </div>

          {(tagOptions.length > 0 || stageOptions.length > 0) && (
            <details className="group rounded-lg border border-border">
              <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between px-3 text-sm font-medium text-foreground">
                Leads
                <span className="text-xs font-normal text-muted-foreground">
                  {tags.length + stages.length ? `${tags.length + stages.length} escolhidos` : 'Nenhum'}
                </span>
              </summary>
              <div className="space-y-4 border-t border-border p-3">
                {stageOptions.length > 0 && (
                  <div>
                    <Label className="mb-1.5 block">Etapa do funil</Label>
                    <CheckList items={stageOptions} selected={stages} onToggle={toggle(stages, setStages)} />
                  </div>
                )}
                {tagOptions.length > 0 && (
                  <div>
                    <Label className="mb-1.5 block">Etiquetas</Label>
                    <CheckList items={tagOptions} selected={tags} onToggle={toggle(tags, setTags)} />
                  </div>
                )}
              </div>
            </details>
          )}

          <div>
            <Label htmlFor="list-purpose" className="mb-1.5 block">Objetivo das chamadas</Label>
            <Textarea
              id="list-purpose"
              rows={3}
              maxLength={1500}
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              placeholder="Ex.: apresentar a promoção de dezembro e marcar uma visita à loja."
            />
          </div>

          <div>
            <Label htmlFor="list-greeting" className="mb-1.5 block">Primeira frase (opcional)</Label>
            <Input
              id="list-greeting"
              value={greeting}
              maxLength={500}
              onChange={(e) => setGreeting(e.target.value)}
              placeholder="Olá {nome}, fala a assistente virtual da loja. Tem um minuto?"
            />
          </div>

          <details className="group rounded-lg border border-border">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between px-3 text-sm font-medium text-foreground">
              Pedido de autorização
              <span className="text-xs font-normal text-muted-foreground">{template ? template.name : 'Só mensagem'}</span>
            </summary>
            <div className="space-y-4 border-t border-border p-3">
              <div>
                <Label htmlFor="list-perm" className="mb-1.5 block">Mensagem (cliente que escreveu nas últimas 24 horas)</Label>
                <Textarea id="list-perm" rows={2} maxLength={1024} value={permissionText} onChange={(e) => setPermissionText(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="list-template" className="mb-1.5 block">Modelo (restantes clientes)</Label>
                <select id="list-template" value={templateId} onChange={(e) => pickTemplate(e.target.value)} className="w-full" translate="no">
                  <option value="">{templates.length ? 'Sem modelo' : 'Nenhum modelo aprovado com pedido de chamada'}</option>
                  {templates.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.language}</option>)}
                </select>
              </div>
              {template && templateVars.map((n, i) => (
                <div key={n} className="flex items-center gap-2">
                  <code className="w-12 shrink-0 text-sm text-muted-foreground">{`{{${n}}}`}</code>
                  <Input
                    value={params[i] || ''}
                    onChange={(e) => { const p = [...params]; p[i] = e.target.value; setParams(p); }}
                    placeholder={i === 0 ? '{nome}' : 'Valor'}
                  />
                </div>
              ))}
            </div>
          </details>
        </div>
      )}
    </AppModal>
  );
}
