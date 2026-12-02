// INBOX: Rotas para gerenciar canais de comunicação
import { wabaOfNumber } from '../services/whatsapp-business.service';
import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.middleware';
import { ChannelsService } from '../services/channels.service';
import { WhatsAppService } from '../services/whatsapp.service';
import { isValidE164 } from '../utils/phone-validation';
import { validateChannelCredentials } from '../services/channel-validation.service';
import { mergeCredentials } from '../utils/secret-box';
import { channelHealthService } from '../services/channel-health.service';
import { registerEvolutionWebhook } from '../services/evolution-webhook.service';
import { instanceBelongsToAny, instanceBelongsToUser } from '../utils/evolution-instance';
import { query } from '../database/connection';

/**
 * Canal WhatsApp Business ligado com token (formulário manual): liga a app da LeadsFlow à conta
 * WhatsApp Business para receber mensagens, chamadas e ecos. O login da Meta já o faz; aqui faltava.
 */
async function subscribeAppToWaba(wabaId: unknown, token: string) {
    const waba = String(wabaId || '').replace(/\D/g, '');
    if (!waba || !token) return;
    try {
        const res = await fetch(`https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v21.0'}/${waba}/subscribed_apps`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(15_000),
        });
        const data: any = await res.json().catch(() => ({}));
        if (!res.ok || data?.error) console.warn('[Channels] subscribed_apps falhou:', waba, data?.error?.message || res.status);
    } catch (err: any) {
        console.warn('[Channels] subscribed_apps sem resposta:', waba, err?.message);
    }
}

/**
 * A instância da Evolution (WhatsApp por QR) pode ser ligada por esta conta? Só as suas
 * (leadflow_<id da conta>), as do dono de uma equipa de que é membro ativo, ou uma instância que
 * a conta já tinha num canal (nomes antigos). Antes aceitava-se o nome de qualquer instância e uma
 * conta ligava o WhatsApp de outra (contactos, grupos, envios a partir do número da vítima).
 */
async function canUseInstance(userId: string, instance: string): Promise<boolean> {
    if (!instance) return false;
    if (instanceBelongsToUser(instance, userId)) return true;
    const owners = await query(
        `SELECT w.owner_id FROM team_members tm JOIN workspaces w ON w.id = tm.workspace_id
          WHERE tm.user_id = $1 AND tm.status = 'active' AND tm.is_active = true`,
        [userId],
    ).catch(() => ({ rows: [] as any[] }));
    const ownerIds = owners.rows.map((r: any) => String(r.owner_id));
    if (instanceBelongsToAny(instance, ownerIds)) return true;
    const known = await query(
        `SELECT 1 FROM channels
          WHERE user_id = ANY($1::uuid[]) AND type = 'whatsapp'
            AND (credentials->>'instance_id' = $2 OR credentials->>'instance_name' = $2)
          LIMIT 1`,
        [[userId, ...ownerIds], instance],
    ).catch(() => ({ rows: [] as any[] }));
    return known.rows.length > 0;
}

const router = Router();
const channelsService = new ChannelsService();
const whatsappService = new WhatsAppService();

