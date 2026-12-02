import { evolutionWebhookUrl, markEvolutionMigrated } from './evolution-webhook.service';

/** Mensagem citada numa resposta (formato do Evolution) */
export interface WhatsAppQuoted {
  key: { id: string; remoteJid?: string; fromMe?: boolean };
  message: { conversation: string };
}

export class WhatsAppService {
  private readonly baseUrl: string;

  private readonly apiKey: string;
  private readonly isConfigured: boolean;

  // Cache LID → real phone/JID (válido por 24h — LIDs são estáveis)
  private readonly lidCache = new Map<string, { phone: string; jid: string; resolvedAt: number }>();
  private readonly LID_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

  constructor() {
    const rawUrl = process.env.EVOLUTION_API_URL || '';
    const rawKey = process.env.EVOLUTION_API_KEY || '';

    // Validate and clean URL
    try {
      if (rawUrl && rawUrl !== '') {
        // Remove trailing slashes and validate URL format
        const cleanUrl = rawUrl.replace(/\/$/, '');
        // Test if it's a valid URL
        new URL(cleanUrl);
        this.baseUrl = cleanUrl;
      } else {
        this.baseUrl = '';
      }
    } catch (error) {
      console.error('[WhatsAppService] Invalid EVOLUTION_API_URL:', rawUrl);
      this.baseUrl = '';
    }

    this.apiKey = rawKey;
    this.isConfigured = Boolean(this.baseUrl && this.apiKey);

    if (!this.isConfigured) {
      console.warn('[WhatsAppService] Evolution API não está configurado. Configure EVOLUTION_API_URL e EVOLUTION_API_KEY no .env');
    }
  }

  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    if (!this.isConfigured) {
      console.error('[WhatsAppService] Not configured');
      console.error('[WhatsAppService] EVOLUTION_API_URL:', process.env.EVOLUTION_API_URL ? 'SET' : 'NOT SET');
      console.error('[WhatsAppService] EVOLUTION_API_KEY:', process.env.EVOLUTION_API_KEY ? 'SET' : 'NOT SET');
      throw new Error('Evolution API não está configurado. Por favor, configure EVOLUTION_API_URL e EVOLUTION_API_KEY nas variáveis de ambiente.');
    }

    if (!this.baseUrl) {
      throw new Error('Evolution API URL inválida.');
    }

