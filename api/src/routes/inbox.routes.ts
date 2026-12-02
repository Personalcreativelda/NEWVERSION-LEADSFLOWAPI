import { Router } from 'express';
import { commentAutomationService, isCommentJid } from '../services/comment-automation.service';
import multer from 'multer';
import { isStorageUrl, publicFileUrl } from '../utils/storage-urls';
import { convertToM4a, isMetaFriendlyAudio } from '../utils/media-convert';

/**
 * Destino aceite pelo /media-proxy além do armazenamento: hosts públicos (CDNs de
 * redes sociais, etc.) e a Evolution API. Bloqueia a rede interna.
 */
function isEvolutionHost(raw: string): boolean {
  try {
    const evolutionHost = process.env.EVOLUTION_API_URL ? new URL(process.env.EVOLUTION_API_URL).hostname.toLowerCase() : '';
    return !!evolutionHost && new URL(raw).hostname.toLowerCase() === evolutionHost;
  } catch {
    return false;
  }
}

function isAllowedProxyTarget(raw: string): boolean {
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return false;
  }
  try {
    const evolutionHost = process.env.EVOLUTION_API_URL ? new URL(process.env.EVOLUTION_API_URL).hostname.toLowerCase() : '';
    if (evolutionHost && host === evolutionHost) return true;
  } catch {
    // EVOLUTION_API_URL inválida — ignorar
  }
  const isPrivate =
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^(127|10|0)\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith('[') || host.includes(':');
  return !isPrivate;
}
import { authMiddleware } from '../middleware/auth.middleware';
import { safeFetch, UnsafeUrlError } from '../utils/safe-fetch';
import { InboxService } from '../services/inbox.service';
import { MessagesService } from '../services/messages.service';
import { WhatsAppService } from '../services/whatsapp.service';
import { ChannelsService } from '../services/channels.service';
import { ConversationsService } from '../services/conversations.service';
import { getStorageService, recordFileAttachment } from '../services/storage.service';
import pool from '../database/connection';
import { TwilioSMSService } from '../services/twilio-sms.service';
import { getWebSocketService } from '../services/websocket.service';
import { webhookDispatcher } from '../services/webhook-dispatcher.service';
import { checkMessageLimit } from '../middleware/plan-enforcement.middleware';
import { AIService, getAvailableProviders } from '../services/ai.service';
import { emailService } from '../services/email.service';
import { encryptCredentials } from '../utils/secret-box';
import { isInstagramLoginToken, metaMessagesUrl } from '../utils/meta-send';
import { CloudSendError, cloudMediaKind, cloudRecipient, sendCloudMedia, sendCloudReaction, sendCloudText } from '../services/whatsapp-cloud.service';
import { applyWhatsAppEvent } from '../services/whatsapp-events.service';
import { quotedFromRow } from '../utils/whatsapp-message';
import { appTimezone, formatLocal, localToUtc, toLocalIso } from '../utils/timezone';
import { conversationWindow, WINDOW_CLOSED_MESSAGE } from '../services/whatsapp-window.service';
import { drainBufferedStatuses } from '../services/cloud-status.service';

const router = Router();

// Configure multer for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 16 * 1024 * 1024, // 16MB max file size
  },
  fileFilter: (_req, file, cb) => {
    // Allow images, videos, documents, and audio
    const allowedMimes = [
      'image/jpeg', 'image/png', 'image/gif', 'image/webp',
      'video/mp4', 'video/webm', 'video/quicktime',
      'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/mp4', 'audio/x-m4a', 'audio/aac',
      'application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/plain'
    ];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error(`File type ${file.mimetype} not allowed`));
    }
  }
});
const inboxService = new InboxService();
const messagesService = new MessagesService();
const whatsappService = new WhatsAppService();
const channelsService = new ChannelsService();
const conversationsService = new ConversationsService();
const aiService = new AIService();

// Helper function to generate instance name from user ID (legacy/fallback)
const getUserInstanceName = (userId: string): string => {
  return `leadflow_${userId.replace(/[^a-zA-Z0-9]/g, '_')}`;
};

// Get the active WhatsApp instance from saved channels
// Prefer 'active'/'connected', fallback to any whatsapp channel (consistent with getActiveWhatsAppChannel)
const getActiveWhatsAppInstance = async (userId: string): Promise<string | null> => {
  try {
    const channels = await channelsService.findByType('whatsapp', userId);
    if (channels.length === 0) return null;
    // Prefer active or connected, fall back to first available channel
    const preferred = channels.find(ch => ch.status === 'active' || (ch.status as string) === 'connected');
    const ch = preferred || channels[0];
    const creds = ch?.credentials;
    if (!creds) return null;
    const instanceId = creds.instance_id || creds.instance_name || null;
    console.log(`[Inbox] getActiveWhatsAppInstance → channel=${ch.id} status=${ch.status} instance=${instanceId}`);
    return instanceId;
  } catch (error) {
    console.error('[Inbox] Error getting active WhatsApp instance:', error);
    return null;
  }
};

// Get the active WhatsApp channel object (with ID and credentials)
const getActiveWhatsAppChannel = async (userId: string): Promise<any | null> => {
  try {
    // Buscar tanto whatsapp quanto whatsapp_cloud
    const channels = await channelsService.findByType('whatsapp', userId);
    const cloudChannels = await channelsService.findByType('whatsapp_cloud', userId);
    const allChannels = [...channels, ...cloudChannels];
    const activeChannel = allChannels.find(ch => ch.status === 'active' || (ch.status as string) === 'connected');
    return activeChannel || (allChannels.length > 0 ? allChannels[0] : null);
  } catch (error) {
    console.error('[Inbox] Error getting active WhatsApp channel:', error);
    return null;
  }
};

// Helper to normalize phone number for WhatsApp JID
const normalizePhoneToJid = (phone: string): string => {
  // Remove all non-digit characters
  const digits = phone.replace(/\D/g, '');
  return `${digits}@s.whatsapp.net`;
};

// Helper to extract phone from JID
const extractPhoneFromJid = (jid: string): string => {
  return jid.replace('@s.whatsapp.net', '').replace('@g.us', '').replace('@lid', '');
};

router.use(authMiddleware);

// Check Evolution API status for inbox
router.get('/status', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    // First try to get instance from saved channels, fallback to legacy
    const savedInstance = await getActiveWhatsAppInstance(user.id);
    const instanceId = savedInstance || getUserInstanceName(user.id);
    console.log('[Inbox Status] Using instanceId:', instanceId, '(from saved channel:', !!savedInstance, ')');
    
    const isEvolutionReady = whatsappService.isReady();

    let instanceStatus = 'unknown';
    let connectionState = null;

    if (isEvolutionReady) {
      try {
        // Try to get the instance status from Evolution API
        const status = await whatsappService.getStatus(instanceId) as any;
        connectionState = status?.state || status?.instance?.state || status?.connectionState || 'unknown';
        instanceStatus = connectionState === 'open' ? 'connected' : connectionState;
      } catch (error: any) {
        console.log('[Inbox Status] Failed to get instance status:', error?.message);
        instanceStatus = 'not_found';
      }
    }

    res.json({
      evolution_configured: isEvolutionReady,
      instance_id: instanceId,
      instance_status: instanceStatus,
      connection_state: connectionState,
      message: !isEvolutionReady
        ? 'Evolution API não está configurado. Configure EVOLUTION_API_URL e EVOLUTION_API_KEY.'
        : instanceStatus === 'not_found'
          ? 'Instância do WhatsApp não encontrada. Conecte seu WhatsApp nas configurações de integrações.'
          : instanceStatus === 'open' || instanceStatus === 'connected'
            ? 'WhatsApp conectado e pronto para uso.'
            : 'WhatsApp desconectado. Reconecte nas configurações de integrações.',
    });
  } catch (error) {
    next(error);
  }
});

// 🔍 DIAGNÓSTICO: Verificar webhook configuration e últimas mensagens
router.get('/diagnosis', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { query: dbQuery } = require('../database/connection');

    console.log('\n' + '='.repeat(80));
    console.log('[Inbox Diagnosis] Iniciando diagnóstico...');
    console.log('='.repeat(80));

    // 1. Verificar canais WhatsApp
    const channelsResult = await dbQuery(
      `SELECT id, name, type, status, credentials FROM channels WHERE user_id = $1 AND type IN ('whatsapp', 'whatsapp_cloud')`,
      [user.id]
    );

    const channels = channelsResult.rows.map((ch: any) => ({
      id: ch.id,
      name: ch.name,
      type: ch.type,
      status: ch.status,
      has_credentials: !!ch.credentials
    }));

    // 2. Verificar últimas mensagens (últimas 10)
    const messagesResult = await dbQuery(
      `SELECT 
        m.id, m.created_at, m.content, m.direction, m.channel, 
        m.status, l.name as lead_name, c.id as conversation_id
       FROM messages m
       LEFT JOIN conversations c ON m.conversation_id = c.id
       LEFT JOIN leads l ON m.lead_id = l.id
       WHERE c.user_id = $1
       ORDER BY m.created_at DESC
       LIMIT 10`,
      [user.id]
    );

    const messages = messagesResult.rows.map((m: any) => ({
      id: m.id,
      timestamp: m.created_at,
      content: m.content?.substring(0, 50) || '[sem conteúdo]',
      direction: m.direction,
      channel: m.channel,
      status: m.status,
      lead: m.lead_name,
      conversation: m.conversation_id
    }));

    // 3. Verificar últimas conversas
    const conversationsResult = await dbQuery(
      `SELECT id, status, last_message_at, unread_count, channel_id FROM conversations WHERE user_id = $1 ORDER BY last_message_at DESC LIMIT 5`,
      [user.id]
    );

    const conversations = conversationsResult.rows;

    // 4. Contar mensagens por tipo
    const countResult = await dbQuery(
      `SELECT channel, COUNT(*) as total FROM messages WHERE user_id = $1 GROUP BY channel`,
      [user.id]
    );

    const messageCounts = countResult.rows;

    const diagnosis = {
      timestamp: new Date().toISOString(),
      user_id: user.id,
      webhook_status: {
        evolution_api_configured: whatsappService.isReady(),
        webhook_url: `${process.env.WEBHOOK_URL || process.env.API_URL || 'NÃO CONFIGURADO'}/api/webhooks/evolution/messages`
      },
      channels: {
        total: channels.length,
        list: channels
      },
      recent_messages: {
        total_in_system: messageCounts.reduce((sum: number, row: any) => sum + row.total, 0),
        message_counts_by_channel: messageCounts,
        last_10: messages
      },
      recent_conversations: {
        total: conversations.length,
        list: conversations
      },
      diagnostics: {
        has_whatsapp_channels: channels.length > 0,
        has_recent_messages: messages.length > 0,
        has_conversations: conversations.length > 0,
        webhook_should_work: whatsappService.isReady() && channels.filter((ch: any) => ch.status === 'active' || ch.status === 'connected').length > 0,
        issues: {
          no_channels: channels.length === 0 ? '❌ Nenhum canal WhatsApp conectado' : '✅ Canais conectados',
          no_messages: messages.length === 0 ? '⚠️ Nenhuma mensagem nos últimos registros' : '✅ Mensagens recebidas',
          evolution_not_configured: !whatsappService.isReady() ? '❌ Evolution API não configurada' : '✅ Evolution API configurada',
        }
      }
    };

    console.log('[Inbox Diagnosis] Resultado:', JSON.stringify(diagnosis, null, 2));
    console.log('='.repeat(80) + '\n');

    res.json(diagnosis);
  } catch (error: any) {
    console.error('[Inbox Diagnosis] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Upload file for inbox messages (images, videos, documents, audio)
router.post('/upload', upload.single('file'), async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    console.log('[Inbox Upload] Uploading file:', req.file.originalname, 'type:', req.file.mimetype, 'size:', req.file.size);

    const storageService = getStorageService();
    const folderType = 'inbox-attachments';
    const mediaUrl = await storageService.uploadFile(req.file, folderType, user.id);

    // Determine media type from mime type
    let mediaType = 'document';
    if (req.file.mimetype.startsWith('image/')) {
      mediaType = 'image';
    } else if (req.file.mimetype.startsWith('video/')) {
      mediaType = 'video';
    } else if (req.file.mimetype.startsWith('audio/')) {
      mediaType = 'audio';
    }

    // Derive storage key from URL (key = path after /<bucket>/)
    const bucketName = process.env.MINIO_BUCKET || 'leadflow-uploads';
    const storageKey = mediaUrl.split(`/${bucketName}/`)[1] ?? mediaUrl;

    await recordFileAttachment({
      pool, userId: user.id, publicUrl: mediaUrl, storageKey, bucket: bucketName,
      fileName: req.file.originalname, mimeType: req.file.mimetype,
      sizeBytes: req.file.size, folderType,
    });

    console.log('[Inbox Upload] File uploaded successfully:', mediaUrl, 'type:', mediaType);

    res.json({
      success: true,
      url: mediaUrl,
      media_type: mediaType,
      original_name: req.file.originalname,
      mime_type: req.file.mimetype,
      size: req.file.size
    });
  } catch (error: any) {
    console.error('[Inbox Upload] Error:', error);
    next(error);
  }
});

// Helper to normalize phone for comparison (remove + and leading zeros)
const normalizePhoneForMatch = (phone: string | null | undefined): string => {
  if (!phone) return '';
  // Remove all non-digits
  const digits = phone.replace(/\D/g, '');
  // Remove leading zeros
  return digits.replace(/^0+/, '');
};