// ✅ Função helper para configurar webhook automaticamente na Evolution API
async function configureWebhookForInstance(instanceId: string): Promise<void> {
    // Endereço com token próprio da instância (o webhook sem token deixa de ser aceite)
    if (await registerEvolutionWebhook(instanceId)) return;
    const webhookUrl = process.env.WEBHOOK_URL || process.env.API_URL || process.env.SERVICE_URL_API;
    const evolutionUrl = process.env.EVOLUTION_API_URL;
    const apiKey = process.env.EVOLUTION_API_KEY;

    if (!webhookUrl || !evolutionUrl || !apiKey) {
        console.warn('[Channels] Cannot configure webhook - missing WEBHOOK_URL, EVOLUTION_API_URL, or EVOLUTION_API_KEY');
        return;
    }

    const fullWebhookUrl = `${webhookUrl.replace(/\/$/, '')}/api/webhooks/evolution/messages`;

    console.log(`[Channels] 🔧 Auto-configuring webhook for instance: ${instanceId}`);
    console.log(`[Channels] Webhook URL: ${fullWebhookUrl}`);

    try {
        const webhookConfig = {
            webhook: {
                enabled: true,
                url: fullWebhookUrl,
                webhookByEvents: false,
                webhookBase64: true,
                events: [
                    'MESSAGES_UPSERT',
                    'MESSAGES_UPDATE',
                    'CONNECTION_UPDATE',
                    'QRCODE_UPDATED',
                ],
            },
        };

        const response = await fetch(`${evolutionUrl}/webhook/set/${instanceId}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'apikey': apiKey,
            },
            body: JSON.stringify(webhookConfig),
        });

        if (response.ok) {
            console.log(`[Channels] ✅ Webhook configured successfully for: ${instanceId}`);
        } else {
            const errorText = await response.text();
            console.warn(`[Channels] ⚠️ Failed to configure webhook for ${instanceId}:`, errorText);
        }
    } catch (error: any) {
        console.error(`[Channels] ❌ Error configuring webhook for ${instanceId}:`, error.message);
    }
}

router.use(authMiddleware);

// GET /api/channels - Lista todos os canais do usuário
router.get('/', async (req, res, next) => {
    try {
        const user = req.user;
        if (!user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const channels = await channelsService.findAll(user.id);
        res.json(channels);
    } catch (error) {
        next(error);
    }
});

// GET /api/channels/:id - Busca canal por ID
/** Que canais esta conta pode ligar: o WhatsApp por código QR só para quem já o usa ou foi autorizado */
router.get('/options', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const { query } = require('../database/connection');
    const r = await query(
      `SELECT COALESCE((SELECT allow_whatsapp_qr FROM users WHERE id = $1), false)
              OR EXISTS (SELECT 1 FROM channels WHERE user_id = $1 AND type = 'whatsapp') AS whatsapp_qr,
              (SELECT role FROM users WHERE id = $1) AS role,
              COALESCE((SELECT channel_options FROM users WHERE id = $1), '[]'::jsonb) AS channel_options`,
      [user.id]
    );
    const row = r.rows[0] || {};
    const extra: string[] = Array.isArray(row.channel_options) ? row.channel_options : [];
    res.json({
      whatsapp_qr: row.whatsapp_qr === true,
      // WhatsApp Business com token (números do próprio portfólio da app, que o Embedded Signup recusa):
      // administradores e contas a quem a administração ligou a opção
      whatsapp_cloud_token: row.role === 'admin' || extra.includes('whatsapp_cloud_token'),
    });
  } catch (error) {
    next(error);
  }
});

router.get('/:id', async (req, res, next) => {
    try {
        const user = req.user;
        if (!user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const channel = await channelsService.findById(req.params.id, user.id);
        if (!channel) {
            return res.status(404).json({ error: 'Channel not found' });
        }

        res.json(channel);
    } catch (error) {
        next(error);
    }
});

// POST /api/channels - Cria novo canal
router.post('/', async (req, res, next) => {
    try {
        const user = req.user;
        if (!user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const { type, name, credentials, settings, provider } = req.body;

        if (!type || !name) {
            return res.status(400).json({ error: 'Type and name are required' });
        }

        // O estado é decidido aqui, depois de o fornecedor confirmar as credenciais — nunca
        // pelo app (antes o app mandava status 'active' e o canal aparecia ligado sem o estar).
        const validation = await validateChannelCredentials(type, credentials);
        if (!validation.ok && type !== 'whatsapp') {
            return res.status(400).json({
                error: validation.error,
                code: validation.unreachable ? 'provider_unreachable' : 'invalid_credentials',
            });
        }
        // WhatsApp (QR): o canal pode ser criado antes de o código ser lido; fica por ligar
        const requestedStatus = validation.ok ? 'active' : 'inactive';
        if (validation.ok && validation.details && credentials && typeof credentials === 'object') {
            // Dados confirmados pelo fornecedor (ex.: @ do bot, nome da página)
            for (const [k, v] of Object.entries(validation.details)) {
                if (v !== undefined && v !== null && credentials[k] === undefined) credentials[k] = v;
            }
        }

        // Para WhatsApp Cloud API (API Oficial da Meta)
        if (type === 'whatsapp_cloud') {
            const phoneNumberId = credentials?.phone_number_id;
            const accessToken = credentials?.access_token;

            if (!phoneNumberId || !accessToken) {
                return res.status(400).json({ error: 'phone_number_id and access_token are required for WhatsApp Cloud' });
            }

            // A conta WhatsApp certa é a que tem este número: com o ID errado, a app era ligada a outra
            // conta e as mensagens deste número não chegavam
            const realWaba = await wabaOfNumber(String(phoneNumberId), accessToken, credentials.waba_id);
            if (realWaba) credentials.waba_id = realWaba;
            else if (credentials.waba_id) {
                // Nem a conta indicada nem as do token têm o número: o canal ficava a falhar ao abrir
                return res.status(400).json({
                    error: 'O token não dá acesso a uma conta de mensagens com este número. Na Meta, ligue o número a uma conta de mensagens e atribua essa conta ao utilizador do sistema.',
                });
            }

            // Verificar se já existe canal com esse phone_number_id
            const existingResult = await channelsService.findByCredentialField('phone_number_id', phoneNumberId, user.id);
            if (existingResult) {
                // Atualizar canal existente
                const updated = await channelsService.update(existingResult.id, {
                    status: requestedStatus,
                    credentials
                }, user.id);
                void subscribeAppToWaba(credentials.waba_id, accessToken);
                return res.status(200).json(updated);
            }

            // Criar novo canal
            const channel = await channelsService.create({
                type: 'whatsapp_cloud',
                name,
                status: requestedStatus,
                credentials: {
                    phone_number_id: phoneNumberId,
                    waba_id: credentials.waba_id || null,
                    access_token: accessToken,
                    verify_token: credentials.verify_token || 'leadflow_verify',
                    connected_via: 'manual_token'
                },
                settings: settings || {}
            }, user.id);

            console.log(`[Channels] WhatsApp Cloud channel created: ${channel.id}`);
            void subscribeAppToWaba(credentials.waba_id, accessToken);
            return res.status(201).json(channel);
        }

        // Para WhatsApp Evolution API
        if (type === 'whatsapp') {
            const instanceId = credentials?.instance_id || credentials?.instance_name;
            if (!instanceId) {
                return res.status(400).json({ error: 'instance_id (or instance_name) is required for WhatsApp channels' });
            }
            if (!(await canUseInstance(user.id, String(instanceId)))) {
                return res.status(403).json({ error: 'Esta ligação do WhatsApp não pertence à sua conta.' });
            }
            // Normalize credentials to include instance_id
            credentials.instance_id = instanceId;
            credentials.instance_name = instanceId; // Garantir que ambos existem

            // Verificar se já existe canal com esse instance_id
            const existing = await channelsService.findByInstanceId(credentials.instance_id, user.id);
            if (existing) {
                // Se já existe, atualizar status para active e retornar
                const updated = await channelsService.update(existing.id, {
                    status: requestedStatus,
                    credentials
                }, user.id);

                // Configurar webhook automaticamente (mesmo se canal já existe)
                await configureWebhookForInstance(instanceId);

                return res.status(200).json(updated);
            }

            // Estado confirmado na Evolution (validateChannelCredentials); sem confirmação fica por ligar
            const finalStatus = requestedStatus;

            const channel = await channelsService.create({
                type,
                name,
                status: finalStatus,
                credentials,
                settings: settings || {}
            }, user.id);

            console.log(`[Channels] WhatsApp channel created: ${channel.id} with status: ${finalStatus}`);

            // ✅ IMPORTANTE: Configurar webhook automaticamente na Evolution API
            await configureWebhookForInstance(instanceId);

            return res.status(201).json(channel);
        }

        // Para Telegram, verificar duplicata e configurar webhook automaticamente
        if (type === 'telegram' && credentials?.bot_token) {
            // Verificar se já existe canal com esse bot_token
            const existingTelegram = await channelsService.findByCredentialField('bot_token', credentials.bot_token, user.id);
            if (existingTelegram) {
                // Atualizar canal existente
                const updated = await channelsService.update(existingTelegram.id, {
                    status: requestedStatus,
                    name,
                    credentials
                }, user.id);

                // Re-configurar webhook com bot_token na URL
                const webhookUrl = process.env.WEBHOOK_URL || process.env.API_URL || process.env.SERVICE_URL_API;
                if (webhookUrl) {
                    const telegramWebhookUrl = `${webhookUrl.replace(/\/$/, '')}/api/webhooks/telegram/${credentials.bot_token}`;
                    try {
                        await fetch(`https://api.telegram.org/bot${credentials.bot_token}/setWebhook?url=${encodeURIComponent(telegramWebhookUrl)}`);
                        console.log(`[Channels] ✅ Telegram webhook re-configured: ${telegramWebhookUrl}`);
                    } catch (err: any) {
                        console.error(`[Channels] ❌ Error configuring Telegram webhook:`, err.message);
                    }
                }

                return res.status(200).json(updated);
            }

            // Criar novo canal Telegram
            const telegramChannel = await channelsService.create({
                type: 'telegram',
                name,
                status: requestedStatus,
                credentials: {
                    bot_token: credentials.bot_token,
                    bot_username: credentials.bot_username,
                    bot_id: credentials.bot_id
                },
                settings: settings || {}
            }, user.id);

            console.log(`[Channels] Telegram channel created: ${telegramChannel.id}`);

            // Configurar webhook com bot_token na URL para roteamento correto
            const webhookUrl = process.env.WEBHOOK_URL || process.env.API_URL || process.env.SERVICE_URL_API;
            if (webhookUrl) {
                const telegramWebhookUrl = `${webhookUrl.replace(/\/$/, '')}/api/webhooks/telegram/${credentials.bot_token}`;
                try {
                    const telegramResponse = await fetch(
                        `https://api.telegram.org/bot${credentials.bot_token}/setWebhook?url=${encodeURIComponent(telegramWebhookUrl)}`
                    );
                    const telegramData = await telegramResponse.json();
                    if (telegramData.ok) {
                        console.log(`[Channels] ✅ Telegram webhook configured: ${telegramWebhookUrl}`);
                    } else {
                        console.warn(`[Channels] ⚠️ Failed to configure Telegram webhook:`, telegramData);
                    }
                } catch (err: any) {
                    console.error(`[Channels] ❌ Error configuring Telegram webhook:`, err.message);
                }
            }

            return res.status(201).json(telegramChannel);
        }

        // Para Facebook Messenger, verificar duplicata e auto-subscribe à página
        if (type === 'facebook' && credentials?.page_id) {
            const pageToken = credentials.page_access_token || credentials.access_token;

            // Helper: subscribe a página para receber eventos do Messenger
            const subscribePage = async (pageId: string, token: string) => {
                try {
                    // Meta API: subscribed_fields via query params (mais confiável)
                    const subscribeUrl = `https://graph.facebook.com/v21.0/${pageId}/subscribed_apps?subscribed_fields=messages,messaging_postbacks,messaging_optins&access_token=${encodeURIComponent(token)}`;
                    const subscribeResponse = await fetch(subscribeUrl, { method: 'POST' });
                    const subscribeData = await subscribeResponse.json();
                    if (subscribeData.success) {
                        console.log(`[Channels] ✅ Facebook page subscribed to messaging events: ${pageId}`);
                    } else {
                        console.warn(`[Channels] ⚠️ Failed to subscribe Facebook page:`, JSON.stringify(subscribeData));
                    }
                    return subscribeData;
                } catch (err: any) {
                    console.error(`[Channels] ❌ Error subscribing Facebook page:`, err.message);
                    return null;
                }
            };

            const existing = await channelsService.findByCredentialField('page_id', credentials.page_id, user.id);
            if (existing) {
                const updated = await channelsService.update(existing.id, {
                    status: requestedStatus,
                    credentials: {
                        ...existing.credentials,
                        page_id: credentials.page_id,
                        page_access_token: pageToken,
                        page_name: credentials.page_name || existing.credentials?.page_name
                    }
                }, user.id);

                // Sempre re-subscribe ao atualizar (token pode ter mudado)
                if (pageToken) await subscribePage(credentials.page_id, pageToken);

                return res.status(200).json(updated);
            }

            // Criar canal
            const channel = await channelsService.create({
                type: 'facebook',
                name,
                status: requestedStatus,
                credentials: {
                    page_id: credentials.page_id,
                    page_access_token: pageToken,
                    page_name: credentials.page_name
                },
                settings: settings || {}
            }, user.id);

            // Auto-subscribe à página para receber eventos de mensagens
            if (pageToken) await subscribePage(credentials.page_id, pageToken);

            console.log(`[Channels] Facebook channel created: ${channel.id}`);
            return res.status(201).json(channel);
        }

        // Para Instagram, auto-subscribe à conta para receber webhooks
        if (type === 'instagram' && credentials?.instagram_id) {
            const igToken = credentials.access_token;
            const pageToken = credentials.page_access_token || igToken;
            const igId = credentials.instagram_id;
            const pageId = credentials.page_id;

            // Verificar duplicata
            const existing = await channelsService.findByCredentialField('instagram_id', igId, user.id);
            if (existing) {
                const updated = await channelsService.update(existing.id, {
                    status: requestedStatus,
                    credentials: { ...existing.credentials, ...credentials }
                }, user.id);

                // Re-subscribe usando Page ID e Page Access Token
                if (pageToken && pageId) {
                    try {
                        const subUrl = `https://graph.facebook.com/v21.0/${pageId}/subscribed_apps?subscribed_fields=messages,messaging_postbacks,messaging_seen,messaging_reads&access_token=${encodeURIComponent(pageToken)}`;
                        const subRes = await fetch(subUrl, { method: 'POST' });
                        const subData = await subRes.json();
                        console.log(`[Channels] Instagram subscribe via Page result:`, JSON.stringify(subData));

                        if (subData.error) {
                            console.error(`[Channels] Instagram subscribe error:`, subData.error);
                        }
                    } catch (err: any) {
                        console.warn(`[Channels] Instagram subscribe error:`, err.message);
                    }
                } else {
                    console.warn(`[Channels] Instagram: Missing page_id or page_access_token for webhook subscription`);
                }

                return res.status(200).json(updated);
            }
        }

        // Para Twilio SMS
        if (type === 'twilio_sms' && credentials?.phoneNumber) {
            const { accountSid, authToken, phoneNumber } = credentials;

            if (!accountSid || !authToken || !phoneNumber) {
                return res.status(400).json({ 
                    error: 'accountSid, authToken, and phoneNumber are required for Twilio SMS' 
                });
            }

            // Validar formato E.164 internacional: +[código do país][número]
            // Suporta qualquer país (1-3 dígitos código país + até 15 dígitos)
            if (!isValidE164(phoneNumber)) {
                return res.status(400).json({ 
                    error: 'phoneNumber must be in E.164 format (e.g., +12566241358 for US, +5511999999999 for Brazil, +4915123456789 for Germany, +351912345678 for Portugal)' 
                });
            }

            // Verificar se já existe canal com esse número
            const existing = await channelsService.findByCredentialField('phoneNumber', phoneNumber, user.id);
            if (existing) {
                const updated = await channelsService.update(existing.id, {
                    status: requestedStatus,
                    name,
                    credentials: {
                        accountSid,
                        authToken,
                        phoneNumber
                    }
                }, user.id);
                console.log(`[Channels] Twilio SMS channel updated: ${updated.id}`);
                return res.status(200).json(updated);
            }

            // Criar novo canal SMS
            const channel = await channelsService.create({
                type: 'twilio_sms',
                name,
                status: requestedStatus,
                credentials: {
                    accountSid,
                    authToken,
                    phoneNumber
                },
                settings: settings || {}
            }, user.id);

            console.log(`[Channels] Twilio SMS channel created: ${channel.id} with phone: ${phoneNumber}`);
            return res.status(201).json(channel);
        }

        // Para outros canais, usar o status enviado ou 'active'
        const channel = await channelsService.create({
            type,
            name,
            status: requestedStatus,
            credentials: credentials || {},
            settings: settings || {}
        }, user.id);

        // Auto-subscribe Instagram após criação usando Page ID
        if (type === 'instagram' && credentials?.instagram_id) {
            const pageToken = credentials.page_access_token || credentials.access_token;
            const pageId = credentials.page_id;

            if (pageToken && pageId) {
                try {
                    const subUrl = `https://graph.facebook.com/v21.0/${pageId}/subscribed_apps?subscribed_fields=messages,messaging_postbacks,messaging_seen,messaging_reads&access_token=${encodeURIComponent(pageToken)}`;
                    const subRes = await fetch(subUrl, { method: 'POST' });
                    const subData = await subRes.json();
                    console.log(`[Channels] Instagram subscribe after create via Page:`, JSON.stringify(subData));

                    if (subData.error) {
                        console.error(`[Channels] Instagram subscribe error:`, subData.error);
                    } else if (subData.success) {
                        console.log(`[Channels] ✅ Instagram webhook subscribed successfully for page ${pageId}`);
                    }
                } catch (err: any) {
                    console.warn(`[Channels] Instagram subscribe error:`, err.message);
                }
            } else {
                console.warn(`[Channels] Instagram: Missing page_id or page_access_token. Cannot subscribe to webhooks.`);
                console.warn(`[Channels] Credentials:`, { has_page_id: !!pageId, has_page_token: !!pageToken });
            }
        }

        console.log(`[Channels] ${type} channel created: ${channel.id} with status: ${channel.status}`);

        res.status(201).json(channel);
    } catch (error) {
        next(error);
    }
});

