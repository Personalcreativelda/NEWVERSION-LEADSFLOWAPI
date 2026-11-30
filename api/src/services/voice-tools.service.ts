// Ferramentas dos agentes de voz: durante a chamada o agente pode agir no LeadsFlow, como os
// assistentes do WhatsApp (marcar, mover o lead no funil, etiquetar, guardar dados, passar à equipa…).
//
//   ElevenLabs ──client_tool_call──► ponte ──POST /api/webhooks/voice-bridge/tool──► runVoiceTool()
//            ◄─client_tool_result──        ◄──────────── { result, is_error } ─────────────
//
// As ferramentas são "client tools" criadas uma vez na conta ElevenLabs da plataforma
// (POST /v1/convai/tools) e ligadas a cada agente por tool_ids (whatsapp-calls.service → agentBody).
// A tabela voice_tools guarda a id de cada uma; mudar TOOLS → atualizadas ao arrancar (impressão digital).
//
// Cada chamada fica ligada a um lead e a uma conversa do WhatsApp desse número (callContext): as
// marcações, notas e mudanças de etapa aparecem na caixa de entrada e no funil como as do assistente.
import { createHash } from 'crypto';
import { query } from '../database/connection';
import { ConversationsService } from './conversations.service';
import { findOrCreateLead } from './leads-dedup.service';
import { agendaBlock, agendaOptions, applyDecision } from './appointments.service';
import { flowExecutionService } from './flow-execution.service';
import { notificationsService } from './notifications.service';
import { META_EVENTS, queueEvent } from './meta-conversions.service';
import { conversationWindow } from './whatsapp-window.service';
import { getWebSocketService } from './websocket.service';
import { userTimezone } from '../utils/user-timezone';
import { afterCallMessage, requestCallback } from './voice-followup.service';
// Referência circular (whatsapp-calls importa este ficheiro): só usado dentro das funções
import { agentInputFromRow, agentPrompt, agentSessionUrl } from './whatsapp-calls.service';

const ELEVEN = 'https://api.elevenlabs.io/v1';
const conversations = new ConversationsService();
const parse = (v: any) => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return {}; } })() : v || {});
const digits = (s: string) => String(s || '').replace(/\D/g, '');

export const STAGES: Record<string, string> = {
  novo: 'Novo', contatado: 'Contactado', qualificado: 'Qualificado', negociacao: 'Negociação', convertido: 'Convertido', perdido: 'Perdido',
};