// Get all conversations from database - only shows conversations with actual messages
router.get('/conversations', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { query: dbQuery } = require('../database/connection');
    const search = req.query.search as string | undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const offset = req.query.offset ? Number(req.query.offset) : 0;
    // Team inbox filters
    const assigneeFilter = req.query.assignee as string | undefined; // 'mine' | 'unassigned' | uuid
    const statusFilter   = req.query.status   as string | undefined; // 'open' | 'pending' | 'resolved' | 'closed'
    const priorityFilter = req.query.priority as string | undefined;

    // Dual-context inbox resolution:
    // 1. Always resolve the user's OWN workspace (owner context) — their own conversations are always visible.
    // 2. Also check if they're a member of ANOTHER workspace — conversations assigned to them there are merged in.
    // Pure agents (no own workspace) only see their assigned conversations from the team workspace.

    let ownWorkspaceId: string | null = null;       // user's own workspace id
    let teamWorkspaceId: string | null = null;      // external workspace they were invited to
    let teamWorkspaceOwnerId: string | null = null; // owner of that external workspace
    let teamRole: string | null = null;
    let externalTeamRole: string | null = null;

    // Workspace resolution — wrapped in try/catch so any DB error falls back to user_id filter
    try {
      // Own workspace
      const ownerWs = await dbQuery(
        'SELECT id, owner_id FROM workspaces WHERE owner_id = $1 LIMIT 1',
        [user.id]
      );
      if (ownerWs.rows[0]) {
        ownWorkspaceId      = ownerWs.rows[0].id;
        teamRole            = 'owner';
      }

      // External team membership (different owner)
      const memberRow = await dbQuery(
        `SELECT tm.workspace_id, tm.role, w.owner_id
         FROM team_members tm
         JOIN workspaces w ON w.id = tm.workspace_id
         WHERE tm.user_id = $1
           AND tm.status = 'active'
           AND tm.is_active = true
           AND w.owner_id != $1
         LIMIT 1`,
        [user.id]
      );
      if (memberRow.rows[0]) {
        teamWorkspaceId      = memberRow.rows[0].workspace_id;
        teamWorkspaceOwnerId = memberRow.rows[0].owner_id;
        externalTeamRole     = memberRow.rows[0].role;
        if (!teamRole) teamRole = memberRow.rows[0].role;
      }
    } catch (wsErr: any) {
      // Workspace tables may not exist yet — fall back to simple user_id filter
      console.warn('[Inbox] Workspace resolution error (falling back to user_id filter):', wsErr?.message);
    }

    console.log('[Inbox] user:', user.id,
      '| ownWs:', ownWorkspaceId ?? 'none',
      '| teamWs:', teamWorkspaceId ?? 'none',
      '| role:', teamRole ?? 'none',
      '| externalRole:', externalTeamRole ?? 'none');

    // Build WHERE clause and params together — no gaps, no unreferenced $N params.
    // PostgreSQL errors if a $N param value is present but not referenced in the SQL.
    const isExternalAgent = externalTeamRole === 'agent';
    const params: any[] = [];
    let paramIndex = 1;
    let workspaceWhere: string;

    if (ownWorkspaceId && teamWorkspaceId) {
      // Owner of own workspace + member of another workspace
      const pOwnUser  = paramIndex++; params.push(user.id);
      const pTeamWs   = paramIndex++; params.push(teamWorkspaceId);
      const pTeamOwner = paramIndex++; params.push(teamWorkspaceOwnerId);
      // Só os agentes filtram pelo responsável: um parâmetro a mais que a SQL não usa faz o
      // PostgreSQL recusar a consulta e a inbox ficava vazia (admins/gestores de outra equipa)
      const pAssignee = isExternalAgent ? (params.push(user.id), paramIndex++) : 0;
      const teamBranch = isExternalAgent
        ? `(c.assignee_id = $${pAssignee} AND (c.workspace_id = $${pTeamWs} OR (c.workspace_id IS NULL AND c.user_id = $${pTeamOwner})))`
        : `(c.workspace_id = $${pTeamWs} OR (c.workspace_id IS NULL AND c.user_id = $${pTeamOwner}))`;
      workspaceWhere = `(c.user_id = $${pOwnUser} OR ${teamBranch})`;

    } else if (ownWorkspaceId) {
      // Own workspace only — simple user_id match
      const p = paramIndex++; params.push(user.id);
      workspaceWhere = `c.user_id = $${p}`;

    } else if (teamWorkspaceId) {
      // Pure team member — no own workspace
      const pTeamWs    = paramIndex++; params.push(teamWorkspaceId);
      const pTeamOwner = paramIndex++; params.push(teamWorkspaceOwnerId);
      const pAssignee  = isExternalAgent ? (params.push(user.id), paramIndex++) : 0;
      workspaceWhere = isExternalAgent
        ? `(c.assignee_id = $${pAssignee} AND (c.workspace_id = $${pTeamWs} OR (c.workspace_id IS NULL AND c.user_id = $${pTeamOwner})))`
        : `(c.workspace_id = $${pTeamWs} OR (c.workspace_id IS NULL AND c.user_id = $${pTeamOwner}))`;

    } else {
      // Fallback: no workspace — match by user_id
      const p = paramIndex++; params.push(user.id);
      workspaceWhere = `c.user_id = $${p}`;
    }

    // STEP 1: Get conversations from database that have messages
    // This is the correct approach - like Chatwoot, only show conversations with actual history
    let sql = `
      SELECT
        c.*,
        l.name as lead_name,
        l.email as lead_email,
        l.phone as lead_phone,
        l.whatsapp as lead_whatsapp,
        l.avatar_url as lead_avatar,
        l.status as lead_status,
        l.company as lead_company,
        l.source as lead_source,
        l.tags as lead_tags,
        ch.type as channel_type,
        ch.name as channel_name,
        ch.status as channel_status,
        ch.credentials->>'provider' as channel_provider,
        (
          SELECT json_build_object(
            'id', m.id,
            'content', m.content,
            'direction', m.direction,
            'status', m.status,
            'created_at', m.created_at,
            'media_url', m.media_url,
            'media_type', m.media_type
          )
          FROM messages m
          WHERE m.conversation_id = c.id
          ORDER BY m.created_at DESC
          LIMIT 1
        ) as last_message,
        (
          SELECT COUNT(*)::int 
          FROM messages m 
          WHERE m.conversation_id = c.id
        ) as message_count,
        (
          SELECT COALESCE(json_agg(
            json_build_object(
              'id', ct.id,
              'name', ct.name,
              'color', ct.color,
              'icon', ct.icon
            ) ORDER BY ct.order_index
          ) FILTER (WHERE ct.id IS NOT NULL), '[]'::json)
          FROM conversation_tag_assignments cta
          JOIN conversation_tags ct ON cta.tag_id = ct.id
          WHERE cta.conversation_id = c.id
        ) as conversation_tags,
        ua.id       as assignee_id_val,
        ua.name     as assignee_name,
        ua.email    as assignee_email,
        c.assigned_team,
        c.assigned_at,
        c.priority
      FROM conversations c
      LEFT JOIN leads l ON c.lead_id = l.id
      LEFT JOIN channels ch ON c.channel_id = ch.id
      LEFT JOIN users ua ON ua.id = c.assignee_id
      WHERE ${workspaceWhere}
    `;

    // params and paramIndex are already built in the workspace WHERE block above

    // Add search filter
    if (search) {
      sql += ` AND (
        l.name ILIKE $${paramIndex} OR 
        l.phone ILIKE $${paramIndex} OR 
        l.email ILIKE $${paramIndex} OR
        c.metadata->>'contact_name' ILIKE $${paramIndex} OR
        c.remote_jid ILIKE $${paramIndex}
      )`;
      params.push(`%${search}%`);
      paramIndex++;
    }

    // Assignee filter
    if (assigneeFilter === 'mine') {
      sql += ` AND c.assignee_id = $${paramIndex}`;
      params.push(user.id);
      paramIndex++;
    } else if (assigneeFilter === 'unassigned') {
      sql += ` AND c.assignee_id IS NULL`;
    } else if (assigneeFilter && assigneeFilter !== 'all') {
      // UUID of a specific team member
      sql += ` AND c.assignee_id = $${paramIndex}`;
      params.push(assigneeFilter);
      paramIndex++;
    }

    // Status filter
    if (statusFilter && statusFilter !== 'all') {
      sql += ` AND c.status = $${paramIndex}`;
      params.push(statusFilter);
      paramIndex++;
    }

    // Priority filter
    if (priorityFilter && priorityFilter !== 'all') {
      sql += ` AND c.priority = $${paramIndex}`;
      params.push(priorityFilter);
      paramIndex++;
    }

    sql += ` ORDER BY c.pinned_at DESC NULLS LAST, c.last_message_at DESC NULLS LAST`;
    sql += ` LIMIT $${paramIndex}`;
    params.push(limit);
    paramIndex++;

    if (offset > 0) {
      sql += ` OFFSET $${paramIndex}`;
      params.push(offset);
    }

    let dbConversations: any[] = [];
    try {
      console.log('[Inbox] WHERE:', workspaceWhere, '| params[0..4]:', params.slice(0, 5));
      const result = await dbQuery(sql, params);
      dbConversations = result.rows;
      console.log('[Inbox] Found', dbConversations.length, 'conversations in database');
    } catch (err: any) {
      console.error('[Inbox] Database query error:', err?.message);
      // If table doesn't exist, return empty array
      if (err?.code === '42P01') {
        console.log('[Inbox] Conversations table does not exist yet');
        return res.json([]);
      }
      throw err;
    }

    // Transform to frontend format
    const conversations = dbConversations.map((conv: any) => {
      const isGroupConv = conv.is_group || conv.metadata?.is_group || conv.remote_jid?.includes('@g.us') || false;

      // Display name: grupos usam group_name; indivíduos usam lead_name ou contact_name
      let displayName: string;
      if (isGroupConv) {
        const groupName = conv.metadata?.group_name || conv.metadata?.contact_name || null;
        // Se parece com um JID (só dígitos e hífens ou só dígitos), não usar como nome
        const looksLikeJid = groupName && /^[\d\-]{10,}$/.test(groupName.replace(/\s/g,''));
        displayName = (!looksLikeJid && groupName) ? groupName : 'Grupo WhatsApp';
      } else {
        displayName = conv.lead_name || conv.metadata?.contact_name || conv.remote_jid?.split('@')[0] || 'Desconhecido';

        // Se o displayName é um ID numérico longo (PSID do Facebook/Instagram), usar nome amigável
        if (/^\d{6,}$/.test(displayName)) {
          const channelType = conv.channel_type || '';
          const shortId = displayName.slice(-4);
          if (channelType === 'facebook' || channelType === 'messenger') {
            displayName = `Visitante Facebook #${shortId}`;
          } else if (channelType === 'instagram') {
            displayName = `Visitante Instagram #${shortId}`;
          } else if (channelType === 'telegram') {
            displayName = `Visitante Telegram #${shortId}`;
          }
        }
      }
      
      const phone = conv.lead_phone || conv.lead_whatsapp || conv.metadata?.phone || (!isGroupConv ? conv.remote_jid?.split('@')[0] : null);
      // Para grupos: usar group_picture do metadata; para indivíduos: usar avatar do lead
      const profilePic = isGroupConv
        ? (conv.metadata?.group_picture || conv.metadata?.profile_picture || null)
        : (conv.lead_avatar || conv.metadata?.profile_picture || null);
      
      return {
        // CORREÇÃO: Usar sempre o UUID real da conversa, não o remote_jid
        // O remote_jid é compartilhado entre conversas com o mesmo número, causando conflitos
        id: conv.id,
        user_id: conv.user_id,
        lead_id: conv.lead_id,
        channel_id: conv.channel_id,
        remote_jid: conv.remote_jid,
        status: conv.status || 'open',
        assigned_to: conv.assigned_to,
        assignee_id: conv.assignee_id || null,
        assignee: conv.assignee_id ? {
          id: conv.assignee_id,
          name: conv.assignee_name || '',
          email: conv.assignee_email || '',
        } : null,
        assigned_team: conv.assigned_team || null,
        assigned_at: conv.assigned_at || null,
        priority: conv.priority || 'normal',
        pinned_at: conv.pinned_at || null,
        last_message_at: conv.last_message_at || conv.updated_at,
        unread_count: conv.unread_count || 0,
        is_group: conv.is_group || false,
        message_count: conv.message_count || 0,
        metadata: {
          contact_name: displayName,
          group_name: isGroupConv ? (conv.metadata?.group_name || displayName) : undefined,
          group_picture: isGroupConv ? (conv.metadata?.group_picture || null) : undefined,
          participants_count: isGroupConv ? (conv.metadata?.participants_count || 0) : undefined,
          phone: phone,
          profile_picture: profilePic,
          is_group: conv.is_group || false,
          jid: conv.remote_jid,
          lead_status: conv.lead_status,
          tags: conv.lead_tags || [],
        },
        created_at: conv.created_at,
        updated_at: conv.updated_at,
        contact: {
          id: conv.lead_id,
          name: displayName,
          phone: phone,
          avatar_url: profilePic,
          is_group: conv.is_group || false,
          status: conv.lead_status,
          email: conv.lead_email,
          company: conv.lead_company,
          source: conv.lead_source,
          tags: conv.lead_tags || [],
        },
        conversation_tags: conv.conversation_tags || [],
        channel: {
          id: conv.channel_id,
          type: conv.channel_type || 'whatsapp',
          name: conv.channel_name || 'WhatsApp',
          status: conv.channel_status || 'active',
          provider: conv.channel_provider || null,
        },
        last_message: conv.last_message || {
          id: 'empty',
          content: 'Sem mensagens...',
          direction: 'in',
          status: 'delivered',
          created_at: conv.created_at,
        },
      };
    });

    // Fixadas primeiro (a mais recente no topo), depois pela última mensagem
    conversations.sort((a: any, b: any) => {
      const pinA = a.pinned_at ? new Date(a.pinned_at).getTime() : 0;
      const pinB = b.pinned_at ? new Date(b.pinned_at).getTime() : 0;
      if (pinA !== pinB) return pinB - pinA;
      const dateA = new Date(a.last_message_at || 0).getTime();
      const dateB = new Date(b.last_message_at || 0).getTime();
      return dateB - dateA;
    });

    console.log(`[Inbox] Returning ${conversations.length} conversations with actual message history`);
    res.json(conversations);
  } catch (error) {
    next(error);
  }
});

