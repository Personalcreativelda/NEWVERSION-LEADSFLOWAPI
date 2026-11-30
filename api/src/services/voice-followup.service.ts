// Follow-up dos agentes de voz.
//
// 1. Mensagem depois da chamada: acabada a chamada (com transcrição), a IA escreve UMA mensagem curta no
//    WhatsApp com o que ficou combinado e o próximo passo. Só com a janela de 24 h aberta; nada genérico
//    ([[SEM_MENSAGEM]] quando não há nada útil). Desliga-se por agente (call_config.after_call_message = false).
// 2. Chamadas agendadas (tabela voice_callbacks): o agente marca "ligue-me amanhã às 10h" (ferramenta
//    agendar_chamada) e, nas chamadas feitas que não foram atendidas, volta a tentar até 2 vezes
//    (call_config.retry_no_answer = false desliga). Um trabalhador liga na hora, dentro do horário da agenda
//    do agente, com os minutos do plano e a autorização da Meta. Sem autorização pede-a por mensagem
//    (se a janela estiver aberta) e espera pela resposta do cliente.
// Nunca liga nem escreve a quem tem "nao-contactar"/"sem-interesse" ou está convertido/perdido.
import { query } from '../database/connection';
import { AIService, getAvailableProviders, type AIMessage } from './ai.service';
import { targetForConversation, isWindowOpen, sendText, saveOutgoing } from './flow-send.service';
import { GUARDRAIL_RULES, checkReply } from './guardrails.service';
import { agendaOptions } from './appointments.service';
import { userTimezone } from '../utils/user-timezone';
import { localMinutes, localToUtc, formatLocal } from '../utils/timezone';
// Referência circular (whatsapp-calls também importa este ficheiro): só usado dentro das funções
import { whatsappCallsService } from './whatsapp-calls.service';
import { fillName } from './voice-call-lists.service';

const ai = new AIService();
const SKIP = '[[SEM_MENSAGEM]]';
export const RETRY_HOURS = Number(process.env.VOICE_RETRY_HOURS) || 3;
export const MAX_RETRIES = 2;
const STOP_TAGS = ['nao-contactar', 'sem-interesse'];
const parse = (v: any) => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return {}; } })() : v || {});

/** O lead pode ser contactado? (etiquetas e etapa) */
async function canContact(userId: string, leadId: string | null): Promise<string | null> {
  if (!leadId) return null;
  const lead = (await query('SELECT status, tags FROM leads WHERE id = $1 AND user_id = $2', [leadId, userId])).rows[0];
  if (!lead) return null;
  if (['convertido', 'perdido'].includes(String(lead.status))) return `o cliente está ${lead.status}`;
  const tags: string[] = Array.isArray(lead.tags) ? lead.tags : [];
  const stop = tags.find((t) => STOP_TAGS.includes(t));
  return stop ? `o cliente tem a etiqueta "${stop}"` : null;
}