// ── Definições (as descrições são o que o agente lê para decidir quando usar) ──
const str = (description: string) => ({ type: 'string', description });
const TOOLS: { name: string; description: string; parameters: any }[] = [
  {
    name: 'ver_horarios',
    description: 'Vê a agenda: data e hora de agora, horário de funcionamento, horários ocupados nos próximos 14 dias e as marcações deste cliente. Usa sempre antes de propor ou confirmar uma hora.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'marcar',
    description: 'Marca uma consulta, reunião ou visita depois de o cliente CONFIRMAR o dia e a hora. Devolve se ficou marcado ou porque não deu.',
    parameters: {
      type: 'object',
      properties: {
        data_hora: str('Dia e hora local no formato AAAA-MM-DDTHH:mm'),
        assunto: str('Título curto, ex.: Consulta de limpeza - Ana'),
        notas: str('O que ficou combinado (opcional)'),
      },
      required: ['data_hora', 'assunto'],
    },
  },
  {
    name: 'remarcar',
    description: 'Muda a hora de uma marcação deste cliente, depois de ele confirmar a nova hora.',
    parameters: { type: 'object', properties: { data_hora: str('Novo dia e hora local, AAAA-MM-DDTHH:mm') }, required: ['data_hora'] },
  },
  {
    name: 'desmarcar',
    description: 'Cancela a marcação deste cliente quando ele pede para desmarcar.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'mover_etapa',
    description: 'Muda a etapa do cliente no funil de vendas: contatado (conversou), qualificado (tem interesse real e perfil), negociacao (a discutir preço ou condições), convertido (comprou ou fechou), perdido (não quer).',
    parameters: {
      type: 'object',
      properties: { etapa: { type: 'string', description: 'Uma de: contatado, qualificado, negociacao, convertido, perdido' } },
      required: ['etapa'],
    },
  },
  {
    name: 'etiquetar',
    description: 'Põe uma etiqueta no cliente (ex.: interessado, pediu-orcamento, voltar-a-ligar). As etiquetas podem iniciar fluxos de remarketing.',
    parameters: { type: 'object', properties: { etiqueta: str('Etiqueta curta, minúsculas, com hífenes') }, required: ['etiqueta'] },
  },
  {
    name: 'guardar_contacto',
    description: 'Guarda dados que o cliente disse: nome, email ou uma nota (o que procura, orçamento, morada, prazo).',
    parameters: {
      type: 'object',
      properties: { nome: str('Nome do cliente'), email: str('Email'), nota: str('Informação útil para a equipa') },
      required: [],
    },
  },
  {
    name: 'registar_conversao',
    description: 'Regista uma conversão para a Meta quando acontece na chamada: Purchase (compra, com valor), Lead, QualifiedLead, AddToCart, InitiateCheckout, OrderCreated, OrderDelivered.',
    parameters: {
      type: 'object',
      properties: { evento: str('Nome do evento'), valor: { type: 'number', description: 'Valor (compras)' }, moeda: str('Moeda, ex.: MZN') },
      required: ['evento'],
    },
  },
  {
    name: 'enviar_mensagem',
    description: 'Envia uma mensagem escrita ao cliente pelo WhatsApp (ex.: link, preço, morada) quando ele pede ou quando ajuda. Pode não ser possível se o cliente não escreveu nas últimas 24 horas.',
    parameters: { type: 'object', properties: { texto: str('Texto da mensagem') }, required: ['texto'] },
  },
  {
    name: 'passar_colega',
    description: 'Passa a chamada a um colega da equipa quando o pedido é da área dele. O cliente não nota a troca: não o anuncies.',
    parameters: {
      type: 'object',
      properties: {
        colega: str('Nome do colega, como aparece na lista da equipa'),
        resumo: str('O que o cliente quer e o que já foi dito/combinado (para o colega continuar)'),
        frase: str('A próxima frase a dizer ao cliente, na mesma conversa, sem anunciar a troca (ex.: "Claro, vamos ver isso.")'),
      },
      required: ['colega', 'resumo'],
    },
  },
  {
    name: 'agendar_chamada',
    description: 'Agenda uma nova chamada quando o cliente pede para ligar mais tarde (ex.: "ligue-me amanhã às 10h"). Confirma o dia e a hora antes.',
    parameters: {
      type: 'object',
      properties: { data_hora: str('Dia e hora local, AAAA-MM-DDTHH:mm'), motivo: str('Porque se vai ligar (o que ficou pendente)') },
      required: ['data_hora'],
    },
  },
  {
    name: 'passar_equipa',
    description: 'Chama uma pessoa da equipa para esta chamada (o cliente pediu para falar com alguém, reclamação, caso que não sabes resolver). Segue o que o resultado disser.',
    parameters: { type: 'object', properties: { motivo: str('Porque precisa da equipa') }, required: ['motivo'] },
  },
];

/** Nomes das ferramentas */
export const TOOL_NAMES = TOOLS.map((t) => t.name);
/** Ações que o painel mostra, em grupos (agenda = ver_horarios + marcar + remarcar + desmarcar) */
export const TOOL_GROUPS: Record<string, string[]> = {
  agenda: ['ver_horarios', 'marcar', 'remarcar', 'desmarcar'],
  funil: ['mover_etapa'],
  etiquetas: ['etiquetar'],
  contacto: ['guardar_contacto'],
  conversoes: ['registar_conversao'],
  mensagens: ['enviar_mensagem'],
  equipa: ['passar_equipa'],
  chamadas: ['agendar_chamada'],
  // Só para agentes com colegas (whatsapp-calls.service acrescenta-o quando há equipa)
  colegas: ['passar_colega'],
};
/** Grupos que um agente tem sem escolha (todos menos "colegas", que depende da equipa) */
export const defaultToolGroups = () => Object.keys(TOOL_GROUPS).filter((g) => g !== 'colegas');
/** Grupos ligados no agente (call_config.tools) → ferramentas; sem escolha: todas menos "colegas" */
export function enabledTools(groups?: unknown): string[] {
  const list = Array.isArray(groups) ? groups.map(String) : defaultToolGroups();
  return list.flatMap((g) => TOOL_GROUPS[g] || []);
}

const HINTS: Record<string, string> = {
  agenda: 'Antes de propor ou confirmar uma hora usa ver_horarios; marca, remarca ou desmarca só depois de o cliente confirmar.',
  funil: 'Quando o cliente mostra interesse, pede preço ou fecha negócio, usa mover_etapa.',
  etiquetas: 'Usa etiquetar para marcar o que o cliente quer (ex.: pediu-orcamento).',
  contacto: 'Guarda nome, email e o que ele procura com guardar_contacto.',
  conversoes: 'Quando houver uma compra ou outra conversão, usa registar_conversao.',
  mensagens: 'Se ele pedir um link ou informação por escrito, usa enviar_mensagem.',
  equipa: 'Se pedir uma pessoa ou não souberes resolver, usa passar_equipa e segue o que o resultado disser (normalmente: pedir ao cliente que aguarde um momento na linha e ficar em silêncio). Se depois te disserem que ninguém pode atender, pede desculpa e propõe agendar uma chamada ou a equipa responder por mensagem.',
  chamadas: 'Se o cliente não puder falar agora ou pedir para ligar mais tarde, combina o dia e a hora e usa agendar_chamada.',
};