// Create new conversation
router.post('/conversations/create', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { contactId, leadId, channelType } = req.body;
    const { query: dbQuery } = require('../database/connection');

    console.log('[Inbox] ========== CREATE CONVERSATION ==========');
    console.log('[Inbox] Request body:', JSON.stringify(req.body, null, 2));
    console.log('[Inbox] contactId:', contactId, 'leadId:', leadId, 'channelType:', channelType);
    console.log('[Inbox] user.id:', user.id);

    if (!contactId && !leadId) {
      console.error('[Inbox] Neither contactId nor leadId provided');
      return res.status(400).json({ error: 'contactId or leadId is required' });
    }

    let contact;
    let finalContactId = contactId;

    // If leadId is provided, try to find or create contact for that lead
    if (leadId) {
      console.log('[Inbox] Looking for contact with lead_id:', leadId);
      
      // First, try to find existing contact for this lead
      const existingContactResult = await dbQuery(
        'SELECT * FROM contacts WHERE lead_id = $1 AND user_id = $2',
        [leadId, user.id]
      );

      if (existingContactResult.rows.length > 0) {
        contact = existingContactResult.rows[0];
        finalContactId = contact.id;
        console.log('[Inbox] Found existing contact for lead:', finalContactId);
      } else {
        // No contact exists, create one from the lead
        console.log('[Inbox] No contact found for lead, creating one...');
        
        const leadResult = await dbQuery(
          'SELECT * FROM leads WHERE id = $1 AND user_id = $2',
          [leadId, user.id]
        );

        if (leadResult.rows.length === 0) {
          return res.status(404).json({ error: 'Lead not found' });
        }

        const lead = leadResult.rows[0];
        const phone = lead.telefone || lead.phone || lead.whatsapp || '';
        const name = lead.nome || lead.name || 'Sem nome';

        // Create contact from lead
        const newContactResult = await dbQuery(
          `INSERT INTO contacts (user_id, lead_id, name, phone, whatsapp, email)
           VALUES ($1, $2, $3, $4, $4, $5)
           RETURNING *`,
          [user.id, leadId, name, phone, lead.email]
        );

        contact = newContactResult.rows[0];
        finalContactId = contact.id;
        console.log('[Inbox] Created new contact from lead:', finalContactId);
      }
    } else {
      // Get contact details using contactId
      console.log('[Inbox] Searching for contact with id:', contactId, 'and user_id:', user.id);
      const contactResult = await dbQuery(
        'SELECT * FROM contacts WHERE id = $1 AND user_id = $2',
        [contactId, user.id]
      );
      console.log('[Inbox] Contact query result rows:', contactResult.rows.length);

      if (contactResult.rows.length === 0) {
        console.error('[Inbox] Contact NOT found for id:', contactId);
        return res.status(404).json({ error: 'Contact not found' });
      }

      contact = contactResult.rows[0];
    }
    
    // Validate contact has required info based on channel type
    const searchType = channelType || 'whatsapp';
    const whatsappNumber = contact.whatsapp || contact.phone;
    
    // Only require phone number for WhatsApp channels
    if ((searchType.includes('whatsapp') || searchType === 'whatsapp_cloud') && (!whatsappNumber || whatsappNumber.trim() === '')) {
      return res.status(400).json({ 
        error: 'Este contato não possui número de WhatsApp configurado. Por favor, adicione um número de WhatsApp ao contato primeiro.' 
      });
    }
    
    // Get or create channel
    let channel;
    console.log('[Inbox] Searching for channel with type:', searchType, 'user_id:', user.id);
    let channelsResult = await dbQuery(
      `SELECT * FROM channels WHERE type = $1 AND user_id = $2 AND status IN ('active', 'connected') ORDER BY created_at DESC LIMIT 1`,
      [searchType, user.id]
    );

    // Se não encontrar e não especificou tipo, tentar whatsapp_cloud
    if (channelsResult.rows.length === 0 && !channelType) {
      channelsResult = await dbQuery(
        `SELECT * FROM channels WHERE type = 'whatsapp_cloud' AND user_id = $1 AND status IN ('active', 'connected') ORDER BY created_at DESC LIMIT 1`,
        [user.id]
      );
    }

    console.log('[Inbox] Channels found:', channelsResult.rows.length);

    if (channelsResult.rows.length > 0) {
      channel = channelsResult.rows[0];
      console.log('[Inbox] Using channel:', channel.id, channel.name, 'type:', channel.type);
    } else {
      // Log all channels for this user to debug
      const allChannelsResult = await dbQuery(
        'SELECT id, type, name, status FROM channels WHERE user_id = $1',
        [user.id]
      );
      console.log('[Inbox] All channels for user:', JSON.stringify(allChannelsResult.rows, null, 2));
      console.error('[Inbox] ERROR: No active channel found for type:', searchType);
      return res.status(400).json({ 
        error: `Nenhum canal ativo do tipo ${searchType} encontrado. Por favor, configure o canal primeiro.` 
      });
    }

    // Create remote JID based on channel type
    let remoteJid: string;
    let phone: string | undefined;

    if (searchType === 'whatsapp' || searchType === 'whatsapp_cloud') {
      // For WhatsApp, use phone number
      phone = contact.whatsapp || contact.phone;
      if (!phone) {
        return res.status(400).json({ error: 'Contact has no phone number for WhatsApp' });
      }
      remoteJid = normalizePhoneToJid(phone);
    } else if (searchType === 'instagram') {
      // For Instagram, use instagram handle or fallback to contact id
      remoteJid = contact.instagram_handle || `ig_${finalContactId}`;
    } else if (searchType === 'facebook') {
      // For Facebook, use facebook id or fallback to contact id
      remoteJid = contact.facebook_id || `fb_${finalContactId}`;
    } else if (searchType === 'telegram') {
      // For Telegram, use telegram username or fallback to contact id
      remoteJid = contact.telegram_username || `tg_${finalContactId}`;
    } else {
      // Generic fallback
      remoteJid = `${searchType}_${finalContactId}`;
    }

    // Check if conversation already exists
    const existingConvResult = await dbQuery(
      'SELECT * FROM conversations WHERE remote_jid = $1 AND user_id = $2',
      [remoteJid, user.id]
    );

    if (existingConvResult.rows.length > 0) {
      // Return existing conversation
      const existingConv = existingConvResult.rows[0];
      return res.json({
        // CORREÇÃO: Usar sempre o UUID real da conversa
        id: existingConv.id,
        user_id: existingConv.user_id,
        lead_id: existingConv.lead_id,
        channel_id: existingConv.channel_id,
        remote_jid: existingConv.remote_jid,
        status: existingConv.status || 'open',
        contact: {
          id: contact.id,
          name: contact.name,
          phone: contact.phone,
          email: contact.email,
          avatar_url: null,
        },
        channel: {
          id: channel.id,
          type: channel.type,
          name: channel.name,
          status: channel.status,
        },
        last_message: null,
        unread_count: 0,
        created_at: existingConv.created_at,
      });
    }

    // Try to find associated lead by phone/whatsapp or by contact's lead_id
    let associatedLeadId = contact.lead_id || null;
    if (!associatedLeadId && phone) {
      const leadResult = await dbQuery(
        `SELECT id FROM leads 
         WHERE user_id = $1 
         AND (phone = $2 OR whatsapp = $2 OR phone = $3 OR whatsapp = $3)
         LIMIT 1`,
        [user.id, phone, normalizePhoneToJid(phone)]
      );
      if (leadResult.rows.length > 0) {
        associatedLeadId = leadResult.rows[0].id;
      }
    }

    // Create new conversation
    const newConvResult = await dbQuery(
      `INSERT INTO conversations (user_id, lead_id, channel_id, remote_jid, status, metadata)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        user.id,
        associatedLeadId,
        channel.id,
        remoteJid,
        'open',
        JSON.stringify({
          contact_id: finalContactId,
          contact_name: contact.name,
          phone: phone || null,
          jid: remoteJid,
          is_group: false,
          channel_type: searchType
        })
      ]
    );

    const newConv = newConvResult.rows[0];

    // Disparar webhook para sistemas externos (n8n, Make, Zapier, etc.)
    webhookDispatcher.dispatchConversationCreated(user.id, {
      channelId: channel.id,
      conversationId: newConv.id,
      contactName: contact.name,
      contactPhone: phone || undefined,
    }).catch(err => console.warn('[Inbox] Webhook dispatch (conversation.created) failed:', err.message));

    res.status(201).json({
      // CORREÇÃO: Usar sempre o UUID real da conversa
      id: newConv.id,
      user_id: newConv.user_id,
      lead_id: newConv.lead_id,
      channel_id: newConv.channel_id,
      remote_jid: newConv.remote_jid,
      status: newConv.status,
      contact: {
        id: contact.id,
        name: contact.name,
        phone: contact.phone,
        email: contact.email,
        avatar_url: null,
      },
      channel: {
        id: channel.id,
        type: channel.type,
        name: channel.name,
        status: channel.status,
      },
      last_message: null,
      unread_count: 0,
      created_at: newConv.created_at,
    });
  } catch (error) {
    console.error('[Inbox] Error creating conversation:', error);
    next(error);
  }
});

// Get messages for a specific conversation from Evolution API or Database
/** Tira o HTML dos emails da lista de mensagens (marca html_lazy para o app o pedir à parte) */
function withoutEmailHtml(metadata: any) {
  if (!metadata || typeof metadata !== 'object' || !metadata.html_body) return metadata;
  const { html_body: _html, ...rest } = metadata;
  return { ...rest, html_lazy: true };
}

// HTML de um email (pedido pelo app quando a mensagem aparece no ecrã)
router.get('/messages/:messageId/html', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (!/^[0-9a-f-]{36}$/i.test(req.params.messageId)) return res.status(404).json({ error: 'Mensagem não encontrada' });
    const { query: dbQuery } = require('../database/connection');
    const r = await dbQuery(
      `SELECT m.metadata->>'html_body' AS html
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
        WHERE m.id = $1 AND (
          c.user_id = $2
          OR c.user_id IN (SELECT w.owner_id FROM team_members tm JOIN workspaces w ON w.id = tm.workspace_id
                           WHERE tm.user_id = $2 AND tm.status = 'active' AND tm.is_active = true)
          OR c.workspace_id IN (SELECT tm.workspace_id FROM team_members tm
                                WHERE tm.user_id = $2 AND tm.status = 'active' AND tm.is_active = true))
        LIMIT 1`,
      [req.params.messageId, user.id]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Mensagem não encontrada' });
    // O conteúdo de um email não muda: o app pode guardar
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.json({ html: r.rows[0].html || '' });
  } catch (error) {
    next(error);
  }
});

router.get('/conversations/:conversationIdOrJid/messages', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { conversationIdOrJid } = req.params;
    const { query: dbQuery } = require('../database/connection');

    // Resolve effective owner: team members access conversations via workspace membership.
    // effectiveUserId is the workspace owner's ID — used for channel/instance lookups.
    let effectiveUserId = user.id;
    const teamWsRow = await dbQuery(
      `SELECT w.owner_id FROM team_members tm
       JOIN workspaces w ON w.id = tm.workspace_id
       WHERE tm.user_id = $1 AND tm.status = 'active' AND tm.is_active = true
         AND w.owner_id != $1
       LIMIT 1`,
      [user.id]
    );
    if (teamWsRow.rows[0]) effectiveUserId = teamWsRow.rows[0].owner_id;

    // Determine the type of ID we received
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationIdOrJid);
    const isJid = conversationIdOrJid.includes('@');
    const isPhone = /^\d+$/.test(conversationIdOrJid);

    let remoteJid: string | null = null;
    let conversationId: string | null = null;
    
    console.log('[Inbox Messages] Looking for:', conversationIdOrJid, { isUUID, isJid, isPhone });

    // If it's a JID or phone, use it directly for Evolution API
    if (isJid) {
      remoteJid = conversationIdOrJid;
      // Also try to find the conversation in database
      try {
        const convResult = await dbQuery(
          'SELECT id FROM conversations WHERE remote_jid = $1 AND user_id = $2 LIMIT 1',
          [remoteJid, effectiveUserId]
        );
        if (convResult.rows.length > 0) {
          conversationId = convResult.rows[0].id;
        }
      } catch (e) {
        console.warn('[Inbox] Could not find conversation by remote_jid:', e);
      }
    } else if (isPhone) {
      remoteJid = normalizePhoneToJid(conversationIdOrJid);
    } else if (isUUID) {
      // Só conversas do próprio, do dono da equipa ou de um espaço de trabalho de que é membro
      const convResult = await dbQuery(
        `SELECT c.remote_jid FROM conversations c
         WHERE c.id = $1 AND (
           c.user_id = $2 OR c.user_id = $3 OR c.workspace_id IN (
             SELECT tm.workspace_id FROM team_members tm
             WHERE tm.user_id = $2 AND tm.status = 'active' AND tm.is_active = true))
         LIMIT 1`,
        [conversationIdOrJid, user.id, effectiveUserId]
      );
      if (convResult.rows.length === 0) {
        return res.status(404).json({ error: 'Conversa não encontrada' });
      }
      conversationId = conversationIdOrJid;
      remoteJid = convResult.rows[0].remote_jid;
    }

    // STEP 1: Try to fetch messages from local database first
    let localMessages: any[] = [];
    if (conversationId || remoteJid) {
      try {
        let msgSql: string;
        const msgParams: any[] = [];
        let paramIdx: number;

        if (conversationId) {
          // Access already verified — filter by conversation_id only (covers all senders)
          msgSql = `
            SELECT m.*, l.name as sender_name, l.avatar_url as sender_avatar
            FROM messages m
            LEFT JOIN leads l ON m.lead_id = l.id
            WHERE m.conversation_id = $1
          `;
          msgParams.push(conversationId);
          paramIdx = 2;
        } else {
          // No conversation_id: fall back to user_id + remote_jid metadata match
          msgSql = `
            SELECT m.*, l.name as sender_name, l.avatar_url as sender_avatar
            FROM messages m
            LEFT JOIN leads l ON m.lead_id = l.id
            WHERE m.user_id = $1
          `;
          msgParams.push(effectiveUserId);
          paramIdx = 2;
          if (remoteJid) {
            msgSql += ` AND (m.metadata->>'remote_jid' = $${paramIdx} OR m.metadata->>'remote_jid' LIKE $${paramIdx + 1})`;
            msgParams.push(remoteJid);
            msgParams.push(`%${extractPhoneFromJid(remoteJid)}%`);
            paramIdx += 2;
          }
        }

        // As mais recentes primeiro (o LIMIT corta as antigas) e devolvidas por ordem cronológica.
        // `before=<id da mensagem>` carrega as anteriores a essa (ao subir no chat).
        const beforeId = typeof req.query.before === 'string' && /^[0-9a-f-]{36}$/i.test(req.query.before)
          ? req.query.before : null;
        if (beforeId) {
          msgSql += ` AND (m.created_at, m.id) < (SELECT created_at, id FROM messages WHERE id = $${paramIdx})`;
          msgParams.push(beforeId);
          paramIdx++;
        }
        const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
        msgSql += ` ORDER BY m.created_at DESC, m.id DESC LIMIT $${paramIdx}`;
        msgParams.push(limit);

        const msgResult = await dbQuery(msgSql, msgParams);
        msgResult.rows.reverse();
        localMessages = msgResult.rows.map((msg: any) => ({
          id: msg.id,
          conversation_id: msg.conversation_id,
          direction: msg.direction,
          channel: msg.channel || 'whatsapp',
          content: msg.content,
          status: msg.status,
          created_at: msg.created_at,
          sent_at: msg.sent_at,
          delivered_at: msg.delivered_at,
          read_at: msg.read_at,
          media_url: msg.media_url,
          media_type: msg.media_type,
          metadata: withoutEmailHtml(msg.metadata),
          sender: msg.direction === 'out' ? {
            id: user.id,
            name: 'Você',
            avatar_url: null,
          } : {
            id: msg.lead_id,
            name: msg.sender_name || 'Contato',
            avatar_url: msg.sender_avatar,
          }
        }));
        console.log('[Inbox] Found', localMessages.length, 'messages in local database');
      } catch (dbErr) {
        console.warn('[Inbox] Database message fetch error:', dbErr);
      }
    }

    // If we have local messages, return them
    if (localMessages.length > 0) {
      return res.json(localMessages);
    }

    // STEP 2: If no local messages and we have a JID, try Evolution API
    if ((isJid || isPhone) && whatsappService.isReady() && remoteJid) {
      // Instância só aqui: abrir uma conversa já guardada não precisa dela
      const savedInstance = await getActiveWhatsAppInstance(effectiveUserId);
      const instanceId = savedInstance || getUserInstanceName(effectiveUserId);
      try {
        console.log('[Inbox] Fetching messages from Evolution API for:', remoteJid);

        const messagesResult = await whatsappService.fetchMessages(
          instanceId,
          remoteJid,
          req.query.limit ? Number(req.query.limit) : 100
        ) as any;

        // Handle different response formats from Evolution API
        const rawMessages = Array.isArray(messagesResult)
          ? messagesResult
          : messagesResult?.messages || [];

        // Transform Evolution API messages to our format
        const messages = rawMessages.map((msg: any) => {
          const messageContent =
            msg.message?.conversation ||
            msg.message?.extendedTextMessage?.text ||
            msg.message?.imageMessage?.caption ||
            msg.message?.videoMessage?.caption ||
            msg.message?.documentMessage?.caption ||
            (msg.message?.imageMessage ? '[Imagem]' : '') ||
            (msg.message?.videoMessage ? '[Vídeo]' : '') ||
            (msg.message?.audioMessage ? '[Áudio]' : '') ||
            (msg.message?.documentMessage ? '[Documento]' : '') ||
            (msg.message?.stickerMessage ? '[Sticker]' : '') ||
            (msg.message?.contactMessage ? '[Contato]' : '') ||
            (msg.message?.locationMessage ? '[Localização]' : '') ||
            '[Mensagem]';

          return {
            id: msg.key?.id || msg.id,
            direction: msg.key?.fromMe ? 'out' : 'in',
            channel: 'whatsapp',
            content: messageContent,
            status: msg.status || 'delivered',
            created_at: msg.messageTimestamp
              ? new Date(msg.messageTimestamp * 1000).toISOString()
              : new Date().toISOString(),
            media_url: msg.message?.imageMessage?.url ||
                      msg.message?.videoMessage?.url ||
                      msg.message?.audioMessage?.url ||
                      msg.message?.documentMessage?.url || null,
            media_type: msg.message?.imageMessage ? 'image' :
                       msg.message?.videoMessage ? 'video' :
                       msg.message?.audioMessage ? 'audio' :
                       msg.message?.documentMessage ? 'document' : null,
          };
        }).sort((a: any, b: any) =>
          new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
        );

        console.log(`[Inbox] Returning ${messages.length} messages from Evolution API`);
        return res.json(messages);
      } catch (evolutionError) {
        console.warn('[Inbox] Evolution API message fetch failed:', evolutionError);
        // Return empty since we already checked local database
        return res.json([]);
      }
    }

    // No messages found anywhere
    console.log('[Inbox] No messages found for:', conversationIdOrJid);
    res.json([]);
  } catch (error) {
    next(error);
  }
});

// Mark conversation as read
router.post('/conversations/:leadId/read', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const result = await inboxService.markAsRead(user.id, req.params.leadId);
    res.json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
});

// Send a message in a conversation
router.post('/conversations/:conversationIdOrJid/send', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    // Id da mensagem no app. Num reenvio da fila offline, se ela já foi gravada (a resposta
    // perdeu-se pelo caminho), devolve-se a mesma em vez de a enviar outra vez ao contacto.
    const clientId = typeof req.body.client_id === 'string' ? req.body.client_id.slice(0, 100) : null;
    if (clientId && req.body.queued === true) {
      const { query: dedupQuery } = require('../database/connection');
      const existing = await dedupQuery(
        `SELECT * FROM messages
         WHERE metadata->>'client_id' = $1
           AND (user_id = $2 OR metadata->>'sent_by' = $2::text)
           AND created_at > NOW() - INTERVAL '7 days'
         LIMIT 1`,
        [clientId, user.id]
      );
      if (existing.rows[0]) {
        return res.json(existing.rows[0]);
      }
    }

    // Enforce per-plan individual message limit
    const msgCheck = await checkMessageLimit(user.id, 'messages');
    if (!msgCheck.allowed) {
      return res.status(429).json({
        error: 'Limite de mensagens do plano atingido',
        limit: msgCheck.limit,
        current: msgCheck.current,
        upgrade: true,
      });
    }

    const { content, channel, media_url, media_type } = req.body;
    const replyToId = typeof req.body.reply_to === 'string' && /^[0-9a-f-]{36}$/i.test(req.body.reply_to) ? req.body.reply_to : null;
    const messageContent = content?.trim() || '';

    // Content is required only if no media is attached
    if (!messageContent && !media_url) {
      return res.status(400).json({ error: 'Content or media is required' });
    }

    const { conversationIdOrJid } = req.params;
    let messageChannel = channel || 'whatsapp';

    const { query: dbQuery } = require('../database/connection');

    // Resolve the team owner (for conversations belonging to the team workspace).
    // teamOwnerId is only used when the conversation is found under the owner's user_id.
    // For the member's OWN conversations, we always use user.id as the channel.
    let teamOwnerId: string | null = null;
    try {
      const sendTeamWs = await dbQuery(
        `SELECT w.owner_id FROM team_members tm
         JOIN workspaces w ON w.id = tm.workspace_id
         WHERE tm.user_id = $1 AND tm.status = 'active' AND tm.is_active = true
           AND w.owner_id != $1
         LIMIT 1`,
        [user.id]
      );
      if (sendTeamWs.rows[0]) teamOwnerId = sendTeamWs.rows[0].owner_id;
    } catch { /* workspace tables may not exist yet */ }

    // channelOwnerId is resolved per-conversation after the lookup below.
    // Default to own user until we know which workspace the conversation belongs to.
    let channelOwnerId = user.id;

    // Start with own instance; updated below once channelOwnerId is confirmed.
    let savedInstance = await getActiveWhatsAppInstance(user.id);
    let instanceId = savedInstance || getUserInstanceName(user.id);

    // Determine the type of ID we received
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationIdOrJid);
    const isJid = conversationIdOrJid.includes('@');
    const isPhone = /^\d+$/.test(conversationIdOrJid);

    let phone: string | null = null;
    let leadId: string | null = null;
    let remoteJid: string | null = null;
    let conversationId: string | null = null;
    let channelId: string | null = null;
    let channelCredentials: any = null;

    console.log('[Inbox Send] Processing:', conversationIdOrJid, { isUUID, isJid, isPhone, teamOwner: teamOwnerId });

    // If it's a JID, extract phone and use it directly
    if (isJid) {
      remoteJid = conversationIdOrJid;
      phone = extractPhoneFromJid(conversationIdOrJid);
      // Try to find associated conversation — own context first, then team context
      try {
        const ownersToCheck = [user.id, ...(teamOwnerId && teamOwnerId !== user.id ? [teamOwnerId] : [])];
        let convResult: any = { rows: [] };
        for (const ownerId of ownersToCheck) {
          convResult = await dbQuery(
            `SELECT c.id, c.lead_id, c.channel_id, c.user_id as conv_owner,
                    ch.type as channel_type, ch.credentials as channel_credentials
             FROM conversations c LEFT JOIN channels ch ON c.channel_id = ch.id
             WHERE c.remote_jid = $1 AND c.user_id = $2 LIMIT 1`,
            [remoteJid, ownerId]
          );
          if (convResult.rows.length > 0) { channelOwnerId = ownerId; break; }
        }
        if (convResult.rows.length > 0) {
          conversationId = convResult.rows[0].id;
          leadId = convResult.rows[0].lead_id;
          channelId = convResult.rows[0].channel_id;
          if (convResult.rows[0].channel_type) {
            messageChannel = convResult.rows[0].channel_type;
          }
          channelCredentials = convResult.rows[0].channel_credentials;
          // Safe-parse credentials
          if (channelCredentials && typeof channelCredentials === 'string') {
            try { channelCredentials = JSON.parse(channelCredentials); } catch (e) { /* ignore */ }
          }
        }
      } catch (e) {
        console.warn('[Inbox] Could not find conversation by remote_jid:', e);
      }
    } else if (isPhone) {
      phone = conversationIdOrJid;
      remoteJid = normalizePhoneToJid(phone);
    } else if (isUUID) {
      // Could be a conversation ID or a lead ID
      // Try conversation — own context first, then team context
      try {
        const ownersToCheck = [user.id, ...(teamOwnerId && teamOwnerId !== user.id ? [teamOwnerId] : [])];
        let convResult: any = { rows: [] };
        for (const ownerId of ownersToCheck) {
          convResult = await dbQuery(
            `SELECT c.*, l.phone as lead_phone, l.whatsapp as lead_whatsapp,
                    ch.type as channel_type, ch.credentials as channel_credentials
             FROM conversations c
             LEFT JOIN leads l ON c.lead_id = l.id
             LEFT JOIN channels ch ON c.channel_id = ch.id
             WHERE c.id = $1 AND c.user_id = $2 LIMIT 1`,
            [conversationIdOrJid, ownerId]
          );
          if (convResult.rows.length > 0) { channelOwnerId = ownerId; break; }
        }
        if (convResult.rows.length > 0) {
          conversationId = convResult.rows[0].id;
          leadId = convResult.rows[0].lead_id;
          remoteJid = convResult.rows[0].remote_jid;
          channelId = convResult.rows[0].channel_id;
          phone = convResult.rows[0].lead_phone || convResult.rows[0].lead_whatsapp || extractPhoneFromJid(remoteJid || '');
          // Auto-detect channel type from conversation's channel
          if (convResult.rows[0].channel_type) {
            messageChannel = convResult.rows[0].channel_type;
          }
          channelCredentials = convResult.rows[0].channel_credentials;
          // Safe-parse credentials
          if (channelCredentials && typeof channelCredentials === 'string') {
            try { channelCredentials = JSON.parse(channelCredentials); } catch (e) { /* ignore */ }
          }
          console.log('[Inbox Send] Found conversation:', conversationId, 'channel_type:', messageChannel, 'lead:', leadId, 'phone:', phone, 'hasCredentials:', !!channelCredentials, 'channelOwner:', channelOwnerId, 'convInstance:', channelCredentials?.instance_id || channelCredentials?.instance_name || null);
        }
      } catch (e) {
        console.warn('[Inbox] Error finding conversation by ID:', e);
      }

      // If not a conversation, try as lead ID
      if (!conversationId) {
        try {
          const leadResult = await dbQuery('SELECT * FROM leads WHERE id = $1 AND user_id = $2', [conversationIdOrJid, channelOwnerId]);
          const lead = leadResult.rows[0];
          if (lead) {
            phone = lead.whatsapp || lead.phone;
            leadId = lead.id;
            remoteJid = phone ? normalizePhoneToJid(phone) : null;
            console.log('[Inbox Send] Found lead:', leadId, 'phone:', phone);
          }
        } catch (e) {
          console.warn('[Inbox] Error finding lead by ID:', e);
        }
      }
    }

    // Re-resolve WhatsApp instance now that we know which workspace the conversation belongs to
    if (channelOwnerId !== user.id) {
      const ownerInstance = await getActiveWhatsAppInstance(channelOwnerId);
      if (ownerInstance) {
        savedInstance = ownerInstance;
        instanceId = ownerInstance;
      } else {
        instanceId = getUserInstanceName(channelOwnerId);
      }
    }

    // Try to find associated lead if we have a phone
    if (!leadId && phone) {
      const normalizedPhone = normalizePhoneForMatch(phone);
      if (normalizedPhone.length >= 8) {
        try {
          const leadResult = await dbQuery(
            `SELECT * FROM leads WHERE user_id = $1 AND (
              REPLACE(REPLACE(REPLACE(phone, '+', ''), '-', ''), ' ', '') LIKE $2
              OR REPLACE(REPLACE(REPLACE(whatsapp, '+', ''), '-', ''), ' ', '') LIKE $2
            ) LIMIT 1`,
            [user.id, `%${normalizedPhone}`]
          );
          if (leadResult.rows.length > 0) {
            leadId = leadResult.rows[0].id;
            console.log('[Inbox Send] Found lead for phone:', phone, '-> leadId:', leadId);
          }
        } catch (e) {
          console.warn('[Inbox] Error finding lead by phone:', e);
        }
      }
    }

    // If we still don't have channel credentials and have a channel_id, fetch them
    if (!channelCredentials && channelId) {
      try {
        const chResult = await dbQuery('SELECT credentials, type FROM channels WHERE id = $1', [channelId]);
        if (chResult.rows.length > 0) {
          channelCredentials = chResult.rows[0].credentials;
          if (!channel) messageChannel = chResult.rows[0].type;
        }
      } catch (e) {
        console.warn('[Inbox] Error fetching channel credentials:', e);
      }
    }

    // Fallback: auto-detect the owner's best active channel when:
    //   a) conversation has no linked channel_id, OR
    //   b) messageChannel is 'whatsapp' but there is no active Evolution API instance
    //      (e.g. the owner only has a whatsapp_cloud channel — getActiveWhatsAppInstance
    //      returns null so instanceId is just a bogus fallback name → connect timeout).
    // getActiveWhatsAppChannel checks both 'whatsapp' and 'whatsapp_cloud'.
    const needsChannelFallback = !channelId || (messageChannel === 'whatsapp' && !savedInstance);
    if (needsChannelFallback) {
      try {
        const fallbackChannel = await getActiveWhatsAppChannel(channelOwnerId);
        if (fallbackChannel) {
          channelId = fallbackChannel.id;
          messageChannel = fallbackChannel.type;
          channelCredentials = fallbackChannel.credentials;
          // For Evolution API channels, also update instanceId from credentials
          if (fallbackChannel.type === 'whatsapp') {
            const creds = fallbackChannel.credentials;
            const fbInstanceId = creds?.instance_id || creds?.instance_name;
            if (fbInstanceId) { savedInstance = fbInstanceId; instanceId = fbInstanceId; }
          }
          console.log('[Inbox Send] Fallback channel resolved:', fallbackChannel.type, fallbackChannel.id, 'for owner:', channelOwnerId);
        } else {
          console.warn('[Inbox Send] No active channel found for owner:', channelOwnerId);
        }
      } catch (e) {
        console.warn('[Inbox] Error resolving fallback channel:', e);
      }
    }

    // Safe-parse credentials se vier como string (proteção contra double-stringify)
    if (channelCredentials && typeof channelCredentials === 'string') {
      try {
        channelCredentials = JSON.parse(channelCredentials);
      } catch (e) {
        console.warn('[Inbox] Failed to parse channel credentials string:', e);
      }
    }

    // Always prefer the instance_id baked into the conversation's linked channel credentials.
    // getActiveWhatsAppInstance may pick a DIFFERENT channel if the user has multiple WhatsApp
    // channels. The AI assistant reads credentials directly from the channel record — match that.
    // Run AFTER all credential resolution (JOIN → DB fetch → fallback → safe-parse).
    if (messageChannel === 'whatsapp') {
      const convInstance = channelCredentials?.instance_id || channelCredentials?.instance_name;
      if (convInstance) {
        savedInstance = convInstance;
        instanceId = convInstance;
        console.log('[Inbox Send] instanceId pinned from channel credentials:', instanceId);
      }
    }

    // For @lid JIDs, we need to send using the remoteJid directly
    const isLidFormat = remoteJid?.endsWith('@lid');
    const isGroupFormat = remoteJid?.endsWith('@g.us');

    console.log('[Inbox Send] Channel type detected:', messageChannel, 'channelId:', channelId);

    // Resposta a uma mensagem: a citação vai para o WhatsApp e fica no balão
    let quotedRow: any = null;
    if (replyToId) {
      const qr = await dbQuery(
        `SELECT id, external_id, direction, content, media_type FROM messages WHERE id = $1 AND user_id = ANY($2::uuid[]) LIMIT 1`,
        [replyToId, [user.id, channelOwnerId]]
      ).catch(() => ({ rows: [] as any[] }));
      quotedRow = qr.rows[0] || null;
    }
    const quotedMeta = quotedRow ? quotedFromRow(quotedRow) : null;
    const evolutionQuoted = quotedRow?.external_id && remoteJid
      ? { key: { id: quotedRow.external_id, remoteJid, fromMe: quotedRow.direction === 'out' }, message: { conversation: quotedMeta!.content } }
      : undefined;

    // Send via the appropriate channel
    let externalResult: any = null;

    if (messageChannel === 'whatsapp' && (phone || remoteJid)) {
      // ===== WHATSAPP (Evolution API) SENDING =====
      if (!phone && !remoteJid) {
        return res.status(400).json({ error: 'No phone number available' });
      }
      try {
        console.log('[Inbox] Sending WhatsApp message via Evolution:', { instanceId, phone, remoteJid, isLidFormat, isGroupFormat });

        const numberToSend = isLidFormat || isGroupFormat ? remoteJid : phone;

        if (media_url && media_type) {
          externalResult = await whatsappService.sendMedia({
            instanceId,
            number: numberToSend!,
            mediaUrl: media_url,
            mediaType: media_type,
            caption: messageContent || undefined,
            quoted: evolutionQuoted,
          });
        } else {
          externalResult = await whatsappService.sendMessage({
            instanceId,
            number: numberToSend!,
            text: messageContent,
            quoted: evolutionQuoted,
          });
        }
      } catch (whatsappError: any) {
        console.error('[Inbox] WhatsApp send error:', whatsappError);
        // If Evolution API says the instance does not exist, mark the channel as error in DB
        const errMsg: string = whatsappError?.message || '';
        const isInstanceNotFound = errMsg.includes('does not exist') || errMsg.includes('Not Found') || errMsg === 'Not Found';
        if (isInstanceNotFound && channelId) {
          try {
            const { query: dbQ } = require('../database/connection');
            await dbQ(
              `UPDATE channels SET status = 'error', updated_at = NOW() WHERE id = $1`,
              [channelId]
            );
            console.warn(`[Inbox] Marked channel ${channelId} as error because instance "${instanceId}" does not exist in Evolution API`);
          } catch (dbErr) {
            console.error('[Inbox] Failed to update channel status:', dbErr);
          }
          return res.status(503).json({ error: `WhatsApp instance "${instanceId}" does not exist. Please reconnect your WhatsApp channel.` });
        }
        return res.status(500).json({ error: 'Failed to send WhatsApp message' });
      }

    } else if (messageChannel === 'whatsapp_cloud' && (phone || remoteJid)) {
      // ===== WHATSAPP CLOUD (Graph API) SENDING =====
      // Janela de 24 horas: fora dela a Meta aceita o pedido mas não entrega (131047). Só modelos.
      const serviceWindow = conversationId ? await conversationWindow(conversationId) : null;
      if (!serviceWindow || (serviceWindow.applies && !serviceWindow.open)) {
        return res.status(422).json({ error: WINDOW_CLOSED_MESSAGE, code: 'WINDOW_CLOSED' });
      }
      // O wa_id da conversa primeiro: o telefone do lead pode estar sem indicativo
      const recipientPhone = cloudRecipient(remoteJid, phone);
      try {
        console.log('[Inbox] Sending WhatsApp Cloud message:', { phoneNumberId: channelCredentials?.phone_number_id, recipientPhone, media_type });
        if (media_url) {
          const sent = await sendCloudMedia(channelCredentials, recipientPhone, {
            kind: cloudMediaKind(media_type),
            url: media_url,
            caption: messageContent,
          });
          externalResult = sent.result;
        } else {
          externalResult = await sendCloudText(channelCredentials, recipientPhone, messageContent, quotedRow?.external_id || null);
        }
        console.log('[Inbox] WhatsApp Cloud send result:', externalResult);
      } catch (whatsappCloudError: any) {
        console.error('[Inbox] WhatsApp Cloud send error:', whatsappCloudError?.message);
        const message = whatsappCloudError instanceof CloudSendError ? whatsappCloudError.message : 'Não foi possível enviar pelo WhatsApp. Tente de novo.';
        return res.status(422).json({ error: message, details: whatsappCloudError?.metaMessage });
      }

    } else if ((messageChannel === 'instagram' || messageChannel === 'facebook') && isCommentJid(remoteJid)) {
      // ===== RESPOSTA A UM COMENTÁRIO: mensagem privada ao comentário (API oficial da Meta) =====
      if (media_url) {
        return res.status(400).json({ error: 'Numa resposta a um comentário só se pode enviar texto' });
      }
      if (!conversationId) {
        return res.status(404).json({ error: 'Conversa não encontrada' });
      }
      try {
        externalResult = await commentAutomationService.replyFromInbox(conversationId, channelCredentials, messageContent);
      } catch (commentErr: any) {
        return res.status(422).json({ error: commentErr?.message || 'Não foi possível responder ao comentário' });
      }

    } else if (messageChannel === 'instagram' || messageChannel === 'facebook') {
      // ===== INSTAGRAM / FACEBOOK SENDING via Graph API =====
      const recipientId = remoteJid; // Instagram/Facebook uses PSID or IGSID as remote_jid
      if (!recipientId) {
        return res.status(400).json({ error: 'No recipient ID available for Instagram/Facebook' });
      }

      // Preferir page_access_token (mais confiável para Instagram/Facebook)
      const accessToken = channelCredentials?.page_access_token || channelCredentials?.access_token;
      if (!accessToken) {
        console.error('[Inbox] No access token for Instagram/Facebook channel:', channelId);
        console.error('[Inbox] Credentials available:', Object.keys(channelCredentials || {}));
        return res.status(500).json({ error: 'Canal Instagram/Facebook sem token configurado. Reconecte o canal.' });
      }

      console.log('[Inbox] Using token type:', channelCredentials?.page_access_token ? 'page_access_token' : 'access_token');
      console.log('[Inbox] Credentials keys:', Object.keys(channelCredentials || {}));

      try {
        // Resolver page_id - necessário para System User tokens (EAF)
        let pageId = channelCredentials?.page_id;

        // Se page_id não existe nas credenciais, buscar dinamicamente via Graph API
        // (o token do login do Instagram não tem página: envia em nome da própria conta)
        if (!pageId && !isInstagramLoginToken(accessToken)) {
          console.log('[Inbox] page_id não encontrado nas credenciais, buscando via Graph API...');
          try {
            const pagesResponse = await fetch(
              `https://graph.facebook.com/v21.0/me/accounts?fields=id,name&access_token=${accessToken}`
            );
            const pagesData = await pagesResponse.json();

            if (pagesData.data && pagesData.data.length > 0) {
              pageId = pagesData.data[0].id;
              console.log('[Inbox] page_id encontrado via /me/accounts:', pageId);

              // Salvar page_id nas credenciais para não precisar buscar novamente
              if (channelId) {
                const updatedCreds = { ...channelCredentials, page_id: pageId };
                await dbQuery(
                  'UPDATE channels SET credentials = $1 WHERE id = $2',
                  [JSON.stringify(encryptCredentials(updatedCreds)), channelId]
                );
                console.log('[Inbox] page_id salvo nas credenciais do canal');
              }
            } else {
              // Tentar via /me?fields=business para System User tokens
              const bizResponse = await fetch(
                `https://graph.facebook.com/v21.0/me?fields=id,name,business&access_token=${accessToken}`
              );
              const bizData = await bizResponse.json();
              const businessId = bizData?.business?.id;

              if (businessId) {
                const bizPagesResponse = await fetch(
                  `https://graph.facebook.com/v21.0/${businessId}/owned_pages?fields=id,name&access_token=${accessToken}`
                );
                const bizPagesData = await bizPagesResponse.json();
                if (bizPagesData.data && bizPagesData.data.length > 0) {
                  pageId = bizPagesData.data[0].id;
                  console.log('[Inbox] page_id encontrado via business/owned_pages:', pageId);

                  // Salvar
                  if (channelId) {
                    const updatedCreds = { ...channelCredentials, page_id: pageId };
                    await dbQuery(
                      'UPDATE channels SET credentials = $1 WHERE id = $2',
                      [JSON.stringify(encryptCredentials(updatedCreds)), channelId]
                    );
                  }
                }
              }
            }
          } catch (pageErr) {
            console.warn('[Inbox] Erro ao buscar page_id dinamicamente:', pageErr);
          }
        }

        // Construir URL da Graph API (graph.instagram.com para tokens do login do Instagram)
        const graphApiUrl = metaMessagesUrl(accessToken, pageId);

        console.log('[Inbox] Graph API URL:', graphApiUrl, pageId ? `(page_id: ${pageId})` : '(fallback /me)');

        if (media_url && media_type) {
          // Send media via Graph API
          let attachmentType = 'file';
          if (media_type === 'image' || media_type?.startsWith('image')) attachmentType = 'image';
          else if (media_type === 'video' || media_type?.startsWith('video')) attachmentType = 'video';
          else if (media_type === 'audio' || media_type?.startsWith('audio')) attachmentType = 'audio';

          // Send media attachment
          const mediaPayload: any = {
            recipient: { id: recipientId },
            message: {
              attachment: {
                type: attachmentType,
                payload: { url: media_url, is_reusable: true }
              }
            }
          };

          console.log('[Inbox] Sending Instagram/Facebook media:', { recipientId, attachmentType, media_url });
          const mediaResponse = await fetch(`${graphApiUrl}?access_token=${accessToken}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(mediaPayload)
          });
          const mediaResult = await mediaResponse.json();

          if (!mediaResponse.ok) {
            console.error('[Inbox] Instagram/Facebook media send error:', mediaResult);
            return res.status(500).json({ error: 'Failed to send media via Instagram/Facebook', details: mediaResult?.error?.message });
          }

          externalResult = mediaResult;

          // If there's also a text caption, send it as a separate text message
          if (messageContent) {
            const textPayload = {
              recipient: { id: recipientId },
              message: { text: messageContent }
            };
            await fetch(`${graphApiUrl}?access_token=${accessToken}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(textPayload)
            });
          }
        } else {
          // Send text only
          const textPayload = {
            recipient: { id: recipientId },
            message: { text: messageContent }
          };

          console.log('[Inbox] Sending Instagram/Facebook text:', { recipientId, text: messageContent.substring(0, 50) });
          const textResponse = await fetch(`${graphApiUrl}?access_token=${accessToken}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(textPayload)
          });
          const textResult = await textResponse.json();

          if (!textResponse.ok) {
            console.error('[Inbox] Instagram/Facebook text send error:', textResult);
            return res.status(500).json({ error: 'Failed to send message via Instagram/Facebook', details: textResult?.error?.message });
          }

          externalResult = textResult;
        }

        console.log('[Inbox] Instagram/Facebook message sent:', externalResult);
      } catch (igError: any) {
        console.error('[Inbox] Instagram/Facebook send error:', igError);
        return res.status(500).json({
          error: 'Erro ao enviar mensagem via Instagram/Facebook',
          details: igError?.message || String(igError)
        });
      }

    } else if (messageChannel === 'telegram') {
      // ===== TELEGRAM SENDING via Bot API =====
      const chatId = remoteJid; // Telegram uses chat_id as remote_jid
      if (!chatId) {
        return res.status(400).json({ error: 'No chat ID available for Telegram' });
      }

      const botToken = channelCredentials?.bot_token || channelCredentials?.token;
      if (!botToken) {
        console.error('[Inbox] No bot token for Telegram channel:', channelId);
        return res.status(500).json({ error: 'Telegram channel not properly configured (missing bot_token)' });
      }

      try {
        const telegramApiUrl = `https://api.telegram.org/bot${botToken}`;

        if (media_url && media_type) {
          // Send media via Telegram Bot API
          let method = 'sendDocument';
          let mediaField = 'document';

          if (media_type === 'image' || media_type?.startsWith('image')) {
            method = 'sendPhoto';
            mediaField = 'photo';
          } else if (media_type === 'video' || media_type?.startsWith('video')) {
            method = 'sendVideo';
            mediaField = 'video';
          } else if (media_type === 'audio' || media_type?.startsWith('audio')) {
            method = 'sendAudio';
            mediaField = 'audio';
          }

          const mediaPayload: any = {
            chat_id: chatId,
            [mediaField]: media_url,
          };
          if (messageContent) {
            mediaPayload.caption = messageContent;
          }

          console.log('[Inbox] Sending Telegram media:', { chatId, method, media_url });
          const mediaResponse = await fetch(`${telegramApiUrl}/${method}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(mediaPayload)
          });
          const mediaResult = await mediaResponse.json();

          if (!mediaResult.ok) {
            console.error('[Inbox] Telegram media send error:', mediaResult);
            return res.status(500).json({ error: 'Failed to send media via Telegram', details: mediaResult?.description });
          }

          externalResult = mediaResult.result;
        } else {
          // Send text only
          const textPayload = {
            chat_id: chatId,
            text: messageContent,
          };

          console.log('[Inbox] Sending Telegram text:', { chatId, text: messageContent.substring(0, 50) });
          const textResponse = await fetch(`${telegramApiUrl}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(textPayload)
          });
          const textResult = await textResponse.json();

          if (!textResult.ok) {
            console.error('[Inbox] Telegram text send error:', textResult);
            return res.status(500).json({ error: 'Failed to send message via Telegram', details: textResult?.description });
          }

          externalResult = textResult.result;
        }

        console.log('[Inbox] Telegram message sent:', externalResult?.message_id);
      } catch (tgError) {
        console.error('[Inbox] Telegram send error:', tgError);
        return res.status(500).json({ error: 'Failed to send Telegram message' });
      }
    } else if (messageChannel === 'twilio_sms') {
      // Send via Twilio SMS
      try {
        if (!phone) {
          return res.status(400).json({ error: 'Phone number is required for SMS' });
        }

        // Buscar canal SMS ativo do usuário
        const smsChannels = await channelsService.findByType('twilio_sms', user.id);
        const activeSMSChannel = smsChannels.find((ch: any) => ch.status === 'active');

        if (!activeSMSChannel) {
          return res.status(400).json({ 
            error: 'No active Twilio SMS channel found. Please configure a Twilio SMS channel first.' 
          });
        }

        // Extrair credenciais do canal
        const { accountSid, authToken, phoneNumber } = activeSMSChannel.credentials || {};
        
        if (!accountSid || !authToken || !phoneNumber) {
          return res.status(400).json({ 
            error: 'Twilio SMS channel credentials are incomplete' 
          });
        }

        // Instanciar serviço Twilio com credenciais do usuário
        const userTwilioService = new TwilioSMSService({
          accountSid,
          authToken,
          phoneNumber
        });

        console.log('[Inbox] Sending SMS via Twilio:', { phone, hasMedia: !!media_url, channel: activeSMSChannel.id });

        // Send SMS or MMS based on whether media is present
        if (media_url) {
          // Send MMS with media
          externalResult = await userTwilioService.sendMMS(
            phone,
            messageContent || '',
            media_url
          );
          console.log('[Inbox] MMS sent via Twilio:', externalResult?.sid);
        } else {
          // Send regular SMS text message
          if (!messageContent) {
            return res.status(400).json({ error: 'Message content is required for SMS' });
          }
          externalResult = await userTwilioService.sendSMS(phone, messageContent);
          console.log('[Inbox] SMS sent via Twilio:', externalResult?.sid);
        }

        // Check if send was successful
        if (!externalResult || externalResult.error || externalResult.status === 'failed') {
          console.error('[Inbox] Twilio send failed:', externalResult);
          return res.status(500).json({ 
            error: 'Failed to send SMS via Twilio',
            details: externalResult?.error || 'Unknown error'
          });
        }

      } catch (twilioError: any) {
        console.error('[Inbox] Twilio send error:', twilioError);
        return res.status(500).json({ 
          error: 'Failed to send SMS via Twilio',
          details: twilioError.message || 'Unknown error'
        });
      }
    } else if (messageChannel === 'email') {
      // Send email reply via SMTP
      const recipientEmail = remoteJid;
      if (!recipientEmail || !recipientEmail.includes('@')) {
        return res.status(400).json({ error: 'Endereço de email do destinatário não encontrado para esta conversa' });
      }

      // Resolve SMTP from channel credentials → system env vars
      let smtpSettings: any = null;
      if (channelCredentials?.smtp?.host) {
        smtpSettings = {
          host: channelCredentials.smtp.host,
          port: channelCredentials.smtp.port || 587,
          secure: channelCredentials.smtp.secure || false,
          user: channelCredentials.smtp.auth?.user || channelCredentials.email,
          pass: channelCredentials.smtp.auth?.pass || channelCredentials.password,
          fromEmail: channelCredentials.email,
          fromName: channelCredentials.from_name || '',
        };
      } else if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
        smtpSettings = {
          host: process.env.SMTP_HOST,
          port: parseInt(process.env.SMTP_PORT || '587'),
          secure: process.env.SMTP_PORT === '465',
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
          fromEmail: process.env.SMTP_USER,
          fromName: '',
        };
      }

      if (!smtpSettings) {
        return res.status(400).json({ error: 'SMTP não configurado para este canal de email. Verifique as configurações do canal.' });
      }

      // Use original email subject for reply threading (Re: Subject)
      let emailSubject = 'Re: LeadsFlow';
      try {
        const subjectQuery = await dbQuery(
          `SELECT metadata->>'subject' as subject FROM messages
           WHERE conversation_id = $1 AND direction = 'in' AND channel = 'email'
           AND metadata->>'subject' IS NOT NULL
           ORDER BY created_at ASC LIMIT 1`,
          [conversationId]
        );
        if (subjectQuery.rows[0]?.subject) {
          const orig = subjectQuery.rows[0].subject;
          emailSubject = orig.startsWith('Re:') ? orig : `Re: ${orig}`;
        }
      } catch { /* use default subject */ }

      try {
        const safeText = messageContent || '';
        let htmlBody = safeText
          ? `<div style="font-family:sans-serif;white-space:pre-wrap;">${safeText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>`
          : '';

        // Include attachment if one was uploaded to storage
        const emailAttachments: any[] = [];
        if (media_url) {
          const attachName = media_url.split('/').pop() || 'attachment';
          emailAttachments.push({ filename: attachName, path: media_url, contentType: media_type || undefined });
          if (!safeText) htmlBody = `<p><em>Arquivo: ${attachName}</em></p>`;
        }

        await emailService.sendEmailWithSettings({
          to: recipientEmail,
          subject: emailSubject,
          text: safeText,
          html: htmlBody,
          attachments: emailAttachments.length > 0 ? emailAttachments : undefined,
        }, smtpSettings);
        externalResult = { email_sent: true, to: recipientEmail, subject: emailSubject };
        console.log('[Inbox] Email sent to:', recipientEmail, 'subject:', emailSubject);
      } catch (emailErr: any) {
        console.error('[Inbox] Email send error:', emailErr.message);
        return res.status(500).json({ error: 'Falha ao enviar email', details: emailErr.message });
      }

    } else if (!messageChannel || messageChannel === 'whatsapp') {
      // Fallback: WhatsApp without phone/remoteJid
      if (!phone && !remoteJid) {
        return res.status(400).json({ error: 'No phone number available' });
      }
    }

    // ALWAYS store message in database (for history tracking)
    let message = null;
    const finalRemoteJid = remoteJid || normalizePhoneToJid(phone || '');

    try {
      // If we don't have a conversation yet, find or create one (using resolved channel owner)
      if (!conversationId) {
        const activeChannel = await getActiveWhatsAppChannel(channelOwnerId);
        if (activeChannel) {
          const conversation = await conversationsService.findOrCreate(
            channelOwnerId,
            activeChannel.id,
            finalRemoteJid,
            leadId || undefined,
            {
              contact_name: leadId ? 'Lead' : phone,
              phone: phone,
            }
          );
          conversationId = conversation.id;
          console.log('[Inbox] Conversation found/created:', conversationId);
        }
      }

      // Store message under channelOwnerId so it appears in the correct workspace feed.
      // If the member is responding to a team conversation, channelOwnerId = teamOwner.
      // If sending to their own contacts, channelOwnerId = user.id (member's own workspace).
      message = await messagesService.create({
        conversation_id: conversationId,
        lead_id: leadId,
        direction: 'out',
        channel: messageChannel,
        content: messageContent || (media_type ? `[${media_type}]` : ''),
        // WhatsApp oficial: o 200 da Meta só quer dizer "aceite"; enviada/entregue/lida/falhou vêm do webhook
        status: messageChannel === 'whatsapp_cloud' ? 'pending' : 'sent',
        sent_at: messageChannel === 'whatsapp_cloud' ? undefined : new Date().toISOString(),
        external_id: externalResult?.key?.id || externalResult?.messages?.[0]?.id || externalResult?.message_id || externalResult?.message_id?.toString() || null,
        media_url: media_url || null,
        media_type: media_type || null,
        metadata: {
          external_result: externalResult,
          remote_jid: finalRemoteJid,
          phone: phone,
          channel_type: messageChannel,
          sent_by: user.id !== channelOwnerId ? user.id : undefined,
          client_id: clientId || undefined,
          quoted: quotedMeta || undefined,
        },
      }, channelOwnerId);
      console.log('[Inbox] Message saved to database:', message.id, 'conversation:', conversationId);
      // Estados da Meta que chegaram antes de a mensagem estar gravada
      if (messageChannel === 'whatsapp_cloud' && message?.external_id) void drainBufferedStatuses(message.external_id).catch(() => {});

      // Update lead's last_contact_at if we have a lead
      if (leadId) {
        await dbQuery('UPDATE leads SET last_contact_at = NOW() WHERE id = $1', [leadId]);
      }

      // Emit WebSocket event so all connected tabs/clients update in real-time
      try {
        const wsService = getWebSocketService();
        if (wsService && conversationId) {
          // Emit to the conversation's owner so their feed updates
          wsService.emitNewMessage(channelOwnerId, { conversationId, message });
          // Also emit to the member who sent (if different)
          if (user.id !== channelOwnerId) {
            wsService.emitNewMessage(user.id, { conversationId, message });
          }
          console.log('[Inbox] WebSocket emitted for outgoing message:', message.id);
        }
      } catch (wsErr) {
        console.warn('[Inbox] WebSocket emit failed (non-critical):', wsErr);
      }

      // Disparar webhook para sistemas externos (n8n, Make, Zapier, etc.)
      if (message && conversationId && channelId) {
        webhookDispatcher.dispatchMessageSent(user.id, {
          channelId,
          channelType: messageChannel,
          conversationId,
          messageId: message.id,
          content: messageContent || (media_type ? `[${media_type}]` : ''),
          contactPhone: phone || undefined,
        }).catch(err => console.warn('[Inbox] Webhook dispatch (message.sent) failed:', err.message));
      }
    } catch (dbError) {
      console.warn('[Inbox] Failed to save message to database:', dbError);
    }

    // Return the message directly (not wrapped in success object) for frontend compatibility
    res.json(message || {
      id: externalResult?.key?.id || externalResult?.message_id || `msg_${Date.now()}`,
      direction: 'out',
      channel: messageChannel,
      content: messageContent || (media_type ? `[${media_type}]` : ''),
      status: 'sent',
      created_at: new Date().toISOString(),
      media_url: media_url || null,
      media_type: media_type || null,
    });
  } catch (error) {
    next(error);
  }
});