    try {
      const url = `${this.baseUrl}${endpoint}`;

      // Validate final URL
      new URL(url);

      console.log('[WhatsAppService] Making request to:', url);
      console.log('[WhatsAppService] Method:', options.method || 'GET');
      if (options.body) {
        console.log('[WhatsAppService] Request body:', options.body);
      }

      const response = await fetch(url, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          apikey: this.apiKey,
          ...(options.headers || {}),
        },
      });

      console.log('[WhatsAppService] Response status:', response.status, response.statusText);

      if (!response.ok) {
        const errorBody = await response.json().catch(() => ({}));
        // Evolution API sometimes wraps NestJS errors: { status, error, response: { message: [...] } }
        // Normalize message from all known locations
        const nestedMsg = errorBody.response?.message ?? errorBody.response?.error;
        const topMsg = errorBody.message;
        const rawMsgSource = nestedMsg ?? topMsg;
        const rawMsg = Array.isArray(rawMsgSource)
          ? rawMsgSource.flat().join(', ')
          : rawMsgSource;
        console.error('[WhatsAppService] Error response:', {
          status: response.status,
          error: errorBody.error || response.statusText,
          detail: rawMsg,
          body: JSON.stringify(errorBody).substring(0, 300),
        });
        // Always include HTTP status so callers can detect 4xx reliably
        const errorMessage = `${response.status} ${response.statusText}: ${rawMsg || errorBody.error || response.statusText}`;
        throw new Error(errorMessage);
      }

      const data = await response.json();
      console.log('[WhatsAppService] Success response:', JSON.stringify(data).substring(0, 200));
      return data;
    } catch (error) {
      console.error('[WhatsAppService] Request failed:', error);

      if (error instanceof TypeError && error.message.includes('Invalid URL')) {
        console.error('[WhatsAppService] URL inválida:', `${this.baseUrl}${endpoint}`);
        throw new Error('Evolution API: URL inválida. Verifique a configuração do EVOLUTION_API_URL.');
      }

      if (error instanceof TypeError && error.message.includes('fetch failed')) {
        console.error('[WhatsAppService] Network error - Evolution API may be unreachable');
        throw new Error('Não foi possível conectar à Evolution API. Verifique se o servidor está online e acessível.');
      }

      throw error;
    }
  }

  async sendMessage(data: { instanceId: string; number: string; text: string; delay?: number; quoted?: WhatsAppQuoted }) {
    // Normalize phone number: remove non-digit chars unless it's a full JID (contains @)
    const cleanNumber = data.number.includes('@') ? data.number : data.number.replace(/\D/g, '');

    if (!cleanNumber) {
      throw new Error('sendMessage: número de telefone inválido ou vazio');
    }
    if (!data.text || !data.text.trim()) {
      throw new Error('sendMessage: texto da mensagem não pode ser vazio');
    }

    // delay > 0: Evolution API shows "typing..." indicator for that many ms before sending
    const payload: Record<string, any> = { number: cleanNumber, text: data.text };
    if (data.delay && data.delay > 0) payload.delay = data.delay;
    // Resposta a uma mensagem: o cliente vê a mensagem citada
    if (data.quoted) payload.quoted = data.quoted;

    const body = JSON.stringify(payload);
    console.log(`[WhatsAppService] sendMessage → instance=${data.instanceId} number=${cleanNumber} textLen=${data.text.length}${data.delay ? ` delay=${data.delay}ms` : ''}`);

    return this.request(`/message/sendText/${data.instanceId}`, {
      method: 'POST',
      body,
    });
  }

  async sendMedia(data: {
    instanceId: string;
    number: string;
    mediaUrl: string;
    mediaType: string;
    caption?: string;
    quoted?: WhatsAppQuoted;
  }) {
    const { instanceId, mediaUrl, mediaType, caption } = data;
    // Normalize phone number: remove non-digit chars unless it's a full JID (contains @)
    const number = data.number.includes('@') ? data.number : data.number.replace(/\D/g, '');
    
    // Determine the endpoint based on media type
    let endpoint = '/message/sendMedia';
    const body: any = {
      number,
      mediatype: mediaType, // image, video, audio, document
      media: mediaUrl,
    };
    
    // Add caption if provided
    if (caption) {
      body.caption = caption;
    }
    if (data.quoted) body.quoted = data.quoted;
    
    // For documents, add filename
    if (mediaType === 'document') {
      const urlParts = mediaUrl.split('/');
      body.fileName = urlParts[urlParts.length - 1] || 'document';
    }
    
    console.log('[WhatsAppService] Sending media:', { instanceId, number, mediaType, mediaUrl: mediaUrl.substring(0, 50) + '...' });
    
    return this.request(`${endpoint}/${instanceId}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /**
   * Send Document (PDF, planilha, etc.)
   * Aceita URL pública ou base64 (data URI) — Evolution API sendMedia aceita ambos.
   * O fileName é definido explicitamente (não deriva da URL, que pode ser base64).
   */
  async sendDocument(data: {
    instanceId: string;
    number: string;
    documentUrl?: string;
    documentBase64?: string;
    fileName?: string;
    caption?: string;
  }) {
    const { instanceId, documentUrl, documentBase64, fileName, caption } = data;
    // Normalize phone number: remove non-digit chars unless it's a full JID (contains @)
    const number = data.number.includes('@') ? data.number : data.number.replace(/\D/g, '');

    if (!documentUrl && !documentBase64) {
      throw new Error('sendDocument: documentUrl ou documentBase64 é obrigatório');
    }

    const body: any = {
      number,
      mediatype: 'document',
      fileName: fileName || 'documento',
    };
    if (documentBase64) {
      body.media = documentBase64;
    } else {
      body.media = documentUrl;
    }
    if (caption) body.caption = caption;

    console.log('[WhatsAppService] Sending document:', {
      instanceId,
      number,
      fileName: fileName || 'documento',
      hasUrl: !!documentUrl,
      hasBase64: !!documentBase64,
    });

    return this.request(`/message/sendMedia/${instanceId}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /** Reação (emoji) a uma mensagem; emoji vazio tira a reação */
  async sendReaction(instanceId: string, key: { remoteJid: string; fromMe: boolean; id: string }, reaction: string) {
    return this.request(`/message/sendReaction/${instanceId}`, {
      method: 'POST',
      body: JSON.stringify({ key, reaction }),
    });
  }

  /** Editar uma mensagem enviada por nós (o WhatsApp só deixa nos primeiros 15 minutos) */
  async editMessage(instanceId: string, key: { remoteJid: string; id: string }, text: string) {
    const number = key.remoteJid.endsWith('@s.whatsapp.net') ? key.remoteJid.split('@')[0] : key.remoteJid;
    return this.request(`/chat/updateMessage/${instanceId}`, {
      method: 'POST',
      body: JSON.stringify({ number, text, key: { remoteJid: key.remoteJid, fromMe: true, id: key.id } }),
    });
  }

  /** Apagar para todos uma mensagem enviada por nós */
  async deleteForEveryone(instanceId: string, key: { remoteJid: string; id: string }) {
    return this.request(`/chat/deleteMessageForEveryone/${instanceId}`, {
      method: 'DELETE',
      body: JSON.stringify({ id: key.id, remoteJid: key.remoteJid, fromMe: true }),
    });
  }

  async getStatus(instanceId: string) {
    return this.request(`/instance/connectionState/${instanceId}`);
  }

  async getQrCode(instanceId: string) {
    return this.request(`/instance/connect/${instanceId}`);
  }

  async createInstance(data: { instanceName: string; webhookUrl?: string }) {
    console.log('[WhatsAppService] Creating instance with name:', data.instanceName);

    // Determine the webhook URL
    // Endereço com token próprio da instância (evolution-webhook.service.ts)
    const fullWebhookUrl = evolutionWebhookUrl(data.instanceName);
    console.log('[WhatsAppService] Webhook URL:', fullWebhookUrl);

    try {
      const requestBody: any = {
        instanceName: data.instanceName,
        token: this.apiKey,
        qrcode: true,
        integration: 'WHATSAPP-BAILEYS',
      };

      // Add webhook configuration if we have a URL
      if (fullWebhookUrl) {
        requestBody.webhook = {
          url: fullWebhookUrl,
          byEvents: false, // Send all events to same URL
          base64: true, // Include media as base64
          events: [
            'MESSAGES_UPSERT',
            'MESSAGES_UPDATE',
            'CONNECTION_UPDATE',
            'QRCODE_UPDATED',
          ],
        };
      }

      const result = await this.request('/instance/create', {
        method: 'POST',
        body: JSON.stringify(requestBody),
      });

      console.log('[WhatsAppService] Instance created successfully:', result);
      if (fullWebhookUrl) await markEvolutionMigrated(data.instanceName);
      return result;
    } catch (error: any) {
      console.error('[WhatsAppService] Failed to create instance:', error);

      // Provide more helpful error messages
      if (error.message.includes('already exists')) {
        console.log('[WhatsAppService] Instance already exists, this is OK');
        // Try to configure webhook for existing instance
        if (fullWebhookUrl) {
          await this.configureWebhook(data.instanceName, fullWebhookUrl).catch(e => {
            console.warn('[WhatsAppService] Failed to configure webhook for existing instance:', e.message);
          });
        }
        return {
          instance: {
            instanceName: data.instanceName,
          },
          message: 'Instance already exists',
        };
      }

      throw error;
    }
  }

  /**
   * Configure webhook for an existing instance
   */
  async configureWebhook(instanceName: string, requestedUrl: string) {
    // Sempre o endereço com token desta instância (o webhook sem token deixa de ser aceite)
    const webhookUrl = evolutionWebhookUrl(instanceName) || requestedUrl;
    console.log('[WhatsAppService] Configuring webhook for instance:', instanceName);

    try {
      const result = await this.request(`/webhook/set/${instanceName}`, {
        method: 'POST',
        body: JSON.stringify({
          webhook: {
            enabled: true,
            url: webhookUrl,
            webhookByEvents: false,
            webhookBase64: true,
            events: [
              'MESSAGES_UPSERT',
              'MESSAGES_UPDATE',
              'CONNECTION_UPDATE',
              'QRCODE_UPDATED',
            ],
          },
        }),
      });

      console.log('[WhatsAppService] Webhook configured successfully:', result);
      if (webhookUrl !== requestedUrl) await markEvolutionMigrated(instanceName);
      return result;
    } catch (error: any) {
      console.error('[WhatsAppService] Failed to configure webhook:', error);
      throw error;
    }
  }

  async listInstances() {
    return this.request('/instance/fetchInstances');
  }

  async disconnectInstance(instanceId: string) {
    return this.request(`/instance/logout/${instanceId}`, {
      method: 'DELETE',
    });
  }

  async deleteInstance(instanceId: string) {
    console.log('[WhatsAppService] Deleting instance permanently:', instanceId);

    try {
      // First try to logout
      await this.disconnectInstance(instanceId).catch(() => {
        console.log('[WhatsAppService] Logout failed or instance already disconnected');
      });

      // Then delete the instance from Evolution API server
      const result = await this.request(`/instance/delete/${instanceId}`, {
        method: 'DELETE',
      });

      console.log('[WhatsAppService] Instance deleted successfully:', instanceId);
      return result;
    } catch (error: any) {
      console.error('[WhatsAppService] Error deleting instance:', error);

      // If instance doesn't exist, that's OK
      if (error.message?.includes('not found') || error.message?.includes('404')) {
        console.log('[WhatsAppService] Instance already deleted or does not exist');
        return { success: true, message: 'Instance does not exist' };
      }

      throw error;
    }
  }

  /**
   * Fetch all chats from Evolution API
   * Tries multiple endpoint formats for compatibility with different Evolution API versions
   */
  async fetchChats(instanceId: string) {
    console.log('[WhatsAppService] Fetching chats for instance:', instanceId);

    // List of endpoints to try (different Evolution API versions)
    const endpointsToTry = [
      { url: `/chat/findChats/${instanceId}`, method: 'GET' },
      { url: `/chat/findChats/${instanceId}`, method: 'POST', body: {} },
      { url: `/message/findChats/${instanceId}`, method: 'GET' },
      { url: `/instance/fetchInstances/${instanceId}`, method: 'GET' },
    ];

    for (const endpoint of endpointsToTry) {
      try {
        console.log(`[WhatsAppService] Trying ${endpoint.method} ${endpoint.url}`);
        const result = await this.request(endpoint.url, {
          method: endpoint.method,
          ...(endpoint.body ? { body: JSON.stringify(endpoint.body) } : {}),
        }) as any;

        console.log('[WhatsAppService] Found chats:', Array.isArray(result) ? result.length : JSON.stringify(result).substring(0, 300));

        // Handle different response formats
        if (Array.isArray(result)) {
          return result;
        }
        if (result?.chats && Array.isArray(result.chats)) {
          return result.chats;
        }
        if (result?.data && Array.isArray(result.data)) {
          return result.data;
        }

        // If we got a valid response but not in expected format, log and continue
        console.log('[WhatsAppService] Response format not recognized, trying next endpoint');
      } catch (error: any) {
        console.log(`[WhatsAppService] ${endpoint.method} ${endpoint.url} failed:`, error.message);
        // Continue to next endpoint
      }
    }

    // If all endpoints failed, return empty array instead of throwing
    console.warn('[WhatsAppService] All chat fetch endpoints failed, returning empty array');
    return [];
  }

  /**
   * Fetch messages for a specific chat from Evolution API
   * Tries multiple endpoint formats for compatibility with different Evolution API versions
   */
  async fetchMessages(instanceId: string, remoteJid: string, count = 100) {
    console.log('[WhatsAppService] Fetching messages for:', remoteJid, 'instance:', instanceId);

    // List of endpoints/formats to try
    const attemptsToTry = [
      // Evolution API v2.1+ format - fetchMessages endpoint
      {
        url: `/chat/fetchMessages/${instanceId}`,
        method: 'POST',
        body: {
          number: remoteJid.replace('@s.whatsapp.net', ''),
          count: count,
        },
      },
      // Evolution API v2.1+ alternative with where clause
      {
        url: `/chat/fetchMessages/${instanceId}`,
        method: 'POST',
        body: {
          where: {
            key: {
              remoteJid: remoteJid,
            },
          },
          limit: count,
        },
      },
      // Evolution API v2 format - findMessages with where
      {
        url: `/chat/findMessages/${instanceId}`,
        method: 'POST',
        body: {
          where: {
            key: {
              remoteJid: remoteJid,
            },
          },
          page: 1,
          offset: count,
        },
      },
      // Evolution API v2 simpler format
      {
        url: `/chat/findMessages/${instanceId}`,
        method: 'POST',
        body: {
          remoteJid: remoteJid,
          limit: count,
        },
      },
      // Evolution API v1 format
      {
        url: `/message/findMessages/${instanceId}`,
        method: 'POST',
        body: {
          remoteJid: remoteJid,
          limit: count,
        },
      },
      // Alternative: GET with query params
      {
        url: `/chat/fetchMessages/${instanceId}?remoteJid=${encodeURIComponent(remoteJid)}&count=${count}`,
        method: 'GET',
        body: null,
      },
    ];

    for (const attempt of attemptsToTry) {
      try {
        console.log(`[WhatsAppService] Trying ${attempt.method} ${attempt.url}`);
        const requestOptions: any = { method: attempt.method };
        if (attempt.body) {
          requestOptions.body = JSON.stringify(attempt.body);
        }
        const result = await this.request(attempt.url, requestOptions) as any;

        console.log('[WhatsAppService] Messages result:', JSON.stringify(result).substring(0, 500));

        // Handle different response formats
        if (Array.isArray(result) && result.length > 0) {
          console.log('[WhatsAppService] Found', result.length, 'messages (array)');
          return { messages: result };
        }
        // Evolution API v2 paginated response: { messages: { total, pages, records: [...] } }
        if (result?.messages?.records && Array.isArray(result.messages.records) && result.messages.records.length > 0) {
          console.log('[WhatsAppService] Found', result.messages.records.length, 'messages (in messages.records - paginated)');
          return { messages: result.messages.records };
        }
        if (result?.messages && Array.isArray(result.messages) && result.messages.length > 0) {
          console.log('[WhatsAppService] Found', result.messages.length, 'messages (in messages key)');
          return result;
        }
        if (result?.records && Array.isArray(result.records) && result.records.length > 0) {
          console.log('[WhatsAppService] Found', result.records.length, 'messages (in records key)');
          return { messages: result.records };
        }
        if (result?.data && Array.isArray(result.data) && result.data.length > 0) {
          console.log('[WhatsAppService] Found', result.data.length, 'messages (in data key)');
          return { messages: result.data };
        }

        // If response is empty array or no messages found, continue to next endpoint
        console.log('[WhatsAppService] No messages in response, trying next endpoint');
      } catch (error: any) {
        console.log(`[WhatsAppService] ${attempt.method} ${attempt.url} failed:`, error.message);
        // Continue to next endpoint
      }
    }

    // If all endpoints failed, return empty messages array
    console.warn('[WhatsAppService] All message fetch endpoints failed, returning empty array');
    return { messages: [] };
  }

  /**
   * Fetch contacts from Evolution API
   */
  async fetchContacts(instanceId: string) {
    console.log('[WhatsAppService] Fetching contacts for instance:', instanceId);
    try {
      // Try GET method first
      try {
        const result = await this.request(`/chat/findContacts/${instanceId}`, {
          method: 'GET',
        });
        console.log('[WhatsAppService] Found contacts (GET):', Array.isArray(result) ? result.length : 'unknown');
        return result;
      } catch (getError: any) {
        console.log('[WhatsAppService] GET contacts failed, trying POST');
      }

      // Fallback to POST
      const result = await this.request(`/chat/findContacts/${instanceId}`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      console.log('[WhatsAppService] Found contacts (POST):', Array.isArray(result) ? result.length : 'unknown');
      return result;
    } catch (error: any) {
      console.error('[WhatsAppService] Error fetching contacts:', error);
      throw error;
    }
  }

  /**
   * Resolve um JID @lid para o número de telefone real.
   *
   * WhatsApp Business (e dispositivos vinculados via Baileys/Evolution v2+) usa
   * o formato @lid (Linked Device ID) em vez do @s.whatsapp.net tradicional.
   * O LID não é o número de telefone — precisamos resolver via Evolution API.
   *
   * Retorna: { phone: string (digits only), jid: string (xxx@s.whatsapp.net) }
   * ou null se não conseguir resolver.
   */
  async resolveLidToPhone(
    instanceName: string,
    lidJid: string
  ): Promise<{ phone: string; jid: string } | null> {
    // Só faz sentido para @lid
    if (!lidJid.endsWith('@lid')) return null;

    // Cache hit
    const cached = this.lidCache.get(lidJid);
    if (cached && Date.now() - cached.resolvedAt < this.LID_CACHE_TTL_MS) {
      return { phone: cached.phone, jid: cached.jid };
    }

    const lidNumber = lidJid.replace('@lid', '');

    // Endpoints a tentar em ordem (Evolution API v1/v2/v2.1)
    const attempts: Array<{ url: string; body: object }> = [
      // v2.1 — findContacts com where
      {
        url: `/contact/findContacts/${instanceName}`,
        body: { where: { id: lidJid } },
      },
      // v2 — profileInfo passando o @lid completo
      {
        url: `/contact/fetchProfile/${instanceName}`,
        body: { number: lidJid },
      },
      // v2 alternativo — info pelo número sem @
      {
        url: `/contact/fetchProfile/${instanceName}`,
        body: { number: lidNumber },
      },
      // v1/v2 — chat/findContacts (retorna lista; filtramos)
      {
        url: `/chat/findContacts/${instanceName}`,
        body: { where: { id: lidJid } },
      },
    ];

    for (const attempt of attempts) {
      try {
        const result: any = await this.request(attempt.url, {
          method: 'POST',
          body: JSON.stringify(attempt.body),
        });

        // Normalizar resposta — diferentes versões retornam shapes diferentes
        const contacts: any[] = Array.isArray(result)
          ? result
          : result?.contacts ?? result?.data ?? (result?.id ? [result] : []);

        for (const c of contacts) {
          // Aceita qualquer campo que pareça ser um número ou JID real
          const rawJid: string =
            c.jid || c.id || c.remoteJid || c.whatsapp || '';
          const rawPhone: string =
            c.number || c.phone || c.pushName || '';

          // Se vier um @s.whatsapp.net, é o JID real
          if (rawJid.endsWith('@s.whatsapp.net')) {
            const phone = rawJid.replace('@s.whatsapp.net', '');
            const entry = { phone, jid: rawJid, resolvedAt: Date.now() };
            this.lidCache.set(lidJid, entry);
            console.log(`[WhatsAppService] ✅ LID resolvido: ${lidJid} → ${rawJid}`);
            return { phone, jid: rawJid };
          }

          // Se vier apenas dígitos (número de telefone), construir JID
          const digitsOnly = (rawPhone || rawJid).replace(/\D/g, '');
          if (digitsOnly.length >= 8) {
            const resolvedJid = `${digitsOnly}@s.whatsapp.net`;
            const entry = { phone: digitsOnly, jid: resolvedJid, resolvedAt: Date.now() };
            this.lidCache.set(lidJid, entry);
            console.log(`[WhatsAppService] ✅ LID resolvido via digits: ${lidJid} → ${resolvedJid}`);
            return { phone: digitsOnly, jid: resolvedJid };
          }
        }
      } catch (err: any) {
        console.debug(`[WhatsAppService] LID resolve attempt ${attempt.url} failed:`, err.message);
      }
    }

    console.warn(`[WhatsAppService] ⚠️ Não foi possível resolver LID ${lidJid} — usando LID como fallback`);
    return null;
  }

  /**
   * Fetch profile picture from Evolution API
   */
  async fetchProfilePicture(instanceId: string, remoteJid: string): Promise<string | null> {
    try {
      const number = remoteJid.replace('@s.whatsapp.net', '').replace('@lid', '').replace('@g.us', '');

      const extractUrl = (result: any): string | null => {
        if (!result) return null;
        return result.profilePictureUrl || result.profilePicUrl || result.pictureUrl
          || result.url || result.picture || result.image || result.imgUrl
          || result.wuid || result.photo || null;
      };

      const attempts = [
        // POST with full JID
        { url: `/chat/fetchProfilePictureUrl/${instanceId}`, method: 'POST', body: { number: remoteJid } },
        // POST with number only
        { url: `/chat/fetchProfilePictureUrl/${instanceId}`, method: 'POST', body: { number } },
        // GET with query param
        { url: `/chat/fetchProfilePictureUrl/${instanceId}?number=${encodeURIComponent(remoteJid)}`, method: 'GET' },
        // Alternative endpoint names
        { url: `/chat/profilePicture/${instanceId}`, method: 'POST', body: { number: remoteJid } },
        { url: `/contact/getProfilePicture/${instanceId}`, method: 'POST', body: { number: remoteJid } },
      ];

      for (const attempt of attempts) {
        try {
          const result = await this.request(attempt.url, {
            method: attempt.method,
            ...(attempt.body ? { body: JSON.stringify(attempt.body) } : {}),
          }) as any;

          const url = extractUrl(result);
          if (url && typeof url === 'string' && url.startsWith('http')) {
            console.log('[WhatsAppService] Found profile picture for', remoteJid, 'via', attempt.url);
            return url;
          }
        } catch {
          // Try next
        }
      }

      return null;
    } catch (error) {
      console.warn('[WhatsAppService] Error fetching profile picture:', error);
      return null;
    }
  }

  /**
   * Check if Evolution API is configured
   */
  isReady(): boolean {
    return this.isConfigured;
  }

  /**
   * Check if phone numbers have WhatsApp accounts
   * Uses Evolution API onWhatsApp endpoint
   * @param instanceId - Instance name to use for checking
   * @param numbers - Array of phone numbers to check (E.164 format or digits only)
   * @returns Array of results with exists flag for each number
   */
  async checkWhatsAppNumbers(instanceId: string, numbers: string[]): Promise<{
    results: Array<{
      number: string;
      exists: boolean;
      jid?: string;
      name?: string;
    }>;
    valid: string[];
    invalid: string[];
  }> {
    console.log('[WhatsAppService] Checking', numbers.length, 'numbers on WhatsApp');

    // Clean numbers - remove non-digits and ensure proper format
    const cleanedNumbers = numbers.map(n => n.replace(/\D/g, ''));

    // List of endpoints to try (different Evolution API versions)
    const endpointsToTry = [
      // Evolution API v2 format
      {
        url: `/chat/whatsappNumbers/${instanceId}`,
        method: 'POST',
        body: { numbers: cleanedNumbers },
      },
      // Alternative format with number array
      {
        url: `/chat/onWhatsapp/${instanceId}`,
        method: 'POST',
        body: { numbers: cleanedNumbers },
      },
      // Evolution API v1 format
      {
        url: `/misc/onWhatsapp/${instanceId}`,
        method: 'POST',
        body: { numbers: cleanedNumbers },
      },
    ];

    for (const endpoint of endpointsToTry) {
      try {
        console.log(`[WhatsAppService] Trying ${endpoint.method} ${endpoint.url}`);
        const result = await this.request(endpoint.url, {
          method: endpoint.method,
          body: JSON.stringify(endpoint.body),
        }) as any;

        console.log('[WhatsAppService] WhatsApp check result:', JSON.stringify(result).substring(0, 500));

        // Parse the result based on different response formats
        let parsedResults: Array<{ number: string; exists: boolean; jid?: string; name?: string }> = [];

        // Format 1: Direct array
        if (Array.isArray(result)) {
          parsedResults = result.map((item: any) => ({
            number: item.number || item.phone || item.jid?.replace('@s.whatsapp.net', ''),
            exists: item.exists === true || item.onWhatsApp === true || item.isWhatsApp === true,
            jid: item.jid,
            name: item.name || item.pushName,
          }));
        }
        // Format 2: Nested in response key
        else if (result?.response && Array.isArray(result.response)) {
          parsedResults = result.response.map((item: any) => ({
            number: item.number || item.phone || item.jid?.replace('@s.whatsapp.net', ''),
            exists: item.exists === true || item.onWhatsApp === true || item.isWhatsApp === true,
            jid: item.jid,
            name: item.name || item.pushName,
          }));
        }
        // Format 3: Nested in data key
        else if (result?.data && Array.isArray(result.data)) {
          parsedResults = result.data.map((item: any) => ({
            number: item.number || item.phone || item.jid?.replace('@s.whatsapp.net', ''),
            exists: item.exists === true || item.onWhatsApp === true || item.isWhatsApp === true,
            jid: item.jid,
            name: item.name || item.pushName,
          }));
        }
        // Format 4: Object with message array (error format from Evolution)
        else if (result?.message && Array.isArray(result.message)) {
          parsedResults = result.message.map((item: any) => ({
            number: item.number || item.phone || item.jid?.replace('@s.whatsapp.net', ''),
            exists: item.exists === true,
            jid: item.jid,
            name: item.name,
          }));
        }

        if (parsedResults.length > 0) {
          const valid = parsedResults.filter(r => r.exists).map(r => r.number);
          const invalid = parsedResults.filter(r => !r.exists).map(r => r.number);

          console.log('[WhatsAppService] Valid WhatsApp numbers:', valid.length);
          console.log('[WhatsAppService] Invalid numbers:', invalid.length);

          return {
            results: parsedResults,
            valid,
            invalid,
          };
        }

        console.log('[WhatsAppService] Response format not recognized, trying next endpoint');
      } catch (error: any) {
        console.log(`[WhatsAppService] ${endpoint.method} ${endpoint.url} failed:`, error.message);
        // Continue to next endpoint
      }
    }

    // If all endpoints fail, return all numbers as unchecked (assume valid to not block workflow)
    console.warn('[WhatsAppService] All WhatsApp check endpoints failed, returning numbers as unchecked');
    return {
      results: cleanedNumbers.map(n => ({ number: n, exists: true })), // Assume valid if can't check
      valid: cleanedNumbers,
      invalid: [],
    };
  }

  /**
   * Send WhatsApp Audio (voice message)
   * Uses the sendWhatsAppAudio endpoint for PTT audio messages
   */
  async sendAudio(data: {
    instanceId: string;
    number: string;
    audioUrl?: string;
    audioBase64?: string;
  }) {
    const { instanceId, audioUrl, audioBase64 } = data;
    // Normalize phone number: remove non-digit chars unless it's a full JID (contains @)
    const number = data.number.includes('@') ? data.number : data.number.replace(/\D/g, '');
    
    console.log('[WhatsAppService] Sending audio to:', number, 'URL:', audioUrl);
    
    // Formato para Evolution API - usando sendMedia para compatibilidade
    const body: any = { 
      number,
      mediatype: 'audio',
      caption: '',
    };
    
    // Evolution API aceita URL ou base64
    if (audioBase64) {
      body.media = audioBase64;
    } else if (audioUrl) {
      body.media = audioUrl;
    } else {
      throw new Error('Audio URL or base64 is required');
    }
    
    // Tenta primeiro o endpoint de PTT audio
    try {
      const pttBody: any = {
        number,
        encoding: true, // Evolution converte MP3 → OGG Opus automaticamente (necessário para nota de voz PTT)
      };
      if (audioBase64) {
        // Evolution API sendWhatsAppAudio espera base64 puro (sem prefixo data URI)
        pttBody.audio = audioBase64.startsWith('data:') ? audioBase64.split(',')[1] : audioBase64;
      } else if (audioUrl) {
        pttBody.audio = audioUrl;
      }
      console.log('[WhatsAppService] Sending PTT audio — encoding=true, base64Len=', pttBody.audio?.length || 0);

      return await this.request(`/message/sendWhatsAppAudio/${instanceId}`, {
        method: 'POST',
        body: JSON.stringify(pttBody),
      });
    } catch (pttError) {
      console.log('[WhatsAppService] PTT audio failed, trying sendMedia:', pttError);
      
      // Fallback para sendMedia se PTT falhar
      return this.request(`/message/sendMedia/${instanceId}`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
    }
  }

  /**
   * Send Sticker
   * Accepts either a sticker URL or base64
   */
  async sendSticker(data: {
    instanceId: string;
    number: string;
    stickerUrl?: string;
    stickerBase64?: string;
  }) {
    const { instanceId, stickerUrl, stickerBase64 } = data;
    // Normalize phone number: remove non-digit chars unless it's a full JID (contains @)
    const number = data.number.includes('@') ? data.number : data.number.replace(/\D/g, '');
    
    console.log('[WhatsAppService] Sending sticker to:', number);
    
    const body: any = { number };
    
    if (stickerBase64) {
      body.sticker = stickerBase64;
    } else if (stickerUrl) {
      body.sticker = stickerUrl;
    } else {
      throw new Error('Sticker URL or base64 is required');
    }
    
    return this.request(`/message/sendSticker/${instanceId}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // ============================================
  // GROUP MANAGEMENT (Evolution API)
  // ============================================

  /**
   * Fetch all groups from a WhatsApp instance
   * Tries multiple Evolution API endpoint formats for compatibility
   */
  async fetchAllGroups(instanceId: string): Promise<any[]> {
    console.log('[WhatsAppService] Fetching all groups for instance:', instanceId);

    const endpointsToTry = [
      { url: `/group/fetchAllGroups/${instanceId}?getParticipants=false`, method: 'GET' },
      { url: `/group/fetchAllGroups/${instanceId}`, method: 'POST', body: { getParticipants: false } },
      { url: `/group/findGroupInfos/${instanceId}`, method: 'GET' },
    ];

    for (const endpoint of endpointsToTry) {
      try {
        console.log(`[WhatsAppService] Trying ${endpoint.method} ${endpoint.url}`);
        const result = await this.request(endpoint.url, {
          method: endpoint.method,
          ...(endpoint.body ? { body: JSON.stringify(endpoint.body) } : {}),
        }) as any;

        if (Array.isArray(result)) {
          console.log('[WhatsAppService] Found', result.length, 'groups');
          return result;
        }
        if (result?.groups && Array.isArray(result.groups)) {
          console.log('[WhatsAppService] Found', result.groups.length, 'groups (in groups key)');
          return result.groups;
        }
        if (result?.data && Array.isArray(result.data)) {
          return result.data;
        }

        console.log('[WhatsAppService] Response format not recognized, trying next endpoint');
      } catch (error: any) {
        console.log(`[WhatsAppService] ${endpoint.method} ${endpoint.url} failed:`, error.message);
      }
    }

    console.warn('[WhatsAppService] All group fetch endpoints failed, returning empty array');
    return [];
  }

  /**
   * Get detailed info about a specific group
   */
  async getGroupInfo(instanceId: string, groupJid: string): Promise<any> {
    console.log('[WhatsAppService] Getting group info:', groupJid, 'instance:', instanceId);

    const endpointsToTry = [
      {
        url: `/group/findGroupInfos/${instanceId}`,
        method: 'POST',
        body: { groupJid },
      },
      {
        url: `/group/findGroupInfos/${instanceId}?groupJid=${encodeURIComponent(groupJid)}`,
        method: 'GET',
      },
      {
        url: `/group/inviteInfo/${instanceId}`,
        method: 'POST',
        body: { groupJid },
      },
    ];

    for (const endpoint of endpointsToTry) {
      try {
        const result = await this.request(endpoint.url, {
          method: endpoint.method,
          ...(endpoint.body ? { body: JSON.stringify(endpoint.body) } : {}),
        }) as any;

        if (result) {
          // Normalize: some versions return array, some return object
          const info = Array.isArray(result) ? result[0] : result;
          if (info?.id || info?.jid || info?.subject) {
            console.log('[WhatsAppService] Group info found:', info.subject || info.id);
            return info;
          }
        }
      } catch (error: any) {
        console.log(`[WhatsAppService] getGroupInfo ${endpoint.url} failed:`, error.message);
      }
    }

    throw new Error(`Could not fetch group info for ${groupJid}`);
  }

  /**
   * Get participants (members) of a group
   */
  async getGroupParticipants(instanceId: string, groupJid: string): Promise<any[]> {
    console.log('[WhatsAppService] Getting group participants:', groupJid);

    const endpointsToTry = [
      // Primary: findGroupInfos GET with query string — proven to work on this server
      {
        url: `/group/findGroupInfos/${instanceId}?groupJid=${encodeURIComponent(groupJid)}`,
        method: 'GET',
      },
      // Secondary: findGroupInfos POST with body
      {
        url: `/group/findGroupInfos/${instanceId}`,
        method: 'POST',
        body: { groupJid },
      },
      // Official Evolution API v2 participants endpoint
      {
        url: `/group/participants/${instanceId}?groupJid=${encodeURIComponent(groupJid)}`,
        method: 'GET',
      },
      // Official Evolution API POST participants endpoint variant
      {
        url: `/group/participants/${instanceId}`,
        method: 'POST',
        body: { groupJid },
      },
    ];

    const extractParticipants = (result: any): any[] | null => {
      if (!result) return null;
      // findGroupInfos returns [{id, subject, participants:[...]}] — must check BEFORE generic array
      if (Array.isArray(result) && result.length > 0 && Array.isArray(result[0]?.participants)) {
        return result[0].participants;
      }
      // { group: { participants: [...] } }
      if (Array.isArray(result?.group?.participants)) return result.group.participants;
      // Evolution API envelope: { data: { participants: [...] } }
      if (Array.isArray(result?.data?.participants)) return result.data.participants;
      if (Array.isArray(result?.data?.group?.participants)) return result.data.group.participants;
      // Direct array of participant objects
      if (Array.isArray(result) && result.length > 0) return result;
      // { participants: [...] }
      if (Array.isArray(result?.participants)) return result.participants;
      // { data: [...] }
      if (Array.isArray(result?.data) && result.data.length > 0) return result.data;
      return null;
    };

    for (const endpoint of endpointsToTry) {
      try {
        const result = await this.request(endpoint.url, {
          method: endpoint.method,
          ...(endpoint.body ? { body: JSON.stringify(endpoint.body) } : {}),
        }) as any;

        console.log(`[WhatsAppService] getGroupParticipants raw response (${endpoint.url}):`, JSON.stringify(result).substring(0, 600));
        const participants = extractParticipants(result);
        if (participants) {
          console.log(`[WhatsAppService] Found ${participants.length} participants via ${endpoint.url}`);
          return participants;
        }
        console.log(`[WhatsAppService] extractParticipants returned null for shape:`, Object.keys(result || {}));
      } catch (error: any) {
        console.log(`[WhatsAppService] getGroupParticipants ${endpoint.url} failed:`, error.message);
      }
    }

    console.warn('[WhatsAppService] Could not fetch group participants, returning empty array');
    return [];
  }

  /**
   * Get group invite link
   */
  async getGroupInviteLink(instanceId: string, groupJid: string): Promise<string | null> {
    console.log('[WhatsAppService] Getting group invite link:', groupJid);

    try {
      const result = await this.request(`/group/inviteCode/${instanceId}`, {
        method: 'POST',
        body: JSON.stringify({ groupJid }),
      }) as any;

      const code = result?.inviteCode || result?.code || result?.inviteUrl || result?.link;
      if (code) {
        const inviteLink = code.startsWith('http') ? code : `https://chat.whatsapp.com/${code}`;
        console.log('[WhatsAppService] Invite link generated');
        return inviteLink;
      }
      return null;
    } catch (error: any) {
      console.warn('[WhatsAppService] Could not get invite link:', error.message);
      return null;
    }
  }

  /**
   * Get group profile picture URL
   * Tries findGroupInfos first (known to include pictureUrl), then falls back to fetchProfilePicture
   */
  async getGroupProfilePicture(instanceId: string, groupJid: string): Promise<string | null> {
    // Try findGroupInfos first — it returns pictureUrl in the group object
    const groupInfoAttempts = [
      { url: `/group/findGroupInfos/${instanceId}?groupJid=${encodeURIComponent(groupJid)}`, method: 'GET' },
      { url: `/group/findGroupInfos/${instanceId}`, method: 'POST', body: { groupJid } },
    ];

    for (const attempt of groupInfoAttempts) {
      try {
        const result = await this.request(attempt.url, {
          method: attempt.method,
          ...(attempt.body ? { body: JSON.stringify(attempt.body) } : {}),
        }) as any;

        const info = Array.isArray(result) ? result[0] : result;
        const pic = info?.pictureUrl || info?.profilePictureUrl || info?.picture || info?.imgUrl || info?.image;
        if (pic && typeof pic === 'string' && pic.startsWith('http')) {
          console.log('[WhatsAppService] Group picture from findGroupInfos:', groupJid);
          return pic;
        }
      } catch {
        // Try next
      }
    }

    // Fallback to generic profile picture fetch
    return this.fetchProfilePicture(instanceId, groupJid);
  }
}
