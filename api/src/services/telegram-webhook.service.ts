// Webhooks do Telegram: o endereço tem de levar o token do bot (/api/webhooks/telegram/<token>).
// O endereço sem token deixou de ser aceite; ao arrancar, os bots ativos voltam a ser registados
// com o endereço certo (os registos muito antigos não tinham o token).
import { query } from '../database/connection';

export async function reRegisterTelegramWebhooks(): Promise<void> {
  const base = process.env.WEBHOOK_URL || process.env.API_URL || process.env.SERVICE_URL_API;
  if (!base) return;
  const r = await query(`SELECT id, credentials FROM channels WHERE type = 'telegram' AND status IN ('active', 'connected')`).catch(() => null);
  let ok = 0;
  const rows = r?.rows || [];
  for (const row of rows) {
    let creds = row.credentials;
    if (typeof creds === 'string') { try { creds = JSON.parse(creds); } catch { creds = {}; } }
    const token = creds?.bot_token;
    if (!token || typeof token !== 'string') continue;
    const url = `${base.replace(/\/$/, '')}/api/webhooks/telegram/${token}`;
    try {
      const info: any = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`, { signal: AbortSignal.timeout(10_000) })
        .then((res) => res.json()).catch(() => null);
      if (info?.result?.url === url) { ok++; continue; }
      const set: any = await fetch(`https://api.telegram.org/bot${token}/setWebhook?url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(10_000) })
        .then((res) => res.json()).catch(() => null);
      if (set?.ok) ok++;
      else console.warn(`[TelegramWebhook] Não foi possível registar o webhook do canal ${row.id}`);
    } catch (err: any) {
      console.warn(`[TelegramWebhook] Canal ${row.id}:`, err?.message);
    }
  }
  if (rows.length) console.log(`[TelegramWebhook] Webhooks com token: ${ok}/${rows.length} bots`);
}