// ✅ Delete a conversation and its messages
router.delete('/conversations/:conversationId', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const { query: dbQuery } = require('../database/connection');
    const { conversationId } = req.params;

    // Verificar se a conversa pertence ao usuário
    const conv = await dbQuery(
      'SELECT id FROM conversations WHERE id = $1 AND user_id = $2',
      [conversationId, user.id]
    );

    if (conv.rows.length === 0) {
      return res.status(404).json({ error: 'Conversa não encontrada' });
    }

    // Deletar mensagens da conversa primeiro (FK constraint)
    await dbQuery(
      'DELETE FROM messages WHERE conversation_id = $1 AND user_id = $2',
      [conversationId, user.id]
    );

    // Deletar a conversa
    await dbQuery(
      'DELETE FROM conversations WHERE id = $1 AND user_id = $2',
      [conversationId, user.id]
    );

    console.log('[Inbox] Conversa deletada:', conversationId);
    res.json({ success: true, message: 'Conversa deletada com sucesso' });
  } catch (error) {
    console.error('[Inbox] Erro ao deletar conversa:', error);
    next(error);
  }
});

// Clear messages (keep conversation, delete messages only)
router.delete('/conversations/:conversationId/messages', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const { query: dbQuery } = require('../database/connection');
    const { conversationId } = req.params;

    const conv = await dbQuery(
      'SELECT id FROM conversations WHERE id = $1 AND user_id = $2',
      [conversationId, user.id]
    );
    if (conv.rows.length === 0) {
      return res.status(404).json({ error: 'Conversa não encontrada' });
    }

    await dbQuery(
      'DELETE FROM messages WHERE conversation_id = $1',
      [conversationId]
    );

    await dbQuery(
      `UPDATE conversations SET unread_count = 0 WHERE id = $1`,
      [conversationId]
    );

    console.log('[Inbox] Mensagens limpas:', conversationId);
    res.json({ success: true, message: 'Mensagens limpas com sucesso' });
  } catch (error) {
    console.error('[Inbox] Erro ao limpar mensagens:', error);
    next(error);
  }
});