// ── 1. Mensagem depois da chamada ────────────────────────────────────────────
export async function afterCallMessage(callRowId: string): Promise<void> {
  try {
    const row = (await query(
      `SELECT c.*, a.name AS agent_name, a.instructions, a.call_config, a.language
         FROM voice_agent_calls c LEFT JOIN voice_agents a ON a.id = c.voice_agent_id
        WHERE c.id = $1`,
      [callRowId],
    )).rows[0];
    if (!row || row.status !== 'completed' || !row.conversation_id) return;
    const meta = parse(row.metadata);
    const cfg = parse(row.call_config);
    if (meta.followup_message_at || cfg.after_call_message === false) return;
    if ((Number(row.duration_seconds) || 0) < 15 || String(row.transcript || '').length < 60) return;
    if (await canContact(row.user_id, row.lead_id)) return;

    const target = await targetForConversation(row.conversation_id, { id: row.lead_id, user_id: row.user_id } as any);
    if (!target || !isWindowOpen(target)) return; // fora da janela de 24 h não se escreve texto livre

    const providers = getAvailableProviders();
    if (!providers.length) return;
    const system: AIMessage = {
      role: 'system',
      content: `${String(row.instructions || '').trim()}

---
[MENSAGEM DEPOIS DA CHAMADA]
Acabaste de falar com este cliente numa chamada (transcrição abaixo). Escreve UMA mensagem curta para o WhatsApp
(2 ou 3 frases) que:
- agradeça a chamada pelo nome, se o souberes
- confirme o que ficou combinado (marcação, preço, envio, próximo passo) só com factos da transcrição
- termine com o próximo passo ou uma pergunta simples
Escreve no idioma da chamada, sem marcadores nem aspas, sem inventar preços, datas ou condições.
Se não houver nada útil a dizer (o cliente desligou logo, recusou, pediu para não contactar), responde apenas ${SKIP}.
---${GUARDRAIL_RULES}`,
    };
    const res = await ai.generateResponseWithFallback(
      [system, { role: 'user', content: `Transcrição da chamada:\n${String(row.transcript).slice(0, 6000)}` }],
      providers,
    );
    const text = String(res.content || '').trim().replace(/^["“]|["”]$/g, '');
    if (!text || text.includes(SKIP) || text.length > 800) return;
    if (!checkReply(text, String(row.instructions || '') + GUARDRAIL_RULES).safe) return;

    const result = await sendText(target, text);
    await saveOutgoing({ id: row.lead_id, user_id: row.user_id } as any, target, {
      content: result.content, externalId: result.externalId, source: 'voice_followup',
    });
    await query(`UPDATE voice_agent_calls SET metadata = metadata || $2::jsonb WHERE id = $1`,
      [row.id, JSON.stringify({ followup_message_at: new Date().toISOString() })]);
    console.log(`[VoiceFollowup] Mensagem depois da chamada ${row.id} enviada`);
  } catch (err: any) {
    console.warn('[VoiceFollowup] Mensagem depois da chamada:', err?.message);
  }
}

// ── 2. Chamadas agendadas ────────────────────────────────────────────────────
export interface CallbackInput {
  userId: string;
  agentId: string;
  channelId: string;
  leadId: string | null;
  conversationId: string | null;
  phone: string;
  at: Date;
  reason: string;
  source: 'requested' | 'retry' | 'list';
  attempt?: number;
}

