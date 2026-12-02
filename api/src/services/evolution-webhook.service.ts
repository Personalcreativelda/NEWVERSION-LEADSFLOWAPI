// Webhook da Evolution (WhatsApp por QR) autenticado por instância.
// O endereço registado em cada instância leva um token = HMAC(segredo, nome da instância):
//   <API>/api/webhooks/evolution/messages/<token>
// Só quem conhece o segredo do servidor consegue gerar o token, e ele só vale para a instância do corpo
// do pedido. Antes o webhook aceitava qualquer pedido e escolhia a conta pelo nome da instância enviado.
// Transição: o endereço antigo (sem token) continua aceite apenas para instâncias que ainda não foram
// migradas; ao arrancar (e quando chega um pedido antigo) a API volta a registar o webhook com o token.
import crypto from 'crypto';
import { query } from '../database/connection';
import { safeEqual } from '../utils/shared-secret';

const EVENTS = ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'];

function signingKey(): string {
  return process.env.EVOLUTION_WEBHOOK_SECRET || process.env.CHANNEL_SECRETS_KEY || process.env.JWT_SECRET || '';
}

export function evolutionWebhookBase(): string | null {
  const base = process.env.WEBHOOK_URL || process.env.API_URL || process.env.SERVICE_URL_API;
  return base ? base.replace(/\/$/, '') : null;
}

/** Token do webhook de uma instância ('' sem segredo configurado) */
export function evolutionWebhookToken(instance: string): string {
  const key = signingKey();
  if (!key || !instance) return '';
  return crypto.createHmac('sha256', key).update(`evolution-webhook:${instance}`).digest('base64url').slice(0, 40);
}

/** Endereço completo a registar na Evolution para esta instância */
export function evolutionWebhookUrl(instance: string): string | null {
  const base = evolutionWebhookBase();
  const token = evolutionWebhookToken(instance);
  if (!base) return null;
  return token ? `${base}/api/webhooks/evolution/messages/${token}` : `${base}/api/webhooks/evolution/messages`;
}

export function isValidEvolutionToken(instance: unknown, token: unknown): boolean {
  if (typeof instance !== 'string' || !instance) return false;
  return safeEqual(token, evolutionWebhookToken(instance));
}

/** Nome da instância tal como vem nos vários formatos de payload da Evolution */
export function evolutionInstanceOf(body: any): string | null {
  let instance = body?.instance || body?.instanceName || body?.sender?.instance;
  if (typeof instance === 'object' && instance !== null) instance = instance.instanceName || instance.instance || instance.name;
  return typeof instance === 'string' && instance ? instance : null;
}

export async function isEvolutionInstanceMigrated(instance: string): Promise<boolean> {
  const r = await query(`SELECT 1 FROM evolution_webhook_tokens WHERE instance = $1`, [instance]).catch(() => null);
  return !!r?.rows?.length;
}

/** Marca a instância como já registada com o endereço com token */
export async function markEvolutionMigrated(instance: string): Promise<void> {
  if (!instance || !evolutionWebhookToken(instance)) return;
  await query(
    `INSERT INTO evolution_webhook_tokens (instance) VALUES ($1) ON CONFLICT (instance) DO UPDATE SET migrated_at = NOW()`,
    [instance],
  ).catch(() => {});
}

/** Regista na Evolution o webhook com token desta instância e marca-a como migrada */
export async function registerEvolutionWebhook(instance: string): Promise<boolean> {
  const evolutionUrl = process.env.EVOLUTION_API_URL;
  const apiKey = process.env.EVOLUTION_API_KEY;
  const url = evolutionWebhookUrl(instance);
  if (!evolutionUrl || !apiKey || !url || !evolutionWebhookToken(instance)) return false;
  try {
    const res = await fetch(`${evolutionUrl.replace(/\/$/, '')}/webhook/set/${encodeURIComponent(instance)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: apiKey },
      body: JSON.stringify({ webhook: { enabled: true, url, webhookByEvents: false, webhookBase64: true, events: EVENTS } }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      console.warn(`[EvolutionWebhook] Não foi possível registar o webhook de ${instance}: HTTP ${res.status}`);
      return false;
    }
    await markEvolutionMigrated(instance);
    return true;
  } catch (err: any) {
    console.warn(`[EvolutionWebhook] Falha ao registar o webhook de ${instance}:`, err?.message);
    return false;
  }
}

// Pedido antigo (sem token) de uma instância ainda não migrada: volta a registar, no máximo de 10 em 10 min
const lastAttempt = new Map<string, number>();
export function scheduleEvolutionMigration(instance: string): void {
  const now = Date.now();
  if (now - (lastAttempt.get(instance) || 0) < 10 * 60_000) return;
  lastAttempt.set(instance, now);
  void registerEvolutionWebhook(instance);
}

/** Ao arrancar: passa todas as instâncias dos canais WhatsApp (QR) para o endereço com token */
export async function migrateEvolutionWebhooks(): Promise<void> {
  if (!process.env.EVOLUTION_API_URL || !process.env.EVOLUTION_API_KEY || !evolutionWebhookBase() || !signingKey()) return;
  const r = await query(
    `SELECT DISTINCT COALESCE(credentials->>'instance_name', credentials->>'instance_id') AS instance
       FROM channels
      WHERE type = 'whatsapp' AND status <> 'deleted'
        AND COALESCE(credentials->>'instance_name', credentials->>'instance_id') IS NOT NULL`,
  ).catch(() => null);
  let ok = 0;
  const instances = (r?.rows || []).map((row: any) => String(row.instance));
  for (const instance of instances) if (await registerEvolutionWebhook(instance)) ok++;
  if (instances.length) console.log(`[EvolutionWebhook] Webhooks com token: ${ok}/${instances.length} instâncias`);
}