// Delete a single message
router.delete('/conversations/:conversationId/messages/:messageId', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const { query: dbQuery } = require('../database/connection');
    const { conversationId, messageId } = req.params;

    // Verify conversation belongs to user
    const conv = await dbQuery(
      'SELECT id FROM conversations WHERE id = $1 AND user_id = $2',
      [conversationId, user.id]
    );
    if (conv.rows.length === 0) {
      return res.status(404).json({ error: 'Conversa não encontrada' });
    }

    // Delete the message (user_id check ensures ownership)
    const result = await dbQuery(
      'DELETE FROM messages WHERE id = $1 AND conversation_id = $2 RETURNING id',
      [messageId, conversationId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Mensagem não encontrada' });
    }

    console.log('[Inbox] Mensagem deletada:', messageId);
    res.json({ success: true, messageId });
  } catch (error) {
    console.error('[Inbox] Erro ao deletar mensagem:', error);
    next(error);
  }
});

// Get unread count
router.get('/unread-count', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    // Usar apenas contagem do banco de dados local para consistência
    // A contagem do Evolution API pode estar dessincronizada com o app
    const count = await inboxService.getUnreadCount(user.id);
    res.json({ count });
  } catch (error) {
    next(error);
  }
});

// ✅ Send Audio (Voice Message) - supports WhatsApp, Instagram, Telegram
router.post('/conversations/:conversationIdOrJid/send-audio', upload.single('audio'), async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const { conversationIdOrJid } = req.params;
    const { query: dbQuery } = require('../database/connection');

    console.log('[Inbox Audio] Processing audio for:', conversationIdOrJid);
    console.log('[Inbox Audio] File received:', req.file ? { name: req.file.originalname, size: req.file.size, type: req.file.mimetype } : 'No file');

    // Detect channel type from conversation
    const isJid = conversationIdOrJid.includes('@');
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationIdOrJid);
    let remoteJid = isJid ? conversationIdOrJid : null;
    let phone = '';
    let channelType = 'whatsapp';
    let channelCredentials: any = null;
    let conversationId: string | null = null;
    let channelId: string | null = null;

    if (isJid) {
      phone = conversationIdOrJid.replace('@s.whatsapp.net', '').replace('@lid', '').replace('@g.us', '');
      // Try to find conversation with channel info
      try {
        const convResult = await dbQuery(
          `SELECT c.id, c.channel_id, ch.type as channel_type, ch.credentials as channel_credentials
           FROM conversations c LEFT JOIN channels ch ON c.channel_id = ch.id
           WHERE c.remote_jid = $1 AND c.user_id = $2 LIMIT 1`,
          [remoteJid, user.id]
        );
        if (convResult.rows.length > 0) {
          conversationId = convResult.rows[0].id;
          channelId = convResult.rows[0].channel_id;
          if (convResult.rows[0].channel_type) channelType = convResult.rows[0].channel_type;
          channelCredentials = convResult.rows[0].channel_credentials;
        }
      } catch (e) {
        console.warn('[Inbox Audio] Error finding conversation:', e);
      }
    } else if (isUUID) {
      // Get conversation details with channel type
      try {
        const convResult = await dbQuery(
          `SELECT c.*, ch.type as channel_type, ch.credentials as channel_credentials
           FROM conversations c LEFT JOIN channels ch ON c.channel_id = ch.id
           WHERE c.id = $1 AND c.user_id = $2 LIMIT 1`,
          [conversationIdOrJid, user.id]
        );
        if (convResult.rows.length > 0) {
          conversationId = convResult.rows[0].id;
          channelId = convResult.rows[0].channel_id;
          remoteJid = convResult.rows[0].remote_jid;
          phone = remoteJid?.replace('@s.whatsapp.net', '').replace('@lid', '').replace('@g.us', '') || '';
          if (convResult.rows[0].channel_type) channelType = convResult.rows[0].channel_type;
          channelCredentials = convResult.rows[0].channel_credentials;
        }
      } catch (e) {
        console.warn('[Inbox Audio] Error finding conversation:', e);
      }
    }

    if (!remoteJid && !phone) {
      return res.status(400).json({ error: 'Invalid conversation or phone number' });
    }

    // Safe-parse credentials se vier como string
    if (channelCredentials && typeof channelCredentials === 'string') {
      try { channelCredentials = JSON.parse(channelCredentials); } catch (e) { /* ignore */ }
    }

    console.log('[Inbox Audio] Channel type:', channelType);

    // Upload audio to MinIO first
    let audioUrl = '';
    if (req.file) {
      const storageService = getStorageService();
      audioUrl = await storageService.uploadBuffer(
        req.file.buffer,
        req.file.originalname || `audio_${Date.now()}.webm`,
        req.file.mimetype || 'audio/webm',
        `inbox-media`,
        user.id
      );
      console.log('[Inbox Audio] Uploaded to:', audioUrl);
    } else if (req.body.audio_base64) {
      const base64Data = req.body.audio_base64;
      const audioBuffer = Buffer.from(base64Data, 'base64');
      const storageService = getStorageService();
      audioUrl = await storageService.uploadBuffer(
        audioBuffer,
        `audio_${Date.now()}.webm`,
        'audio/webm',
        `inbox-media`,
        user.id
      );
      console.log('[Inbox Audio] Uploaded base64 to:', audioUrl);
    }

    if (!audioUrl && !req.body.audio_url) {
      return res.status(400).json({ error: 'Audio file or URL required' });
    }

    const finalAudioUrl = audioUrl || req.body.audio_url;
    // O que fica gravado na conversa (no Instagram/Messenger passa a ser o M4A convertido)
    let messageAudioUrl = finalAudioUrl;
    let result: any = null;

    if (channelType === 'whatsapp') {
      // ===== WhatsApp audio (Evolution API) =====
      const savedInstance = await getActiveWhatsAppInstance(user.id);
      const instanceId = savedInstance || getUserInstanceName(user.id);
      if (!instanceId) {
        return res.status(400).json({ error: 'No WhatsApp instance configured' });
      }
      result = await whatsappService.sendAudio({
        instanceId,
        number: remoteJid?.includes('@lid') || remoteJid?.includes('@g.us') ? remoteJid! : phone,
        audioUrl: finalAudioUrl,
      });
      console.log('[Inbox Audio] WhatsApp result:', result);

    } else if (channelType === 'whatsapp_cloud') {
      // ===== WhatsApp Cloud audio (Graph API) =====
      // Fora da janela de 24 horas só modelos
      const audioWindow = conversationId ? await conversationWindow(conversationId) : null;
      if (!audioWindow || (audioWindow.applies && !audioWindow.open)) {
        return res.status(422).json({ error: WINDOW_CLOSED_MESSAGE, code: 'WINDOW_CLOSED' });
      }
      // Sobe para a Meta já em OGG Opus (chega como mensagem de voz); ver whatsapp-cloud.service
      try {
        const sent = await sendCloudMedia(channelCredentials, cloudRecipient(remoteJid, phone), {
          kind: 'audio',
          ...(req.file?.buffer
            ? { file: { buffer: req.file.buffer, mime: req.file.mimetype || 'audio/webm', filename: req.file.originalname || 'audio.webm' } }
            : { url: finalAudioUrl }),
        });
        result = sent.result;
      } catch (cloudErr: any) {
        console.error('[Inbox Audio] WhatsApp Cloud error:', cloudErr?.message);
        const message = cloudErr instanceof CloudSendError ? cloudErr.message : 'Não foi possível enviar o áudio pelo WhatsApp. Tente de novo.';
        return res.status(422).json({ error: message, details: cloudErr?.metaMessage });
      }
      console.log('[Inbox Audio] WhatsApp Cloud result:', result);

    } else if (channelType === 'instagram' || channelType === 'facebook') {
      // ===== Instagram/Facebook audio =====
      const recipientId = remoteJid;
      const accessToken = channelCredentials?.page_access_token || channelCredentials?.access_token;
      if (!accessToken || !recipientId) {
        return res.status(500).json({ error: 'Instagram/Facebook channel not properly configured' });
      }
      const graphApiUrl = metaMessagesUrl(accessToken, channelCredentials?.page_id);

      // O app grava WebM/OGG (Opus): o Instagram só aceita AAC/M4A, MP4 ou WAV e o Messenger
      // também falha com WebM. Converte para M4A antes de enviar.
      let metaAudioUrl = finalAudioUrl;
      if (req.file?.buffer && !isMetaFriendlyAudio(req.file.mimetype)) {
        try {
          const m4a = await convertToM4a(req.file.buffer);
          metaAudioUrl = await getStorageService().uploadBuffer(m4a, `audio_${Date.now()}.m4a`, 'audio/mp4', 'inbox-media', user.id);
          messageAudioUrl = metaAudioUrl;
        } catch (convertErr: any) {
          console.error('[Inbox Audio] Conversão para M4A falhou:', convertErr?.message);
          return res.status(500).json({ error: 'Não foi possível preparar o áudio para enviar. Tente de novo.' });
        }
      }

      // A Meta descarrega o ficheiro: tem de ser o endereço público da API (/api/files/…)
      const audioPayload = {
        recipient: { id: recipientId },
        message: {
          attachment: {
            type: 'audio',
            // is_reusable só existe no Messenger; o Instagram recusa campos que não conhece
            payload: channelType === 'facebook' ? { url: publicFileUrl(metaAudioUrl), is_reusable: true } : { url: publicFileUrl(metaAudioUrl) }
          }
        }
      };
      const response = await fetch(`${graphApiUrl}?access_token=${accessToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(audioPayload)
      });
      result = await response.json();
      if (!response.ok) {
        console.error('[Inbox Audio] Instagram/Facebook error:', result);
        const channelName = channelType === 'instagram' ? 'Instagram' : 'Messenger';
        return res.status(500).json({ error: `O ${channelName} não aceitou o áudio: ${result?.error?.message || 'erro desconhecido'}`, details: result?.error?.message });
      }
      console.log('[Inbox Audio] Instagram/Facebook result:', result);

    } else if (channelType === 'telegram') {
      // ===== Telegram audio =====
      const chatId = remoteJid;
      const botToken = channelCredentials?.bot_token || channelCredentials?.token;
      if (!botToken || !chatId) {
        return res.status(500).json({ error: 'Telegram channel not properly configured' });
      }
      const telegramApiUrl = `https://api.telegram.org/bot${botToken}`;
      const audioPayload = { chat_id: chatId, audio: finalAudioUrl };
      const response = await fetch(`${telegramApiUrl}/sendAudio`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(audioPayload)
      });
      const tgResult = await response.json();
      if (!tgResult.ok) {
        console.error('[Inbox Audio] Telegram error:', tgResult);
        return res.status(500).json({ error: 'Failed to send audio via Telegram', details: tgResult?.description });
      }
      result = tgResult.result;
      console.log('[Inbox Audio] Telegram result:', result);
    }

    // Save to database
    const messageConversationId = conversationId || (!isJid ? conversationIdOrJid : null);
    const externalId = (result as any)?.key?.id || (result as any)?.messages?.[0]?.id || (result as any)?.message_id?.toString() || (result as any)?.message?.id || null;

    const message = await messagesService.create({
      conversation_id: messageConversationId,
      direction: 'out',
      channel: channelType,
      content: 'Mensagem de voz',
      status: 'sent',
      sent_at: new Date().toISOString(),
      external_id: externalId,
      media_url: messageAudioUrl,
      media_type: 'audio',
      metadata: { external_result: result, remote_jid: remoteJid, channel_type: channelType },
    }, user.id);

    console.log('[Inbox Audio] Message saved:', message?.id);

    // Disparar webhook para sistemas externos (n8n, Make, Zapier, etc.)
    if (message && (conversationId || messageConversationId) && channelId) {
      webhookDispatcher.dispatchMessageSent(user.id, {
        channelId,
        channelType,
        conversationId: conversationId || messageConversationId || '',
        messageId: message.id,
        content: 'Mensagem de voz',
        contactPhone: phone || undefined,
      }).catch(err => console.warn('[Inbox Audio] Webhook dispatch (message.sent) failed:', err.message));
    }

    res.json(message);
  } catch (error) {
    console.error('[Inbox Audio] Error:', error);
    next(error);
  }
});

