// Listas de chamadas dos agentes de voz: vários números (colados, CSV ou leads por etiqueta/etapa).
//
// Cada número vira uma chamada agendada (voice_callbacks, source = 'list', metadata.list_id). O trabalhador
// das chamadas agendadas (voice-followup.service) liga uma de cada vez por conta, dentro da agenda do
// agente, com os minutos do plano. Sem autorização do cliente pede-a primeiro: mensagem interativa com a
// janela de 24 h aberta, ou um modelo aprovado com "pedido de autorização de chamada" fora dela; liga
// quando o cliente aceitar. Nunca a "nao-contactar"/"sem-interesse" nem convertido/perdido.
import { randomUUID } from 'crypto';
import { query } from '../database/connection';
import { callAllowance } from './voice-usage.service';
import { WhatsAppCallError } from './whatsapp-calls.service';

export const MAX_LIST_NUMBERS = 1000;
const STOP_TAGS = ['nao-contactar', 'sem-interesse'];
const STOP_STATUS = ['convertido', 'perdido'];
const parse = (v: any) => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return {}; } })() : v || {});
const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '');

export interface PermissionTemplate {
  name: string;
  language: string;
  /** Valores das variáveis {{1}}, {{2}}…; "{nome}" = primeiro nome do cliente */
  params: string[];
}

export interface CallListInput {
  channel_id: string;
  voice_agent_id: string;
  name?: string;
  numbers?: string[];
  tags?: string[];
  statuses?: string[];
  purpose: string;
  /** Primeira frase; "{nome}" = primeiro nome. Vazia: a IA escreve-a a partir do objetivo */
  greeting?: string;
  /** Texto do pedido de autorização (com a janela de 24 h aberta) */
  permission_text?: string;
  /** Modelo aprovado com pedido de autorização (fora da janela de 24 h) */
  permission_template?: PermissionTemplate | null;
  start_at?: string;
}

function readTemplate(t: any): PermissionTemplate | null {
  const name = String(t?.name || '').trim();
  const language = String(t?.language || '').trim();
  if (!/^[a-z0-9_]{1,512}$/.test(name) || !/^[a-zA-Z_]{2,10}$/.test(language)) return null;
  const params = (Array.isArray(t?.params) ? t.params : []).slice(0, 10).map((p: unknown) => String(p ?? '').trim().slice(0, 200));
  return { name, language, params };
}

/** "{nome}" → primeiro nome do cliente (ou "cliente" se não houver) */
export function fillName(text: string, leadName?: string | null): string {
  const first = String(leadName || '').trim().split(/\s+/)[0];
  const name = first && !/^\+?\d/.test(first) ? first : '';
  return String(text || '').replace(/\{nome\}/gi, name || 'cliente').replace(/\s+,/g, ',').trim();
}