/** Instruções sobre as ferramentas, só das que este agente tem */
export function toolsPrompt(groups?: unknown): string {
  const list = Array.isArray(groups) ? groups.map(String) : defaultToolGroups();
  const hints = list.map((g) => HINTS[g]).filter(Boolean);
  if (!hints.length) return '';
  return '\n\nFerramentas: usa-as em silêncio, sem dizer o nome delas ao cliente. ' + hints.join(' ')
    + ' Depois de cada ferramenta, segue a conversa com o resultado.';
}

const toolConfig = (t: typeof TOOLS[number]) => ({
  type: 'client',
  name: t.name,
  description: t.description,
  parameters: t.parameters,
  expects_response: true,
  response_timeout_secs: 20,
});
const fingerprint = (cfg: any) => createHash('sha1').update(JSON.stringify(cfg)).digest('hex').slice(0, 16);

// ── Criar / atualizar na conta ElevenLabs da plataforma ──
let cachedIds: Record<string, string> | null = null;

async function eleven(method: string, path: string, body?: unknown) {
  const key = process.env.ELEVENLABS_API_KEY || '';
  if (!key) throw new Error('sem ELEVENLABS_API_KEY');
  const res = await fetch(`${ELEVEN}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'xi-api-key': key },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`ElevenLabs ${method} ${path}: ${res.status} ${JSON.stringify(data?.detail || data).slice(0, 300)}`);
  return data;
}

/** Ids das ferramentas no ElevenLabs para estes grupos (cria as que faltam, atualiza as que mudaram) */
export async function voiceToolIds(groups?: unknown): Promise<string[]> {
  const map = await toolIdMap();
  return enabledTools(groups).map((n) => map[n]).filter(Boolean);
}

async function toolIdMap(): Promise<Record<string, string>> {
  if (cachedIds) return cachedIds;
  if (!process.env.ELEVENLABS_API_KEY) return {};
  try {
    const saved = new Map<string, { tool_id: string; fp: string }>(
      (await query('SELECT name, tool_id, fingerprint AS fp FROM voice_tools')).rows.map((r: any) => [r.name, r]),
    );
    const ids: Record<string, string> = {};
    for (const t of TOOLS) {
      const cfg = toolConfig(t);
      const fp = fingerprint(cfg);
      const have = saved.get(t.name);
      let id = have?.tool_id;
      if (id && have!.fp !== fp) {
        await eleven('PATCH', `/convai/tools/${encodeURIComponent(id)}`, { tool_config: cfg }).catch(() => { id = undefined; });
      }
      if (!id) id = (await eleven('POST', '/convai/tools', { tool_config: cfg }))?.id;
      if (!id) continue;
      await query(
        `INSERT INTO voice_tools (name, tool_id, fingerprint, updated_at) VALUES ($1, $2, $3, NOW())
         ON CONFLICT (name) DO UPDATE SET tool_id = EXCLUDED.tool_id, fingerprint = EXCLUDED.fingerprint, updated_at = NOW()`,
        [t.name, id, fp],
      );
      ids[t.name] = id;
    }
    cachedIds = ids;
    return ids;
  } catch (err: any) {
    console.warn('[VoiceTools] Ferramentas indisponíveis:', err?.message);
    return {};
  }
}

// ── Contexto da chamada: lead + conversa do WhatsApp deste número ──
export interface CallContext {
  callId: string;
  userId: string;
  agentId: string | null;
  agentName: string;
  agentConfig: any;
  channelId: string;
  phone: string;
  leadId: string;
  leadName: string;
  conversationId: string;
}

/** Liga a chamada a um lead e a uma conversa (cria-os se faltarem). Guarda na linha da chamada. */
export async function callContext(rowOrKey: any): Promise<CallContext | null> {
  const row = typeof rowOrKey === 'string'
    ? (await query(
        `SELECT * FROM voice_agent_calls WHERE (call_provider_id = $1 OR metadata->>'bridge_key' = $1)
           AND metadata->>'source' = 'whatsapp_call' ORDER BY created_at DESC LIMIT 1`,
        [rowOrKey],
      )).rows[0]
    : rowOrKey;
  if (!row) return null;
  const meta = parse(row.metadata);
  const phone = digits(row.phone_number);
  if (!meta.channel_id || phone.length < 7) return null;
  // Depois de uma passagem entre colegas, as ações e a agenda são as do agente que está a falar agora
  const currentAgentId: string | null = meta.current_agent_id || row.voice_agent_id || null;
  const agent = currentAgentId
    ? (await query('SELECT name, call_config FROM voice_agents WHERE id = $1', [currentAgentId])).rows[0]
    : null;

  let leadId: string | null = row.lead_id;
  let leadName = meta.caller_name || `+${phone}`;
  if (!leadId) {
    const lead = await findOrCreateLead({ userId: row.user_id, phone, name: meta.caller_name || undefined, source: 'whatsapp' } as any);
    leadId = lead.id;
    leadName = lead.name || leadName;
  } else {
    leadName = (await query('SELECT name FROM leads WHERE id = $1', [leadId])).rows[0]?.name || leadName;
  }
  let conversationId: string | null = row.conversation_id;
  if (!conversationId) {
    const conv = await conversations.findOrCreate(row.user_id, meta.channel_id, `${phone}@s.whatsapp.net`, leadId!,
      meta.caller_name ? { contact_name: meta.caller_name } : undefined);
    conversationId = conv.id;
  }
  if (row.lead_id !== leadId || row.conversation_id !== conversationId) {
    await query('UPDATE voice_agent_calls SET lead_id = $2, conversation_id = $3 WHERE id = $1', [row.id, leadId, conversationId]);
    row.lead_id = leadId;
    row.conversation_id = conversationId;
  }
  return {
    callId: row.id,
    userId: row.user_id,
    agentId: currentAgentId,
    agentName: agent?.name || 'Agente de voz',
    agentConfig: parse(agent?.call_config),
    channelId: meta.channel_id,
    phone,
    leadId: leadId!,
    leadName,
    conversationId: conversationId!,
  };
}

/**
 * Memória do cliente para o agente de voz (enviada em silêncio no início da chamada, contextual_update):
 * etapa, etiquetas, notas, marcações e as últimas mensagens do WhatsApp. Assim o agente continua o que
 * se falou por escrito — o cliente não tem de repetir nada.
 */
export async function callMemory(ctx: CallContext): Promise<string> {
  try {
    const [lead, notes, msgs, appts] = await Promise.all([
      query('SELECT name, status, tags, deal_value FROM leads WHERE id = $1 AND user_id = $2', [ctx.leadId, ctx.userId]),
      query('SELECT content FROM lead_notes WHERE lead_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 4', [ctx.leadId, ctx.userId]).catch(() => ({ rows: [] as any[] })),
      query(
        `SELECT direction, content, metadata, created_at FROM messages
          WHERE conversation_id = $1 AND content IS NOT NULL AND content <> ''
          ORDER BY created_at DESC LIMIT 14`,
        [ctx.conversationId],
      ),
      query(
        `SELECT title, scheduled_at FROM scheduled_conversations
          WHERE conversation_id = $1 AND status = 'pending' AND scheduled_at > NOW() ORDER BY scheduled_at LIMIT 3`,
        [ctx.conversationId],
      ).catch(() => ({ rows: [] as any[] })),
    ]);
    const l = lead.rows[0];
    const tz = await userTimezone(ctx.userId);
    const lines: string[] = ['[MEMÓRIA DO CLIENTE — usa como contexto, não leias ao cliente]'];
    if (l) {
      lines.push(`Nome: ${l.name || 'desconhecido'} · etapa no funil: ${STAGES[l.status] || l.status || 'Novo'}`
        + (Array.isArray(l.tags) && l.tags.length ? ` · etiquetas: ${l.tags.slice(0, 8).join(', ')}` : '')
        + (Number(l.deal_value) > 0 ? ` · valor do negócio: ${l.deal_value}` : ''));
    }
    if (appts.rows.length) {
      lines.push(`Marcações: ${appts.rows.map((a: any) => `${a.title} (${new Date(a.scheduled_at).toLocaleString('pt-PT', { timeZone: tz })})`).join('; ')}`);
    }
    if (notes.rows.length) lines.push(`Notas da equipa: ${notes.rows.map((n: any) => String(n.content).slice(0, 200)).join(' | ')}`);
    const chat = msgs.rows.reverse()
      .filter((m: any) => !parse(m.metadata).is_system || parse(m.metadata).voice_call)
      .map((m: any) => {
        const meta = parse(m.metadata);
        const who = meta.voice_call ? 'Chamada anterior' : m.direction === 'in' ? 'Cliente' : 'Empresa';
        return `${who}: ${String(m.content).replace(/\s+/g, ' ').slice(0, meta.voice_call ? 600 : 300)}`;
      });
    if (chat.length) lines.push('Últimas mensagens (WhatsApp e chamadas):', ...chat);
    else lines.push('É o primeiro contacto com este cliente.');
    return lines.join('\n').slice(0, 5000);
  } catch (err: any) {
    console.warn('[VoiceTools] Memória do cliente:', err?.message);
    return '';
  }
}

/** Nota de sistema na conversa (como as do assistente) */
async function note(ctx: CallContext, text: string, extra: Record<string, any> = {}) {
  await query(
    `INSERT INTO messages (user_id, conversation_id, lead_id, direction, channel, content, status, metadata)
     VALUES ($1, $2, $3, 'out', 'whatsapp_cloud', $4, 'sent', $5)`,
    [ctx.userId, ctx.conversationId, ctx.leadId, text, JSON.stringify({ source: 'voice_agent', is_system: true, call_id: ctx.callId, ...extra })],
  ).catch(() => {});
}

// ── Execução ──
/** Passagem a um colega a meio da chamada: o que a ponte precisa para trocar de agente sem o cliente notar */
export interface VoiceHandoff {
  signedUrl: string;
  conversationOverride: any;
  contextText: string;
  agentId: string;
}

const MAX_HANDOFFS = 3;
const fold = (s: string) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

async function handoffToColleague(ctx: CallContext, p: any): Promise<{ result: string; is_error: boolean; handoff?: VoiceHandoff }> {
  const teamIds: string[] = Array.isArray(ctx.agentConfig.team) ? ctx.agentConfig.team : [];
  if (!teamIds.length) return { result: 'Não tens colegas na equipa. Continua tu a conversa.', is_error: true };
  const row = (await query('SELECT * FROM voice_agent_calls WHERE id = $1', [ctx.callId])).rows[0];
  const meta = parse(row?.metadata);
  const handoffs: any[] = Array.isArray(meta.handoffs) ? meta.handoffs : [];
  if (handoffs.length >= MAX_HANDOFFS) return { result: 'Já houve passagens suficientes nesta chamada. Continua tu a conversa.', is_error: true };

  const mates = (await query(
    `SELECT * FROM voice_agents WHERE user_id = $1 AND id = ANY($2::uuid[]) AND id <> $3`,
    [ctx.userId, teamIds, ctx.agentId],
  )).rows;
  const wanted = fold(p.colega);
  const mate = mates.find((m: any) => fold(m.name) === wanted)
    || mates.find((m: any) => wanted && (fold(m.name).includes(wanted) || wanted.includes(fold(m.name))));
  if (!mate) {
    return { result: `Colega não encontrado. Colegas: ${mates.map((m: any) => m.name).join(', ') || 'nenhum'}.`, is_error: true };
  }

  // A voz fica a do agente que atendeu: para o cliente é a mesma pessoa
  const original = row?.voice_agent_id
    ? (await query('SELECT voice_config FROM voice_agents WHERE id = $1', [row.voice_agent_id])).rows[0]
    : null;
  const voiceId = parse(original?.voice_config).voice_id || parse(mate.voice_config).voice_id;
  const input = await agentInputFromRow(mate);
  const signedUrl = await agentSessionUrl(ctx.userId, mate);
  const seamless = '\n\n[CONTINUAÇÃO DE CHAMADA] Estás a continuar uma chamada que já está a decorrer. Para o cliente és a mesma '
    + 'pessoa que estava a falar: não cumprimentes, não te apresentes, não digas que mudou alguém nem que passaram a chamada. '
    + 'Continua a conversa a partir do resumo e da memória que recebes.';
  const frase = String(p.frase || '').trim().slice(0, 300);
  const resumo = String(p.resumo || '').trim().slice(0, 1500);
  const memory = await callMemory(ctx);

  await query(
    `UPDATE voice_agent_calls SET metadata = metadata || $2::jsonb WHERE id = $1`,
    [ctx.callId, JSON.stringify({
      current_agent_id: mate.id,
      handoffs: [...handoffs, { from: ctx.agentId, to: mate.id, at: new Date().toISOString(), resumo }],
    })],
  );
  await note(ctx, `📞 ${ctx.agentName} passou a chamada a ${mate.name}: ${resumo || 'sem resumo'}`, { handoff_to: mate.id });

  return {
    result: 'Passado.',
    is_error: false,
    handoff: {
      agentId: mate.id,
      signedUrl,
      conversationOverride: {
        agent: {
          // Sem frase, espera que o cliente fale (a conversa continua natural)
          first_message: frase,
          prompt: { prompt: agentPrompt(input?.instructions || mate.instructions || '', input?.tools, input?.team) + seamless },
        },
        ...(voiceId ? { tts: { voice_id: voiceId } } : {}),
      },
      contextText: `[RESUMO DO COLEGA] ${resumo || 'O cliente estava a falar com um colega.'}\n\n${memory}`.slice(0, 6000),
    },
  };
}

/** Espera por uma pessoa da equipa (a ponte devolve a palavra ao agente se ninguém entrar a tempo) */
export const HUMAN_WAIT_SECONDS = Number(process.env.VOICE_HUMAN_WAIT_SECONDS) || 40;

export async function runVoiceTool(callKey: string, tool: string, params: any): Promise<{
  result: string; is_error: boolean; handoff?: VoiceHandoff; waitHuman?: { seconds: number; fallback: string };
}> {
  const ok = (result: string) => ({ result, is_error: false });
  const fail = (result: string) => ({ result, is_error: true });
  try {
    const ctx = await callContext(callKey);
    if (!ctx) return fail('Não foi possível identificar o cliente desta chamada.');
    const p = parse(params);
    if (tool === 'passar_colega') return await handoffToColleague(ctx, p);
    // O dono do agente pode ter desligado esta ação (call_config.tools)
    if (!enabledTools(ctx.agentConfig.tools).includes(tool)) return fail('Esta ação não está disponível para este agente.');
    const opts = agendaOptions(ctx.agentConfig.agenda || {}, {}, await userTimezone(ctx.userId));
    const apptCtx = {
      userId: ctx.userId, conversationId: ctx.conversationId, leadId: ctx.leadId, leadName: ctx.leadName,
      contactPhone: `+${ctx.phone}`, channelType: 'whatsapp_cloud', assistantName: ctx.agentName,
    };
    console.log(`[VoiceTools] ${tool} (chamada ${ctx.callId})`, JSON.stringify(p).slice(0, 300));

    switch (tool) {
      case 'ver_horarios': {
        const block = await agendaBlock(ctx.userId, ctx.conversationId, opts);
        return ok(block.replace(/---|\[AGENDA\]/g, '').trim());
      }
      case 'marcar':
      case 'remarcar': {
        const r = await applyDecision(apptCtx, {
          action: tool === 'marcar' ? 'create' : 'reschedule',
          local_datetime: String(p.data_hora || ''),
          title: p.assunto ? String(p.assunto) : undefined,
          description: p.notas ? String(p.notas) : 'Marcado pelo agente de voz numa chamada.',
          task_type: 'meeting',
        }, opts);
        if (r.done === 'created') return ok('Marcado. Confirma ao cliente o dia e a hora.');
        if (r.done === 'rescheduled') return ok('Remarcado. Confirma ao cliente a nova hora.');
        const why: Record<string, string> = {
          ocupado: 'Esse horário não está livre (ocupado, fora do horário ou no passado). Usa ver_horarios e propõe outro.',
          'já marcada': 'Este cliente já tem uma marcação a essa hora.',
          'sem data': 'Falta o dia e a hora no formato AAAA-MM-DDTHH:mm.',
          'mesma hora': 'A marcação já está a essa hora.',
        };
        return fail(why[r.reason || ''] || 'Não foi possível marcar.');
      }
      case 'desmarcar': {
        const r = await applyDecision(apptCtx, { action: 'cancel' }, opts);
        return r.done === 'cancelled' ? ok('Desmarcado.') : fail('Este cliente não tem marcações para desmarcar.');
      }
      case 'mover_etapa': {
        const stage = String(p.etapa || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace('contactado', 'contatado');
        if (!STAGES[stage] || stage === 'novo') return fail('Etapa inválida. Usa: contatado, qualificado, negociacao, convertido ou perdido.');
        const cur = (await query('SELECT status, name FROM leads WHERE id = $1 AND user_id = $2', [ctx.leadId, ctx.userId])).rows[0];
        const prev = cur?.status || 'novo';
        if (prev === stage) return ok(`O cliente já está em ${STAGES[stage]}.`);
        await query('UPDATE leads SET status = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3', [stage, ctx.leadId, ctx.userId]);
        await note(ctx, `📞 ${ctx.agentName} moveu o lead de "${STAGES[prev] || prev}" para "${STAGES[stage]}" durante a chamada.`,
          { previous_status: prev, new_status: stage });
        void notificationsService.notifyLeadStageChange(ctx.userId, { id: ctx.leadId, name: cur?.name || ctx.leadName }, prev, stage, 'ai').catch(() => {});
        void flowExecutionService.triggerFlowsForLead(ctx.userId, ctx.leadId, 'funnel_stage', stage).catch(() => {});
        if (stage === 'convertido') void flowExecutionService.triggerFlowsForLead(ctx.userId, ctx.leadId, 'purchase', 'convertido').catch(() => {});
        try {
          (getWebSocketService() as any)?.io?.to(`user:${ctx.userId}`).emit('lead_funnel_update', {
            leadId: ctx.leadId, leadName: ctx.leadName, previousStatus: prev, newStatus: stage,
            conversationId: ctx.conversationId, triggeredBy: 'voice_agent', assistantName: ctx.agentName, timestamp: new Date().toISOString(),
          });
        } catch { /* só o ecrã */ }
        return ok(`Lead movido para ${STAGES[stage]}.`);
      }
      case 'etiquetar': {
        const tag = String(p.etiqueta || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
          .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
        if (!tag) return fail('Etiqueta vazia.');
        const r = await query(
          `UPDATE leads SET tags = CASE WHEN tags IS NULL THEN ARRAY[$1] WHEN NOT ($1 = ANY(tags)) THEN array_append(tags, $1) ELSE tags END,
                  updated_at = NOW()
            WHERE id = $2 AND user_id = $3 AND NOT ($1 = ANY(COALESCE(tags, ARRAY[]::text[])))`,
          [tag, ctx.leadId, ctx.userId],
        );
        if (r.rowCount) {
          void flowExecutionService.triggerFlowsForLead(ctx.userId, ctx.leadId, 'tag', tag).catch(() => {});
          await note(ctx, `📞 ${ctx.agentName} pôs a etiqueta "${tag}".`, { tag });
        }
        return ok(`Etiqueta ${tag} guardada.`);
      }
      case 'guardar_contacto': {
        const name = String(p.nome || '').trim().slice(0, 120);
        const email = String(p.email || '').trim().toLowerCase().slice(0, 160);
        const text = String(p.nota || '').trim().slice(0, 2000);
        if (name) {
          // Só substitui nomes que não são nomes (o número ou "Anónimo")
          await query(
            `UPDATE leads SET name = $1, updated_at = NOW()
              WHERE id = $2 AND user_id = $3 AND (name IS NULL OR name = '' OR name ~ '^[+0-9 ]+$' OR name IN ('Anónimo', 'Desconhecido'))`,
            [name, ctx.leadId, ctx.userId],
          );
        }
        if (email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
          await query(`UPDATE leads SET email = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3 AND (email IS NULL OR email = '')`,
            [email, ctx.leadId, ctx.userId]);
        }
        if (text) {
          await query('INSERT INTO lead_notes (user_id, lead_id, content) VALUES ($1, $2, $3)',
            [ctx.userId, ctx.leadId, `📞 ${ctx.agentName}: ${text}`]);
        }
        return ok('Guardado.');
      }
      case 'registar_conversao': {
        const event = META_EVENTS.find((e) => e.toLowerCase() === String(p.evento || '').toLowerCase());
        if (!event) return fail('Evento desconhecido.');
        const r = await queueEvent(ctx.userId, ctx.leadId, event, 'assistant', {
          value: p.valor != null ? Number(p.valor) : null, currency: p.moeda ? String(p.moeda) : null,
        });
        return r.queued ? ok('Registado.') : fail(r.reason || 'Não registado.');
      }
      case 'enviar_mensagem': {
        const text = String(p.texto || '').trim().slice(0, 4000);
        if (!text) return fail('Mensagem vazia.');
        const win = await conversationWindow(ctx.conversationId);
        if (win.applies && !win.open) {
          return fail('Não é possível escrever a este cliente agora (não escreveu nas últimas 24 horas). Diz-lhe que pode pedir por mensagem no WhatsApp.');
        }
        const ch = (await query('SELECT credentials FROM channels WHERE id = $1', [ctx.channelId])).rows[0];
        const cred = parse(ch?.credentials);
        if (!cred.phone_number_id || !cred.access_token) return fail('Não foi possível enviar.');
        const res = await fetch(`https://graph.facebook.com/v23.0/${encodeURIComponent(cred.phone_number_id)}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.access_token}` },
          body: JSON.stringify({ messaging_product: 'whatsapp', to: ctx.phone, type: 'text', text: { body: text, preview_url: true } }),
          signal: AbortSignal.timeout(15_000),
        });
        const data: any = await res.json().catch(() => ({}));
        const wamid = data?.messages?.[0]?.id;
        if (!res.ok || !wamid) return fail('Não foi possível enviar a mensagem.');
        await query(
          `INSERT INTO messages (user_id, conversation_id, lead_id, direction, channel, content, status, external_id, metadata)
           VALUES ($1, $2, $3, 'out', 'whatsapp_cloud', $4, 'pending', $5, $6)`,
          [ctx.userId, ctx.conversationId, ctx.leadId, text, wamid, JSON.stringify({ source: 'voice_agent', call_id: ctx.callId })],
        ).catch(() => {});
        return ok('Mensagem enviada pelo WhatsApp.');
      }
      case 'agendar_chamada': {
        if (!ctx.agentId) return fail('Não foi possível agendar.');
        const r = await requestCallback({
          userId: ctx.userId, agentId: ctx.agentId, channelId: ctx.channelId, leadId: ctx.leadId,
          conversationId: ctx.conversationId, phone: ctx.phone, agentConfig: ctx.agentConfig,
        }, String(p.data_hora || ''), String(p.motivo || ''));
        if (r.ok) await note(ctx, `📞 ${ctx.agentName} agendou uma chamada: ${r.text.split('. Confirma')[0]}`, { callback: true });
        return r.ok ? ok(r.text) : fail(r.text);
      }
      case 'passar_equipa': {
        const why = String(p.motivo || '').trim().slice(0, 500) || 'Pediu para falar com alguém';
        await note(ctx, `📞 ${ctx.agentName} pediu a ajuda da equipa: ${why}`, { handoff: true });
        // Passar a chamada a uma pessoa (atende no LeadsFlow, na mesma chamada): ligado por omissão
        const live = ctx.agentConfig.human_transfer !== false;
        if (live) {
          await query(
            `UPDATE voice_agent_calls SET metadata = metadata || $2::jsonb WHERE id = $1`,
            [ctx.callId, JSON.stringify({ human_requested_at: new Date().toISOString(), human_reason: why })],
          );
        }
        await notificationsService.createNotification(
          ctx.userId, 'voice_handoff',
          live ? `${ctx.leadName} quer falar com alguém agora` : `${ctx.leadName} precisa da equipa`,
          live ? `Em chamada com ${ctx.agentName}: ${why}. Atenda em Agentes de voz.` : why, 'phone',
          { leadId: ctx.leadId, conversationId: ctx.conversationId, callId: ctx.callId },
          { actionUrl: live ? '/dashboard/voice-agents' : '/dashboard/inbox', priority: 'high' },
        ).catch(() => {});
        if (live) {
          getWebSocketService()?.emitToUser(ctx.userId, 'voice:human_request', {
            callId: ctx.callId, name: ctx.leadName, phone: ctx.phone, reason: why, agentName: ctx.agentName,
          });
        }
        if (!live) return ok('A equipa foi avisada e vai contactar o cliente. Diz-lhe isso.');
        return {
          ...ok('A equipa foi chamada para esta chamada. Diz ao cliente, numa frase curta, que vais passar a um colega e que aguarde um momento na linha. Depois fica em silêncio até alguém entrar.'),
          waitHuman: {
            seconds: HUMAN_WAIT_SECONDS,
            fallback: '[Sistema] Ninguém da equipa pode atender agora. Pede desculpa pela espera e propõe agendar uma chamada (agendar_chamada) ou a equipa responder por mensagem.',
          },
        };
      }
      default:
        return fail('Ferramenta desconhecida.');
    }
  } catch (err: any) {
    console.warn(`[VoiceTools] ${tool} falhou:`, err?.message);
    return fail('Não foi possível concluir agora.');
  }
}

/** Fim da chamada: fica na conversa (com a transcrição), para a equipa ver o que se passou */
export async function noteCallInConversation(rowId: string) {
  try {
    const row = (await query('SELECT * FROM voice_agent_calls WHERE id = $1', [rowId])).rows[0];
    if (!row || !['completed', 'answered'].includes(row.status)) return;
    const ctx = await callContext(row);
    if (!ctx) return;
    const secs = Number(row.duration_seconds) || 0;
    const dur = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    const head = `📞 Chamada ${row.direction === 'outbound' ? 'feita' : 'recebida'} com ${ctx.agentName} (${dur})`;
    const transcript = String(row.transcript || '').slice(0, 3500);
    await note(ctx, transcript ? `${head}\n\n${transcript}` : head, { voice_call: true });
    await afterCallMessage(row.id); // mensagem no WhatsApp com o que ficou combinado
  } catch (err: any) {
    console.warn('[VoiceTools] Nota da chamada:', err?.message);
  }
}

export const _test = { TOOLS };