// Figurinhas recebidas (as mais recentes, sem repetidas) para reenviar pelo painel
router.get('/stickers/recent', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const { query: dbQuery } = require('../database/connection');
    const result = await dbQuery(
      `SELECT media_url FROM (
         SELECT DISTINCT ON (media_url) media_url, created_at
         FROM messages
         WHERE user_id = $1 AND media_type = 'sticker' AND media_url IS NOT NULL AND media_url <> ''
         ORDER BY media_url, created_at DESC
       ) s
       ORDER BY created_at DESC
       LIMIT 40`,
      [user.id]
    );
    res.json({ stickers: result.rows.map((r: any) => r.media_url) });
  } catch (error) {
    next(error);
  }
});

// ✅ Send Sticker — WhatsApp (QR e oficial), Instagram/Messenger (como imagem) e Telegram
router.post('/conversations/:conversationIdOrJid/send-sticker', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const { conversationIdOrJid } = req.params;
    const { sticker_url, sticker_base64 } = req.body;
    if (!sticker_url && !sticker_base64) {
      return res.status(400).json({ error: 'Sticker URL or base64 required' });
    }

    const { query: dbQuery } = require('../database/connection');
    const isJid = conversationIdOrJid.includes('@');
    const convResult = await dbQuery(
      `SELECT c.id, c.remote_jid, c.channel_id, ch.type as channel_type, ch.credentials as channel_credentials
       FROM conversations c LEFT JOIN channels ch ON c.channel_id = ch.id
       WHERE ${isJid ? 'c.remote_jid' : 'c.id::text'} = $1 AND c.user_id = $2 LIMIT 1`,
      [conversationIdOrJid, user.id]
    );
    const conv = convResult.rows[0];
    const remoteJid: string | null = conv?.remote_jid || (isJid ? conversationIdOrJid : null);
    if (!remoteJid) {
      return res.status(400).json({ error: 'Invalid conversation or phone number' });
    }
    const channelType: string = conv?.channel_type || 'whatsapp';
    let creds: any = conv?.channel_credentials || null;
    if (creds && typeof creds === 'string') { try { creds = JSON.parse(creds); } catch { /* ignore */ } }
    const phone = remoteJid.replace('@s.whatsapp.net', '').replace('@lid', '').replace('@g.us', '');

    // Base64 → ficheiro guardado, para ficar na conversa e os canais o poderem ler
    let stickerUrl: string = sticker_url || '';
    if (!stickerUrl && sticker_base64) {
      const raw = String(sticker_base64).replace(/^data:[^;]+;base64,/, '');
      stickerUrl = await getStorageService().uploadBuffer(Buffer.from(raw, 'base64'), `sticker_${Date.now()}.webp`, 'image/webp', 'inbox-media', user.id);
    }

    let result: any = null;
    console.log('[Inbox Sticker] Sending:', { conversation: conv?.id, channelType });

    if (channelType === 'whatsapp_cloud') {
      // Fora da janela de 24 horas só modelos
      const stickerWindow = conv?.id ? await conversationWindow(conv.id) : null;
      if (!stickerWindow || (stickerWindow.applies && !stickerWindow.open)) {
        return res.status(422).json({ error: WINDOW_CLOSED_MESSAGE, code: 'WINDOW_CLOSED' });
      }
      try {
        const sent = await sendCloudMedia(creds, cloudRecipient(remoteJid, phone), { kind: 'sticker', url: stickerUrl });
        result = sent.result;
      } catch (cloudErr: any) {
        const message = cloudErr instanceof CloudSendError ? cloudErr.message : 'Não foi possível enviar a figurinha. Tente de novo.';
        return res.status(422).json({ error: message, details: cloudErr?.metaMessage });
      }
    } else if (channelType === 'whatsapp') {
      const instanceId = creds?.instance_id || creds?.instance_name || (await getActiveWhatsAppInstance(user.id)) || getUserInstanceName(user.id);
      if (!instanceId) return res.status(400).json({ error: 'No WhatsApp instance configured' });
      result = await whatsappService.sendSticker({
        instanceId,
        number: remoteJid.includes('@lid') || remoteJid.includes('@g.us') ? remoteJid : phone,
        stickerUrl: publicFileUrl(stickerUrl),
      });
    } else if (channelType === 'instagram' || channelType === 'facebook') {
      // Sem figurinhas próprias nestes canais: segue como imagem
      const accessToken = creds?.page_access_token || creds?.access_token;
      if (!accessToken) return res.status(500).json({ error: 'Canal sem token configurado. Reconecte o canal.' });
      const payload = channelType === 'facebook'
        ? { url: publicFileUrl(stickerUrl), is_reusable: true }
        : { url: publicFileUrl(stickerUrl) };
      const response = await fetch(`${metaMessagesUrl(accessToken, creds?.page_id)}?access_token=${accessToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient: { id: remoteJid }, message: { attachment: { type: 'image', payload } } }),
      });
      result = await response.json();
      if (!response.ok) {
        const channelName = channelType === 'instagram' ? 'Instagram' : 'Messenger';
        return res.status(422).json({ error: `O ${channelName} não aceitou a figurinha: ${result?.error?.message || 'erro desconhecido'}` });
      }
    } else if (channelType === 'telegram') {
      const botToken = creds?.bot_token || creds?.token;
      if (!botToken) return res.status(500).json({ error: 'Telegram channel not properly configured' });
      const isWebp = /\.webp(\?|$)/i.test(stickerUrl);
      const method = isWebp ? 'sendSticker' : 'sendPhoto';
      const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: remoteJid, [isWebp ? 'sticker' : 'photo']: publicFileUrl(stickerUrl) }),
      });
      const tg = await response.json();
      if (!tg.ok) return res.status(422).json({ error: `O Telegram não aceitou a figurinha: ${tg?.description || 'erro desconhecido'}` });
      result = tg.result;
    } else {
      return res.status(400).json({ error: 'Este canal não aceita figurinhas.' });
    }

    const externalId = result?.key?.id || result?.messages?.[0]?.id || result?.message_id?.toString() || result?.message?.id || null;
    const message = await messagesService.create({
      conversation_id: conv?.id || null,
      direction: 'out',
      channel: channelType,
      content: '🎨 Sticker',
      status: 'sent',
      sent_at: new Date().toISOString(),
      external_id: externalId,
      media_url: stickerUrl,
      media_type: 'sticker',
      metadata: { external_result: result, remote_jid: remoteJid, channel_type: channelType },
    }, user.id);

    if (message) {
      webhookDispatcher.dispatch(user.id, 'message.sent', {
        channel: { type: channelType },
        conversation: { id: conv?.id || null },
        message: { id: message.id, content: '🎨 Sticker', direction: 'out', media_type: 'sticker', media_url: stickerUrl },
      }).catch(err => console.warn('[Inbox Sticker] Webhook dispatch (message.sent) failed:', err.message));
    }

    res.json(message);
  } catch (error) {
    console.error('[Inbox Sticker] Error:', error);
    next(error);
  }
});

// Proxy de mídia: serve ficheiros do MinIO/storage através da API
// Resolve problemas de CORS, Helmet CORP e URLs internas do MinIO
// Fica atrás do authMiddleware do router (router.use mais acima): só contas com sessão.
router.get('/media-proxy', async (req, res) => {
  try {
    const url = req.query.url as string;
    if (!url) {
      return res.status(400).json({ error: 'URL parameter is required' });
    }

    // Validar que é uma URL HTTP válida (não permitir file://, etc.)
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      return res.status(400).json({ error: 'Only HTTP/HTTPS URLs are supported' });
    }

    // Sem autenticação, este proxy não pode buscar qualquer endereço: endereços da rede
    // interna (localhost, IPs privados, nomes de serviços Docker, metadados da cloud)
    // só são aceites se forem o nosso armazenamento ou a Evolution API.
    if (!isStorageUrl(url) && !isAllowedProxyTarget(url)) {
      return res.status(403).json({ error: 'URL not allowed' });
    }

    console.log('[Media Proxy] Fetching:', url.substring(0, 200));

    // Armazenamento e Evolution: pedido direto (sem seguir redirecionamentos). O resto só para
    // destinos públicos verificados na ligação (antes um nome a apontar para um IP interno ou um
    // redirecionamento levava o servidor a ler serviços internos).
    let response: Response;
    try {
      response = isStorageUrl(url) || isEvolutionHost(url)
        ? await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20_000) })
        : await safeFetch(url, { timeoutMs: 20_000, maxBytes: 30 * 1024 * 1024 });
    } catch (err: any) {
      if (err instanceof UnsafeUrlError) return res.status(403).json({ error: 'URL not allowed' });
      throw err;
    }
    if (!response.ok) {
      return res.status(response.status >= 400 ? response.status : 502).json({ error: 'Failed to fetch media' });
    }

    const contentType = response.headers.get('content-type') || 'application/octet-stream';
    // Só mídia: nada de HTML/JS servido no domínio da API
    if (!/^(image|audio|video)\//i.test(contentType) && !/^application\/(pdf|octet-stream)/i.test(contentType)) {
      return res.status(415).json({ error: 'Unsupported media type' });
    }
    const contentLength = response.headers.get('content-length');

    // Headers para permitir cross-origin embedding (override Helmet CORP)
    res.setHeader('Content-Type', contentType);
    if (contentLength) res.setHeader('Content-Length', contentLength);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');

    // Stream the response
    const arrayBuffer = await response.arrayBuffer();
    res.send(Buffer.from(arrayBuffer));
  } catch (error: any) {
    console.error('[Media Proxy] Error:', error.message);
    res.status(500).json({ error: 'Failed to proxy media' });
  }
});

// Transcrever áudio de uma mensagem via OpenAI Whisper
router.post('/messages/:id/transcribe', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const messageId = req.params.id;
    const { query: dbQuery } = require('../database/connection');
    
    // Verificar se a mensagem existe e se pertence a uma conversa do usuário
    const msgResult = await dbQuery(`
      SELECT m.*, c.user_id 
      FROM messages m
      JOIN conversations c ON m.conversation_id = c.id
      WHERE m.id = $1 AND c.user_id = $2
    `, [messageId, user.id]);

    if (msgResult.rows.length === 0) {
      return res.status(404).json({ error: 'Message not found' });
    }

    const message = msgResult.rows[0];
    if (message.media_type !== 'audio' || !message.media_url) {
      return res.status(400).json({ error: 'Mensagem não é um áudio válido.' });
    }

    // Verificar se a chave da OpenAI está configurada
    const openaiKey = process.env.OPENAI_API_KEY?.trim();
    if (!openaiKey) {
      return res.status(400).json({ error: 'OPENAI_API_KEY não configurada no servidor.' });
    }

    // Usar o AIService para transcrever
    const text = await aiService.transcribeAudio(message.media_url, openaiKey);

    // Salvar o resultado no metadata da mensagem
    const metadata = typeof message.metadata === 'object' && message.metadata !== null ? message.metadata : {};
    metadata.transcription = text;

    await dbQuery(`UPDATE messages SET metadata = $1 WHERE id = $2`, [JSON.stringify(metadata), messageId]);

    res.json({ success: true, text });
  } catch (error) {
    console.error('[Inbox Transcribe] Error:', error);
    next(error);
  }
});

// Gerar resumo de uma conversa com IA
router.post('/conversations/:id/summarize', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const conversationId = req.params.id;
    const { query: dbQuery } = require('../database/connection');

    // Buscar a conversa para garantir acesso e pegar o leadId
    const convResult = await dbQuery(
      'SELECT id, lead_id FROM conversations WHERE id = $1 AND user_id = $2',
      [conversationId, user.id]
    );

    if (convResult.rows.length === 0) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    const leadId = convResult.rows[0].lead_id;

    // Buscar histórico de mensagens
    const history = await aiService.getConversationHistory(conversationId, 50);
    if (history.length === 0) {
      return res.status(400).json({ error: 'Não há histórico suficiente para resumir.' });
    }

    // Buscar provedores disponíveis
    const providers = getAvailableProviders();
    if (providers.length === 0) {
      return res.status(400).json({ error: 'Nenhum provedor de IA configurado no servidor.' });
    }

    // Prompt
    const prompt = [
      {
        role: 'system',
        content: `Você é um assistente sênior de vendas especializado em criar resumos rápidos.
Analise o histórico da conversa e crie um "Briefing" super direto e profissional focado em:
1) Perfil/Desejo do cliente; 2) Qual foi o último status/acordo; 3) Próximo passo sugerido.
Verifique também se o cliente ou o assistente concordaram em fazer um acompanhamento/ligação futura.
Agora: ${toLocalIso(new Date(), appTimezone())} (${formatLocal(new Date(), appTimezone())}), fuso ${appTimezone()}. Use isto para "hoje", "amanhã", "sexta"...