export async function scheduleCallback(c: CallbackInput): Promise<string | null> {
  // Uma chamada agendada por cliente de cada vez: a nova substitui a que estava à espera
  await query(
    `UPDATE voice_callbacks SET status = 'cancelled', last_error = 'substituída', updated_at = NOW()
      WHERE user_id = $1 AND phone = $2 AND status IN ('pending', 'waiting_permission')`,
    [c.userId, c.phone],
  );
  const r = await query(
    `INSERT INTO voice_callbacks (user_id, voice_agent_id, channel_id, lead_id, conversation_id, phone, scheduled_at, reason, source, attempt)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [c.userId, c.agentId, c.channelId, c.leadId, c.conversationId, c.phone, c.at, c.reason.slice(0, 500), c.source, c.attempt || 0],
  );
  return r.rows[0]?.id || null;
}

/** Dentro dos dias e do horário da agenda do agente (fuso da conta)? */
export function withinAgenda(at: Date, agenda: ReturnType<typeof agendaOptions>): boolean {
  const tz = agenda.tz;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(at));
  const m = localMinutes(at, tz);
  return agenda.workDays.includes(weekday) && m >= agenda.startMin && m < agenda.endMin - 5;
}

/** Próximo momento dentro da agenda (em passos de 15 min, até 8 dias) */
export function nextWithinAgenda(from: Date, agenda: ReturnType<typeof agendaOptions>): Date | null {
  for (let t = from.getTime(), i = 0; i < 8 * 96; i++, t += 15 * 60_000) {
    const d = new Date(t);
    if (withinAgenda(d, agenda)) return d;
  }
  return null;
}

/** Chamada feita que não foi atendida: volta a tentar (até MAX_RETRIES) */
export async function retryIfUnanswered(callRowId: string): Promise<void> {
  try {
    const row = (await query(
      `SELECT c.*, a.call_config FROM voice_agent_calls c LEFT JOIN voice_agents a ON a.id = c.voice_agent_id WHERE c.id = $1`,
      [callRowId],
    )).rows[0];
    if (!row || row.direction !== 'outbound' || row.status !== 'no-answer' || !row.voice_agent_id) return;
    const meta = parse(row.metadata);
    const cfg = parse(row.call_config);
    if (cfg.retry_no_answer === false || meta.retry_scheduled) return;
    const attempt = Number(meta.callback_attempt) || 0;
    if (attempt >= MAX_RETRIES) return;
    if (await canContact(row.user_id, row.lead_id)) return;
    const agenda = agendaOptions(cfg.agenda || {}, {}, await userTimezone(row.user_id));
    const at = nextWithinAgenda(new Date(Date.now() + RETRY_HOURS * 3600_000), agenda);
    if (!at) return;
    await scheduleCallback({
      userId: row.user_id, agentId: row.voice_agent_id, channelId: meta.channel_id, leadId: row.lead_id,
      conversationId: row.conversation_id, phone: row.phone_number, at,
      reason: meta.purpose || 'Tentei ligar e não atendeu', source: 'retry', attempt: attempt + 1,
    });
    await query(`UPDATE voice_agent_calls SET metadata = metadata || '{"retry_scheduled": true}'::jsonb WHERE id = $1`, [row.id]);
  } catch (err: any) {
    console.warn('[VoiceFollowup] Nova tentativa:', err?.message);
  }
}

/** O agente pediu para ligar a uma hora (ferramenta agendar_chamada). Devolve o texto para o agente. */
export async function requestCallback(ctx: {
  userId: string; agentId: string; channelId: string; leadId: string; conversationId: string; phone: string;
  agentConfig: any;
}, localDateTime: string, reason: string): Promise<{ ok: boolean; text: string }> {
  const tz = await userTimezone(ctx.userId);
  const at = localToUtc(String(localDateTime || ''), tz);
  if (!at) return { ok: false, text: 'Falta o dia e a hora no formato AAAA-MM-DDTHH:mm.' };
  if (at.getTime() < Date.now() + 5 * 60_000) return { ok: false, text: 'Essa hora já passou ou é demasiado cedo. Propõe outra.' };
  if (at.getTime() > Date.now() + 30 * 86400_000) return { ok: false, text: 'Só se pode agendar até 30 dias. Propõe uma data mais próxima.' };
  const agenda = agendaOptions(ctx.agentConfig.agenda || {}, {}, tz);
  if (!withinAgenda(at, agenda)) return { ok: false, text: 'Essa hora está fora do horário de funcionamento. Usa ver_horarios e propõe outra.' };
  await scheduleCallback({
    userId: ctx.userId, agentId: ctx.agentId, channelId: ctx.channelId, leadId: ctx.leadId,
    conversationId: ctx.conversationId, phone: ctx.phone, at, reason: reason || 'O cliente pediu para ligar', source: 'requested',
  });
  return { ok: true, text: `Chamada agendada para ${formatLocal(at, tz)}. Confirma ao cliente que vais ligar a essa hora.` };
}

/** O cliente autorizou chamadas: as que esperavam por isso ficam para já */
export async function releaseWaitingCallbacks(userId: string, phone: string) {
  await query(
    `UPDATE voice_callbacks SET status = 'pending', scheduled_at = GREATEST(scheduled_at, NOW()), updated_at = NOW()
      WHERE user_id = $1 AND phone = $2 AND status = 'waiting_permission'`,
    [userId, phone],
  );
}

/** Primeira frase de uma chamada agendada (a IA escreve; sem IA, uma frase simples) */
async function callbackGreeting(agent: any, leadName: string | null, reason: string, source: string): Promise<string> {
  const first = String(leadName || '').split(/\s+/)[0];
  const fallback = source === 'list'
    ? `Olá${first && !/^\+?\d/.test(first) ? ` ${first}` : ''}, sou assistente virtual e estou a ligar porque nos deu autorização. Tem um minuto?`
    : `Olá${first && !/^\+?\d/.test(first) ? ` ${first}` : ''}, ${source === 'retry' ? 'tentei ligar-lhe há pouco' : 'estou a ligar como combinámos'}. Tem um minuto?`;
  try {
    const providers = getAvailableProviders();
    if (!providers.length) return fallback;
    const res = await ai.generateResponseWithFallback([{
      role: 'system',
      content: `${String(agent.instructions || '').slice(0, 3000)}

---
Vais ligar a um cliente${first ? ` (${first})` : ''}. Motivo: ${reason}. ${source === 'retry' ? 'Já tentaste ligar e ele não atendeu.' : source === 'list' ? 'É o primeiro contacto por chamada; o cliente autorizou chamadas desta empresa.' : 'Foi o cliente que pediu esta chamada.'}
Escreve só a PRIMEIRA FRASE da chamada (até 25 palavras): cumprimenta, diz quem és (assistente virtual) e porque ligas.
No idioma das instruções, sem aspas.`,
    }], providers);
    const text = String(res.content || '').trim().replace(/^["“]|["”]$/g, '');
    return text && text.length <= 300 ? text : fallback;
  } catch {
    return fallback;
  }
}

// ── Trabalhador: liga na hora ────────────────────────────────────────────────
let running = false;
export async function runDueCallbacks(): Promise<void> {
  if (running) return;
  running = true;
  try {
    // Pedido de autorização sem resposta (a Meta deixa-o expirar ao fim de 7 dias)
    await query(
      `UPDATE voice_callbacks SET status = 'failed', last_error = 'o cliente não respondeu ao pedido de autorização', updated_at = NOW()
        WHERE status = 'waiting_permission' AND updated_at < NOW() - INTERVAL '7 days'`,
    );
    // Listas: uma chamada de cada vez por conta (as outras esperam a vez, sem bloquear as restantes)
    const due = (await query(
      `SELECT cb.*, a.name AS agent_name, a.instructions, a.call_config, l.name AS lead_name
         FROM voice_callbacks cb
         LEFT JOIN voice_agents a ON a.id = cb.voice_agent_id
         LEFT JOIN leads l ON l.id = cb.lead_id
        WHERE cb.status = 'pending' AND cb.scheduled_at <= NOW()
          AND NOT (cb.source = 'list' AND EXISTS (
            SELECT 1 FROM voice_agent_calls c
             WHERE c.user_id = cb.user_id AND c.status IN ('initiated', 'ringing', 'answered')
               AND c.metadata ? 'list_id' AND c.created_at > NOW() - INTERVAL '45 minutes'))
        ORDER BY cb.scheduled_at LIMIT 10`,
    )).rows;
    const listCalling = new Set<string>();
    for (const cb of due) {
      const meta = parse(cb.metadata);
      const isList = cb.source === 'list';
      if (isList && listCalling.has(cb.user_id)) continue;
      const done = (status: string, error?: string, extra: Record<string, unknown> = {}) => query(
        `UPDATE voice_callbacks SET status = $2, last_error = $3, updated_at = NOW(), call_row_id = COALESCE($4, call_row_id) WHERE id = $1`,
        [cb.id, status, error || null, (extra.call_row_id as string) || null],
      );
      try {
        if (!cb.agent_name) { await done('cancelled', 'o agente foi apagado'); continue; }
        const stop = await canContact(cb.user_id, cb.lead_id);
        if (stop) { await done('cancelled', stop); continue; }
        const cfg = parse(cb.call_config);
        const agenda = agendaOptions(cfg.agenda || {}, {}, await userTimezone(cb.user_id));
        if (!withinAgenda(new Date(), agenda)) {
          const next = nextWithinAgenda(new Date(), agenda);
          if (!next) { await done('failed', 'sem horário disponível na agenda'); continue; }
          await query(`UPDATE voice_callbacks SET scheduled_at = $2, updated_at = NOW() WHERE id = $1`, [cb.id, next]);
          continue;
        }
        await query(`UPDATE voice_callbacks SET status = 'calling', updated_at = NOW() WHERE id = $1`, [cb.id]);
        const greeting = isList && meta.greeting
          ? fillName(meta.greeting, cb.lead_name)
          : await callbackGreeting(cb, cb.lead_name, cb.reason, cb.source);
        const out = await whatsappCallsService.startOutbound(cb.user_id, {
          channel_id: cb.channel_id, voice_agent_id: cb.voice_agent_id, to: cb.phone, greeting, purpose: cb.reason,
          extraMeta: { callback_id: cb.id, callback_attempt: cb.attempt, ...(isList ? { list_id: meta.list_id } : {}) },
        });
        if (isList) listCalling.add(cb.user_id);
        await done('done', undefined, { call_row_id: out.id });
      } catch (err: any) {
        const code = err?.code;
        if (code === 'NEEDS_PERMISSION') {
          // Pede autorização (mensagem com a janela aberta; modelo aprovado fora dela) e espera pela resposta
          let asked = false;
          let why = 'o cliente não autorizou chamadas';
          if (err.can_request) {
            const text = isList
              ? fillName(meta.permission_text || 'Olá {nome}! Podemos ligar-lhe pelo WhatsApp?', cb.lead_name)
              : 'Podemos ligar-lhe pelo WhatsApp como combinámos?';
            const tpl = isList && meta.permission_template
              ? { ...meta.permission_template, params: (meta.permission_template.params || []).map((p: string) => fillName(p, cb.lead_name)) }
              : null;
            asked = await whatsappCallsService.requestPermission(cb.user_id, cb.channel_id, cb.phone, text, tpl)
              .then(() => true)
              .catch((e: any) => { why = String(e?.message || why).slice(0, 300); return false; });
          } else {
            why = 'o cliente recusou ou já se pediu autorização esta semana';
          }
          await done(asked ? 'waiting_permission' : 'failed', asked ? 'à espera da autorização do cliente' : why);
        } else if (code === 'NO_MINUTES' || code === 'PLAN') {
          await done('failed', err.message);
        } else if ((Number(cb.attempt) || 0) < 3) {
          await query(
            `UPDATE voice_callbacks SET status = 'pending', attempt = attempt + 1, scheduled_at = NOW() + INTERVAL '30 minutes',
                    last_error = $2, updated_at = NOW() WHERE id = $1`,
            [cb.id, String(err?.message || 'erro').slice(0, 300)],
          );
        } else {
          await done('failed', String(err?.message || 'erro').slice(0, 300));
        }
      }
    }
  } catch (err: any) {
    console.warn('[VoiceFollowup] Chamadas agendadas:', err?.message);
  } finally {
    running = false;
  }
}

export const voiceCallbackWorker = {
  timer: null as NodeJS.Timeout | null,
  start() {
    if (this.timer || process.env.DISABLE_VOICE_CALLBACKS === 'true') return;
    this.timer = setInterval(() => { void runDueCallbacks(); }, 60_000);
    this.timer.unref?.();
  },
};

/** Para o painel: chamadas agendadas ainda por fazer */
export async function listCallbacks(userId: string) {
  return (await query(
    `SELECT cb.id, cb.phone, cb.scheduled_at, cb.reason, cb.source, cb.status, cb.last_error, cb.attempt,
            a.name AS agent_name, l.name AS lead_name
       FROM voice_callbacks cb
       LEFT JOIN voice_agents a ON a.id = cb.voice_agent_id
       LEFT JOIN leads l ON l.id = cb.lead_id
      WHERE cb.user_id = $1 AND cb.status IN ('pending', 'waiting_permission', 'calling') AND cb.source <> 'list'
      ORDER BY cb.scheduled_at LIMIT 30`,
    [userId],
  )).rows;
}

export async function cancelCallback(userId: string, id: string) {
  await query(
    `UPDATE voice_callbacks SET status = 'cancelled', last_error = 'cancelada no painel', updated_at = NOW()
      WHERE id = $1 AND user_id = $2 AND status IN ('pending', 'waiting_permission')`,
    [id, userId],
  );
}