// PUT /api/channels/:id - Atualiza canal
router.put('/:id', async (req, res, next) => {
    try {
        const user = req.user;
        if (!user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const existing = await channelsService.findById(req.params.id, user.id);
        if (!existing) {
            return res.status(404).json({ error: 'Channel not found' });
        }

        const { name, settings, credentials, status } = req.body || {};
        const changes: any = {};
        if (name !== undefined) changes.name = name;
        if (settings !== undefined) changes.settings = settings;

        // O app já não recebe os tokens: um segredo vazio no pedido mantém o guardado
        if (credentials !== undefined) changes.credentials = mergeCredentials(existing.credentials, credentials);
        // Trocar a instância de um canal WhatsApp (QR): só para uma instância desta conta
        if (existing.type === 'whatsapp' && changes.credentials) {
            const before = existing.credentials?.instance_id || existing.credentials?.instance_name;
            const after = changes.credentials.instance_id || changes.credentials.instance_name;
            if (after && after !== before && !(await canUseInstance(user.id, String(after)))) {
                return res.status(403).json({ error: 'Esta ligação do WhatsApp não pertence à sua conta.' });
            }
        }

        if (credentials !== undefined || status === 'active') {
            // Credenciais novas ou pedido para (re)ligar: só fica ligado se o fornecedor confirmar
            const validation = await validateChannelCredentials(existing.type, changes.credentials ?? existing.credentials);
            if (!validation.ok && existing.type !== 'whatsapp') {
                return res.status(400).json({
                    error: validation.error,
                    code: validation.unreachable ? 'provider_unreachable' : 'invalid_credentials',
                });
            }
            changes.status = validation.ok ? 'active' : 'inactive';
        } else if (status === 'inactive') {
            // Desligar/pausar não precisa de confirmação
            changes.status = 'inactive';
        }

        const channel = await channelsService.update(req.params.id, changes, user.id);

        // Token do bot novo: o webhook do Telegram tem de passar a usar o novo token
        const newBotToken = existing.type === 'telegram' && credentials?.bot_token;
        const baseUrl = process.env.WEBHOOK_URL || process.env.API_URL || process.env.SERVICE_URL_API;
        if (newBotToken && baseUrl && changes.status === 'active') {
            const hookUrl = `${baseUrl.replace(/\/$/, '')}/api/webhooks/telegram/${newBotToken}`;
            try {
                await fetch(`https://api.telegram.org/bot${newBotToken}/setWebhook?url=${encodeURIComponent(hookUrl)}`);
            } catch (err: any) {
                console.error('[Channels] Error re-configuring Telegram webhook:', err.message);
            }
        }

        res.json(channel);
    } catch (error) {
        next(error);
    }
});

// POST /api/channels/:id/link-instance - Vincula/corrige o instance_id de um canal WhatsApp
// Usado quando o cliente cria a instância direto na Evolution (fora da LeadFlow) e quer
// apontar o canal existente para essa instância, sem quebrar o fluxo de criação automática.
router.post('/:id/link-instance', async (req, res, next) => {
    try {
        const user = req.user;
        if (!user) return res.status(401).json({ error: 'Unauthorized' });

        const rawInstance = req.body?.instance_id ?? req.body?.instance_name;
        const instanceId = (typeof rawInstance === 'string' ? rawInstance : '').trim();
        if (!instanceId) {
            return res.status(400).json({ error: 'instance_id é obrigatório' });
        }

        const channel = await channelsService.findById(req.params.id, user.id);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        if (channel.type !== 'whatsapp') {
            return res.status(400).json({ error: 'Este recurso só se aplica a canais WhatsApp (Evolution API)' });
        }
        if (!(await canUseInstance(user.id, instanceId))) {
            return res.status(403).json({ error: 'Esta ligação do WhatsApp não pertence à sua conta.' });
        }

        // Evitar duplicidade: se outro canal já usa essa instância
        const duplicate = await channelsService.findByInstanceId(instanceId, user.id);
        if (duplicate && duplicate.id !== channel.id) {
            return res.status(409).json({ error: 'Esta instância já está vinculada a outro canal.' });
        }

        // Validar vínculo na Evolution API (se disponível)
        if (whatsappService.isReady()) {
            try {
                const status = await whatsappService.getStatus(instanceId) as any;
                console.log(`[Channels] link-instance validation for "${instanceId}":`, {
                    state: status?.state,
                    connectionStatus: status?.connectionStatus,
                    connected: status?.connected,
                });
            } catch (error: any) {
                const msg = error?.message || '';
                // 4xx = instância não existe na Evolution → bloquear com erro claro
                if (/^4\d\d/.test(msg)) {
                    return res.status(400).json({
                        error: `Instância "${instanceId}" não foi encontrada na Evolution API. Confira o nome/ID informado.`,
                    });
                }
                // Falha de rede/outro erro → avisar mas permitir vincular (não bloquear o usuário)
                console.warn(`[Channels] link-instance: não foi possível validar "${instanceId}" (${msg})`);
            }
        }

        // Atualizar credentials preservando demais campos (phone_number, etc.)
        let currentCreds: any = channel.credentials || {};
        if (typeof currentCreds === 'string') {
            try { currentCreds = JSON.parse(currentCreds); } catch (e) { currentCreds = {}; }
        }
        const updatedCreds = { ...currentCreds, instance_id: instanceId, instance_name: instanceId };

        const updated = await channelsService.update(channel.id, { credentials: updatedCreds }, user.id);

        // Reconfigurar webhook na nova instância
        await configureWebhookForInstance(instanceId);

        console.log(`[Channels] Instância vinculada ao canal ${channel.id}: ${instanceId}`);
        res.json(updated);
    } catch (error) {
        next(error);
    }
});

// DELETE /api/channels/:id - Remove canal
router.delete('/:id', async (req, res, next) => {
    try {
        const user = req.user;
        if (!user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const channelId = req.params.id;
        console.log(`[Channels] Soft-deleting channel: ${channelId} for user: ${user.id}`);

        // Buscar o canal para obter credenciais (incluindo já marcados como deleted)
        const channel = await channelsService.findByIdAny(channelId, user.id);

        // Se for WhatsApp, deletar a instância na Evolution API (sem preservar — instância não precisa de histórico)
        if (channel && channel.type === 'whatsapp') {
            const instanceId = channel.credentials?.instance_id || channel.credentials?.instance_name;
            if (instanceId && whatsappService.isReady()) {
                try {
                    console.log(`[Channels] Deleting Evolution API instance: ${instanceId}`);
                    await whatsappService.deleteInstance(instanceId);
                    console.log(`[Channels] Evolution API instance deleted: ${instanceId}`);
                } catch (e: any) {
                    console.warn(`[Channels] Could not delete Evolution API instance: ${e.message}`);
                }
            }
        }

        // Soft delete no banco (status = 'deleted') — conversas e mensagens preservadas
        const deleted = await channelsService.delete(channelId, user.id);

        if (!deleted && !channel) {
            // Fallback: pode ser um instanceId direto passado pelo frontend
            if (channelId.startsWith('leadflow_') && whatsappService.isReady()) {
                try {
                    await whatsappService.deleteInstance(channelId);
                    console.log(`[Channels] Deleted Evolution instance directly: ${channelId}`);
                    return res.json({ success: true, message: 'Instance deleted from Evolution API' });
                } catch (e: any) {
                    console.warn(`[Channels] Could not delete instance: ${e.message}`);
                }
            }
            return res.status(404).json({ error: 'Channel not found' });
        }

        console.log(`[Channels] Channel soft-deleted (history preserved): ${channelId}`);
        res.json({ success: true });
    } catch (error) {
        console.error('[Channels] Error deleting channel:', error);
        next(error);
    }
});

// POST /api/channels/:id/widget-status — altera status manual do widget (online/offline/busy/auto)
router.post('/:id/widget-status', async (req, res, next) => {
    try {
        const user = req.user;
        if (!user) return res.status(401).json({ error: 'Unauthorized' });

        const { status } = req.body; // 'online' | 'offline' | 'busy' | 'auto'
        if (!['online', 'offline', 'busy', 'auto'].includes(status)) {
            return res.status(400).json({ error: 'Invalid status. Use: online, offline, busy, auto' });
        }

        const channel = await channelsService.findById(req.params.id, user.id);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        if (channel.type !== 'website') return res.status(400).json({ error: 'Only website channels support widget status' });

        const settings = typeof channel.settings === 'string' ? JSON.parse(channel.settings) : channel.settings || {};
        settings.manual_status = status;

        await channelsService.update(req.params.id, { settings }, user.id);
        console.log(`[Channels] Widget status updated: ${req.params.id} → ${status}`);
        res.json({ success: true, status });
    } catch (error) {
        next(error);
    }
});

// POST /api/channels/:id/sync - Sincroniza status do canal
router.post('/:id/sync', async (req, res, next) => {
    try {
        const user = req.user;
        if (!user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const channel = await channelsService.findById(req.params.id, user.id);
        if (!channel) {
            return res.status(404).json({ error: 'Channel not found' });
        }

        // Para WhatsApp, verificar status no Evolution API
        // (mesma verificação do serviço que corre a cada 5 min; sem resposta da Evolution não muda o estado)
        if (channel.type === 'whatsapp' && whatsappService.isReady()) {
            try {
                const status = await channelHealthService.check(channel);
                await channelsService.updateLastSync(channel.id, user.id);
                return res.json({ success: true, status, synced_at: new Date().toISOString() });
            } catch (error) {
                console.error('[Channels] Error syncing WhatsApp status:', error);
                return res.status(500).json({ error: 'Failed to sync channel status' });
            }
        }

        // Para Facebook, re-subscribe à página e verificar token
        if (channel.type === 'facebook') {
            const pageToken = channel.credentials?.page_access_token || channel.credentials?.access_token;
            const pageId = channel.credentials?.page_id;

            if (!pageToken || !pageId) {
                return res.status(400).json({ error: 'Facebook channel missing page_id or access_token' });
            }

            try {
                // Verificar se o token ainda é válido
                const tokenCheck = await fetch(
                    `https://graph.facebook.com/v21.0/me?access_token=${pageToken}`
                );
                const tokenData = await tokenCheck.json();

                if (tokenData.error) {
                    await channelsService.updateStatus(channel.id, 'error', user.id);
                    return res.json({
                        success: false,
                        status: 'error',
                        error: tokenData.error.message || 'Token inválido ou expirado'
                    });
                }

                // Re-subscribe à página
                const subscribeUrl = `https://graph.facebook.com/v21.0/${pageId}/subscribed_apps?subscribed_fields=messages,messaging_postbacks,messaging_optins&access_token=${encodeURIComponent(pageToken)}`;
                const subscribeResponse = await fetch(subscribeUrl, { method: 'POST' });
                const subscribeData = await subscribeResponse.json();

                const subscribed = subscribeData.success === true;
                await channelsService.updateStatus(channel.id, subscribed ? 'active' : 'error', user.id);
                await channelsService.updateLastSync(channel.id, user.id);

                console.log(`[Channels] Facebook sync: page=${pageId}, subscribed=${subscribed}`);

                return res.json({
                    success: subscribed,
                    status: subscribed ? 'active' : 'error',
                    page_name: tokenData.name,
                    page_id: tokenData.id,
                    subscribed: subscribed,
                    subscribe_response: subscribeData,
                    synced_at: new Date().toISOString()
                });
            } catch (error: any) {
                console.error('[Channels] Error syncing Facebook:', error);
                await channelsService.updateStatus(channel.id, 'error', user.id);
                return res.status(500).json({ error: 'Failed to sync Facebook channel: ' + error.message });
            }
        }

        // Para Instagram, verificar token e re-subscribe
        if (channel.type === 'instagram') {
            const igToken = channel.credentials?.access_token;
            const igId = channel.credentials?.instagram_id;

            if (!igToken || !igId) {
                return res.status(400).json({ error: 'Instagram channel missing instagram_id or access_token' });
            }

            try {
                // Verificar token
                const tokenCheck = await fetch(
                    `https://graph.facebook.com/v21.0/${igId}?fields=id,username,name&access_token=${igToken}`
                );
                const tokenData = await tokenCheck.json();

                if (tokenData.error) {
                    await channelsService.updateStatus(channel.id, 'error', user.id);
                    return res.json({
                        success: false,
                        status: 'error',
                        error: tokenData.error.message || 'Token inválido ou expirado'
                    });
                }

                // Re-subscribe
                const subUrl = `https://graph.facebook.com/v21.0/${igId}/subscribed_apps?subscribed_fields=messages,messaging_postbacks&access_token=${encodeURIComponent(igToken)}`;
                const subRes = await fetch(subUrl, { method: 'POST' });
                const subData = await subRes.json();

                await channelsService.updateStatus(channel.id, 'active', user.id);
                await channelsService.updateLastSync(channel.id, user.id);

                return res.json({
                    success: true,
                    status: 'active',
                    username: tokenData.username,
                    instagram_id: tokenData.id,
                    subscribed: subData.success === true,
                    synced_at: new Date().toISOString()
                });
            } catch (error: any) {
                console.error('[Channels] Error syncing Instagram:', error);
                return res.status(500).json({ error: 'Failed to sync Instagram: ' + error.message });
            }
        }

        res.json({ success: true, message: 'Sync not available for this channel type' });
    } catch (error) {
        next(error);
    }
});

export default router;