Responda EXATAMENTE neste formato JSON:
{
  "summary": "Seu resumo em até 100 palavras",
  "has_scheduling": boolean (true se houver promessa de contato futuro),
  "scheduled_date": "AAAA-MM-DDTHH:mm" (data e hora combinadas, na hora local; sem hora combinada use 09:00; null se não houver data),
  "scheduling_description": "Ligar para confirmar proposta" (ou null)
}`
      },
      ...history
    ];

    const response = await aiService.generateResponseWithFallback(prompt as any, providers);
    let result = { summary: "", has_scheduling: false, scheduled_date: null, scheduling_description: null };
    
    try {
      const cleanJson = response.content.replace(/```json/g, '').replace(/```/g, '').trim();
      result = JSON.parse(cleanJson);
    } catch (e) {
      result.summary = response.content;
    }

    const summaryText = result.summary || "Resumo não disponível.";

    // Se tiver lead_id, salva como nota no perfil do Lead
    if (leadId) {
      await dbQuery(
        `INSERT INTO lead_notes (user_id, lead_id, content) VALUES ($1, $2, $3)`,
        [user.id, leadId, `[Resumo IA] ${summaryText}`]
      );
    }

    // Se houver agendamento detectado (hora local da empresa → instante certo)
    const rawDate = String(result.scheduled_date || '');
    const scheduledAt = result.has_scheduling && rawDate
      ? (localToUtc(rawDate, appTimezone()) || localToUtc(`${rawDate.slice(0, 10)}T09:00`, appTimezone()))
      : null;
    if (scheduledAt) {
      const description = result.scheduling_description || 'Agendamento automático IA';
      const created = await dbQuery(
        `INSERT INTO scheduled_conversations (user_id, lead_id, conversation_id, title, description, scheduled_at, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [user.id, leadId, conversationId, String(description).slice(0, 255), description, scheduledAt, JSON.stringify({ source: 'ai_summary', type: 'follow-up' })]
      );
      if (created.rows[0]) {
        const { queueTaskSync } = await import('../services/task-calendar-sync.service');
        void queueTaskSync(user.id, created.rows[0].id);
      }
    }

    res.json({ success: true, summary: summaryText, scheduling: result.has_scheduling ? result : null });
  } catch (error) {
    console.error('[Inbox Summarize] Error:', error);
    next(error);
  }
});