export async function createCallList(userId: string, input: CallListInput) {
  const purpose = String(input.purpose || '').trim().slice(0, 1500);
  if (purpose.length < 5) throw new WhatsAppCallError('Escreva o objetivo das chamadas');
  const agent = (await query('SELECT id, call_config FROM voice_agents WHERE id = $1 AND user_id = $2', [input.voice_agent_id, userId])).rows[0];
  if (!agent || !parse(agent.call_config).elevenlabs_agent_id) throw new WhatsAppCallError('Escolha um agente', 404);
  const channel = (await query(
    `SELECT id, settings FROM channels WHERE id = $1 AND user_id = $2 AND type = 'whatsapp_cloud' AND status = 'active'`,
    [input.channel_id, userId],
  )).rows[0];
  if (!channel) throw new WhatsAppCallError('Número WhatsApp Business não encontrado', 404);
  if (!parse(channel.settings).whatsapp_calls?.enabled) throw new WhatsAppCallError('Ative as chamadas neste número primeiro (secção Números)');
  const allowance = await callAllowance(userId);
  if (!allowance.ok) throw Object.assign(new WhatsAppCallError(allowance.reason, 403), { code: allowance.code });

  // Números escritos/CSV (com indicativo) + leads por etiqueta ou etapa
  const wanted = new Map<string, { leadId: string | null; name: string | null }>();
  let invalid = 0;
  for (const raw of (Array.isArray(input.numbers) ? input.numbers : []).slice(0, MAX_LIST_NUMBERS * 2)) {
    const d = digits(raw);
    if (d.length < 10 || d.length > 15) { invalid += 1; continue; }
    if (!wanted.has(d)) wanted.set(d, { leadId: null, name: null });
  }
  const tags = (Array.isArray(input.tags) ? input.tags : []).map(String).filter(Boolean).slice(0, 20);
  const statuses = (Array.isArray(input.statuses) ? input.statuses : []).map(String).filter(Boolean).slice(0, 20);
  if (tags.length || statuses.length) {
    const leads = (await query(
      `SELECT id, name, COALESCE(NULLIF(whatsapp, ''), phone) AS phone FROM leads
        WHERE user_id = $1 AND (tags && $2::text[] OR status = ANY($3::text[]))
        ORDER BY created_at DESC LIMIT $4`,
      [userId, tags, statuses, MAX_LIST_NUMBERS * 2],
    )).rows;
    for (const l of leads) {
      const d = digits(l.phone);
      if (d.length < 10 || d.length > 15) { invalid += 1; continue; }
      wanted.set(d, { leadId: l.id, name: l.name });
    }
  }
  if (!wanted.size) throw new WhatsAppCallError(invalid ? 'Nenhum número válido (use o indicativo do país, ex.: 258…)' : 'Adicione números ou escolha leads');
  if (wanted.size > MAX_LIST_NUMBERS) throw new WhatsAppCallError(`No máximo ${MAX_LIST_NUMBERS} números por lista`);

  // Leads dos números escritos (pelos últimos 9 dígitos) e quem não pode ser contactado
  const phones = [...wanted.keys()];
  const known = (await query(
    `SELECT id, name, tags, status,
            RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 9) AS p9,
            RIGHT(regexp_replace(COALESCE(whatsapp, ''), '\\D', '', 'g'), 9) AS w9
       FROM leads WHERE user_id = $1
        AND (RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 9) = ANY($2::text[])
          OR RIGHT(regexp_replace(COALESCE(whatsapp, ''), '\\D', '', 'g'), 9) = ANY($2::text[]))`,
    [userId, phones.map((p) => p.slice(-9))],
  )).rows;
  const byTail = new Map<string, any>();
  for (const l of known) { if (l.p9) byTail.set(l.p9, l); if (l.w9) byTail.set(l.w9, l); }
  const busy = new Set((await query(
    `SELECT phone FROM voice_callbacks WHERE user_id = $1 AND status IN ('pending', 'waiting_permission', 'calling') AND phone = ANY($2::text[])`,
    [userId, phones],
  )).rows.map((r: any) => r.phone));

  const listId = randomUUID();
  const startAt = input.start_at && !Number.isNaN(Date.parse(input.start_at)) && Date.parse(input.start_at) > Date.now()
    ? new Date(input.start_at) : new Date();
  const meta = {
    list_id: listId,
    list_name: String(input.name || '').trim().slice(0, 120) || null,
    greeting: String(input.greeting || '').trim().slice(0, 500) || null,
    permission_text: String(input.permission_text || '').trim().slice(0, 1024) || null,
    permission_template: readTemplate(input.permission_template),
  };
  const rows: any[][] = [];
  let skipped = 0;
  for (const [phone, info] of wanted) {
    const lead = info.leadId ? { id: info.leadId, ...(byTail.get(phone.slice(-9)) || {}) } : byTail.get(phone.slice(-9));
    const leadTags: string[] = Array.isArray(lead?.tags) ? lead.tags : [];
    if (busy.has(phone) || leadTags.some((t) => STOP_TAGS.includes(t)) || STOP_STATUS.includes(String(lead?.status || ''))) {
      skipped += 1;
      continue;
    }
    rows.push([phone, lead?.id || info.leadId || null]);
  }
  // Em blocos (um INSERT por 200 números)
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const values: any[] = [userId, agent.id, channel.id, startAt, purpose, JSON.stringify(meta)];
    const tuples = chunk.map(([phone, leadId], j) => {
      values.push(phone, leadId);
      const p = 7 + j * 2;
      return `($1, $2, $3, $${p + 1}, $${p}, $4, $5, 'list', $6::jsonb)`;
    });
    await query(
      `INSERT INTO voice_callbacks (user_id, voice_agent_id, channel_id, lead_id, phone, scheduled_at, reason, source, metadata)
       VALUES ${tuples.join(', ')}`,
      values,
    );
  }
  return { list_id: listId, added: rows.length, skipped, invalid };
}

/** Listas com o progresso (por ligar, à espera de autorização, feitas, falhadas) */
export async function listCallLists(userId: string) {
  return (await query(
    `SELECT cb.metadata->>'list_id' AS id,
            MAX(cb.metadata->>'list_name') AS name,
            MAX(cb.reason) AS purpose,
            MAX(a.name) AS agent_name,
            MIN(cb.created_at) AS created_at,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE cb.status IN ('pending', 'calling'))::int AS pending,
            COUNT(*) FILTER (WHERE cb.status = 'waiting_permission')::int AS waiting,
            COUNT(*) FILTER (WHERE cb.status = 'done')::int AS done,
            COUNT(*) FILTER (WHERE cb.status IN ('failed', 'cancelled'))::int AS failed
       FROM voice_callbacks cb
       LEFT JOIN voice_agents a ON a.id = cb.voice_agent_id
      WHERE cb.user_id = $1 AND cb.source = 'list' AND cb.created_at > NOW() - INTERVAL '30 days'
      GROUP BY cb.metadata->>'list_id'
      ORDER BY MIN(cb.created_at) DESC LIMIT 20`,
    [userId],
  )).rows;
}

export async function cancelCallList(userId: string, listId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(listId)) throw new WhatsAppCallError('Lista inválida', 400);
  const r = await query(
    `UPDATE voice_callbacks SET status = 'cancelled', last_error = 'lista cancelada no painel', updated_at = NOW()
      WHERE user_id = $1 AND source = 'list' AND metadata->>'list_id' = $2 AND status IN ('pending', 'waiting_permission')`,
    [userId, listId],
  );
  return { cancelled: r.rowCount || 0 };
}