// Copiloto IA: Gerar sugestão de resposta (Smart Reply) com Análise de Sentimento
router.post('/conversations/:id/draft-reply', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const conversationId = req.params.id;
    const { query: dbQuery } = require('../database/connection');

    // Buscar a conversa
    const convResult = await dbQuery(
      'SELECT id FROM conversations WHERE id = $1 AND user_id = $2',
      [conversationId, user.id]
    );

    if (convResult.rows.length === 0) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    // Buscar histórico de mensagens
    const history = await aiService.getConversationHistory(conversationId, 20); // 20 últimas mensagens
    if (history.length === 0) {
      return res.status(400).json({ error: 'Não há histórico suficiente para gerar uma sugestão.' });
    }

    // Buscar provedores disponíveis
    const providers = getAvailableProviders();
    if (providers.length === 0) {
      return res.status(400).json({ error: 'Nenhum provedor de IA configurado no servidor.' });
    }

    // Prompt
    const prompt = [
      {
        role: 'system',
        content: `Você é um Copiloto de Vendas (Smart Reply) embutido no CRM. 
Seu objetivo é analisar as últimas mensagens e formular uma resposta altamente persuasiva e empática para o atendente humano enviar. 
Além disso, analise o sentimento atual do cliente (positivo, neutro ou frustrado).

RESPONDA EXATAMENTE NESTE FORMATO JSON (NÃO use markdown nem crases de código, retorne SOMENTE o JSON puro):
{
  "suggested_reply": "Sua resposta persuasiva, curta e direta, pronta para envio.",
  "sentiment": "positivo" | "neutro" | "frustrado"
}`
      },
      ...history
    ];

    const response = await aiService.generateResponseWithFallback(prompt as any, providers);
    
    // Tentar fazer o parse do JSON
    let result = { suggested_reply: "", sentiment: "neutro" };
    try {
      // Limpar blocos de código se houver
      const cleanJson = response.content.replace(/```json/g, '').replace(/```/g, '').trim();
      result = JSON.parse(cleanJson);
    } catch (e) {
      // Fallback: se a IA falhar em retornar JSON, retorna o texto puro
      result.suggested_reply = response.content;
    }

    res.json({ success: true, ...result });
  } catch (error) {
    console.error('[Inbox Draft Reply] Error:', error);
    next(error);
  }
});


/** Contas cujas conversas este utilizador pode mexer: a dele e a do dono da equipa */
async function inboxOwners(userId: string): Promise<string[]> {
  const { query: dbQuery } = require('../database/connection');
  const team = await dbQuery(
    `SELECT w.owner_id FROM team_members tm JOIN workspaces w ON w.id = tm.workspace_id
      WHERE tm.user_id = $1 AND tm.status = 'active' AND tm.is_active = true AND w.owner_id != $1 LIMIT 1`,
    [userId]
  ).catch(() => ({ rows: [] as any[] }));
  return [userId, ...(team.rows[0]?.owner_id ? [team.rows[0].owner_id] : [])];
}

// Reagir a uma mensagem com um emoji (como no WhatsApp); emoji vazio tira a reação
router.post('/messages/:messageId/react', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (!/^[0-9a-f-]{36}$/i.test(req.params.messageId)) return res.status(404).json({ error: 'Mensagem não encontrada' });
    const emoji = String(req.body?.emoji ?? '').trim().slice(0, 16);
    const { query: dbQuery } = require('../database/connection');
    const r = await dbQuery(
      `SELECT m.id, m.user_id, m.external_id, m.direction, c.remote_jid, c.metadata AS conv_metadata,
              ch.type AS channel_type, ch.credentials
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         LEFT JOIN channels ch ON ch.id = c.channel_id
        WHERE m.id = $1 AND m.user_id = ANY($2::uuid[])
        LIMIT 1`,
      [req.params.messageId, await inboxOwners(user.id)]
    );
    const row = r.rows[0];
    if (!row) return res.status(404).json({ error: 'Mensagem não encontrada' });
    if (!row.external_id) return res.status(400).json({ error: 'Esta mensagem não pode receber reações' });

    if (row.channel_type === 'whatsapp') {
      const instance = row.credentials?.instance_id || row.credentials?.instance_name;
      if (!instance || !row.remote_jid) return res.status(400).json({ error: 'O WhatsApp desta conversa não está ligado' });
      await whatsappService.sendReaction(instance, { remoteJid: row.remote_jid, fromMe: row.direction === 'out', id: row.external_id }, emoji);
    } else if (row.channel_type === 'whatsapp_cloud') {
      const to = cloudRecipient(row.remote_jid, row.conv_metadata?.phone);
      await sendCloudReaction(row.credentials, to, row.external_id, emoji);
    } else {
      return res.status(400).json({ error: 'Este canal não permite reações' });
    }

    const updated = await applyWhatsAppEvent(row.user_id, { kind: 'reaction', targetId: row.external_id, emoji }, true);
    res.json(updated || { success: true });
  } catch (error: any) {
    if (error instanceof CloudSendError) return res.status(422).json({ error: error.message });
    next(error);
  }
});


/** Limites do WhatsApp para mexer numa mensagem já enviada */
const EDIT_WINDOW_MS = 15 * 60_000;
const REVOKE_WINDOW_MS = 48 * 3600_000;

/** Mensagem enviada por nós num WhatsApp por código QR (só aí se pode editar ou apagar para todos) */
async function ownSentWhatsAppMessage(userId: string, messageId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(messageId)) return { error: 404 as const };
  const { query: dbQuery } = require('../database/connection');
  const r = await dbQuery(
    `SELECT m.id, m.user_id, m.external_id, m.direction, m.content, m.media_type, m.created_at, m.metadata,
            c.remote_jid, ch.type AS channel_type, ch.credentials
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN channels ch ON ch.id = c.channel_id
      WHERE m.id = $1 AND m.user_id = ANY($2::uuid[])
      LIMIT 1`,
    [messageId, await inboxOwners(userId)]
  );
  const row = r.rows[0];
  if (!row) return { error: 404 as const };
  if (row.direction !== 'out' || !row.external_id) return { error: 400 as const, message: 'Só pode alterar mensagens que enviou' };
  if (row.channel_type !== 'whatsapp') return { error: 400 as const, message: 'Este canal não permite alterar mensagens enviadas' };
  if (row.metadata?.deleted) return { error: 400 as const, message: 'Esta mensagem já foi apagada' };
  const instance = row.credentials?.instance_id || row.credentials?.instance_name;
  if (!instance || !row.remote_jid) return { error: 400 as const, message: 'O WhatsApp desta conversa não está ligado' };
  return { row, instance };
}

// Editar uma mensagem enviada (como no WhatsApp: até 15 minutos depois)
router.put('/messages/:messageId', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const text = String(req.body?.content ?? '').trim();
    if (!text) return res.status(400).json({ error: 'Escreva a mensagem' });
    if (text.length > 4096) return res.status(400).json({ error: 'Mensagem demasiado longa' });
    const found = await ownSentWhatsAppMessage(user.id, req.params.messageId);
    if ('error' in found) return res.status(found.error).json({ error: found.message || 'Mensagem não encontrada' });
    const { row, instance } = found;
    if (row.media_type) return res.status(400).json({ error: 'Só pode editar mensagens de texto' });
    if (Date.now() - new Date(row.created_at).getTime() > EDIT_WINDOW_MS) {
      return res.status(400).json({ error: 'Só pode editar nos primeiros 15 minutos' });
    }
    if (text === String(row.content || '').trim()) return res.json(row);

    await whatsappService.editMessage(instance, { remoteJid: row.remote_jid, id: row.external_id }, text);
    const updated = await applyWhatsAppEvent(row.user_id, { kind: 'edit', targetId: row.external_id, text }, true);
    res.json(updated || { success: true });
  } catch (error) {
    next(error);
  }
});

// Apagar para todos uma mensagem enviada (o cliente também deixa de a ver)
router.post('/messages/:messageId/revoke', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const found = await ownSentWhatsAppMessage(user.id, req.params.messageId);
    if ('error' in found) return res.status(found.error).json({ error: found.message || 'Mensagem não encontrada' });
    const { row, instance } = found;
    if (Date.now() - new Date(row.created_at).getTime() > REVOKE_WINDOW_MS) {
      return res.status(400).json({ error: 'Já passou o tempo para apagar para todos' });
    }

    await whatsappService.deleteForEveryone(instance, { remoteJid: row.remote_jid, id: row.external_id });
    const updated = await applyWhatsAppEvent(row.user_id, { kind: 'revoke', targetId: row.external_id }, true);
    res.json(updated || { success: true });
  } catch (error) {
    next(error);
  }
});
// Fixar (ou desafixar) uma conversa no topo da inbox
router.post('/conversations/:conversationId/pin', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (!/^[0-9a-f-]{36}$/i.test(req.params.conversationId)) return res.status(404).json({ error: 'Conversa não encontrada' });
    const pinned = req.body?.pinned === true;
    const owners = await inboxOwners(user.id);
    const { query: dbQuery } = require('../database/connection');
    if (pinned) {
      // Como no WhatsApp: no máximo 3 conversas fixadas
      const count = await dbQuery(
        `SELECT COUNT(*)::int AS n FROM conversations WHERE user_id = ANY($1::uuid[]) AND pinned_at IS NOT NULL AND id <> $2`,
        [owners, req.params.conversationId]
      );
      if (Number(count.rows[0]?.n || 0) >= 3) return res.status(400).json({ error: 'Só pode fixar até 3 conversas' });
    }
    const r = await dbQuery(
      `UPDATE conversations SET pinned_at = CASE WHEN $3 THEN NOW() ELSE NULL END
        WHERE id = $1 AND user_id = ANY($2::uuid[]) RETURNING id, user_id, pinned_at`,
      [req.params.conversationId, owners, pinned]
    );
    const row = r.rows[0];
    if (!row) return res.status(404).json({ error: 'Conversa não encontrada' });
    getWebSocketService()?.emitConversationUpdate(row.user_id, {
      conversationId: row.id,
      updates: { pinned_at: row.pinned_at },
    });
    res.json({ id: row.id, pinned_at: row.pinned_at });
  } catch (error) {
    next(error);
  }
});
export default router;
