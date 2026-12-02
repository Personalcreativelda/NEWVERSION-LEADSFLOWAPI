// INBOX: WebSocket service para comunicação em tempo real
import { Server as HttpServer } from 'http';
import { Server, Socket } from 'socket.io';
import { rewriteStorageUrls } from '../utils/storage-urls';
interface AuthenticatedSocket extends Socket {
    userId?: string;
}

export class WebSocketService {
    private io: Server;
    private connectedUsers: Map<string, Set<string>> = new Map(); // userId -> Set of socketIds

    constructor(httpServer: HttpServer) {
        // Mirror the same origin-building logic as cors.middleware.ts
        const isDev = process.env.NODE_ENV !== 'production';
        const fromEnv = (process.env.CORS_ORIGINS || '')
            .split(',')
            .map(o => o.trim().replace(/\/$/, ''))
            .filter(Boolean);
        const appUrl = (process.env.APP_URL || '').trim().replace(/\/$/, '');
        const wsOrigins = [
            ...fromEnv,
            ...(appUrl && appUrl.startsWith('http') ? [appUrl] : []),
            ...(isDev ? ['http://localhost:3000', 'http://localhost:5173', 'http://localhost:4173'] : []),
        ].filter((v, i, a) => v && a.indexOf(v) === i);

        this.io = new Server(httpServer, {
            cors: {
                origin: wsOrigins.length > 0 ? wsOrigins : true,
                credentials: true,
                methods: ['GET', 'POST']
            },
            path: '/socket.io/',
            transports: ['websocket', 'polling']
        });

        this.setupAuthentication();
        this.setupEventHandlers();
    }

    /**
     * Configurar autenticação via JWT
     */
    private setupAuthentication() {
        this.io.use((socket: AuthenticatedSocket, next) => {
            const token = socket.handshake.auth.token || socket.handshake.headers.authorization?.replace('Bearer ', '');

            if (!token) {
                console.log('[WebSocket] Conexão rejeitada: sem token');
                return next(new Error('Authentication error: No token provided'));
            }

            // Mesma verificação das rotas: assinatura, conta ativa e token emitido depois da última troca
            // de palavra-passe (antes só a assinatura; um token de 2FA dava a sala "user:undefined")
            void import('./auth.service').then(async ({ AuthService }) => {
                const user = await new AuthService().validateToken(String(token));
                if (!user?.id) {
                    console.log('[WebSocket] Conexão rejeitada: token inválido');
                    return next(new Error('Authentication error: Invalid token'));
                }
                socket.userId = user.id;
                next();
            }).catch(() => next(new Error('Authentication error: Invalid token')));
        });
    }

    /**
     * Configurar handlers de eventos
     */
    private setupEventHandlers() {
        this.io.on('connection', (socket: AuthenticatedSocket) => {
            const userId = socket.userId!;
            console.log(`[WebSocket] Usuário ${userId} conectado (socket: ${socket.id})`);

            // Adicionar socket ao mapa de usuários conectados
            if (!this.connectedUsers.has(userId)) {
                this.connectedUsers.set(userId, new Set());
            }
            this.connectedUsers.get(userId)!.add(socket.id);

            // Entrar na sala do usuário
            socket.join(`user:${userId}`);

            // Enviar confirmação de conexão
            socket.emit('connected', {
                message: 'Connected to Inbox WebSocket',
                userId,
                timestamp: new Date().toISOString()
            });

            // Handler para desconexão
            socket.on('disconnect', () => {
                console.log(`[WebSocket] Usuário ${userId} desconectado (socket: ${socket.id})`);

                const userSockets = this.connectedUsers.get(userId);
                if (userSockets) {
                    userSockets.delete(socket.id);
                    if (userSockets.size === 0) {
                        this.connectedUsers.delete(userId);
                    }
                }
            });

            // Handler para marcar mensagens como lidas
            socket.on('mark_as_read', (data: { conversationId: string }) => {
                console.log(`[WebSocket] Usuário ${userId} marcou conversa ${data.conversationId} como lida`);
                // Broadcast para outros dispositivos do mesmo usuário
                socket.to(`user:${userId}`).emit('conversation_read', {
                    conversationId: data.conversationId,
                    timestamp: new Date().toISOString()
                });
            });

            // Handler para typing indicator
            socket.on('typing', async (data: { conversationId: string; isTyping: boolean }) => {
                socket.to(`user:${userId}`).emit('user_typing', {
                    conversationId: data.conversationId,
                    isTyping: data.isTyping,
                    timestamp: new Date().toISOString()
                });
                // Also update widget typing state for website channels
                try {
                    const { query } = await import('../database/connection');
                    const { widgetTyping } = await import('./widget-typing.service');
                    const result = await query(
                        // Só conversas a que este utilizador tem acesso (dono ou membro ativo da equipa)
                        `SELECT ch.type, u.name FROM conversations c
                         JOIN channels ch ON c.channel_id = ch.id
                         JOIN users u ON u.id = $2
                         WHERE c.id = $1 AND ch.type = 'website' AND (
                           c.user_id = $2
                           OR c.user_id IN (SELECT w.owner_id FROM team_members tm JOIN workspaces w ON w.id = tm.workspace_id
                                            WHERE tm.user_id = $2 AND tm.status = 'active' AND tm.is_active = true)
                           OR c.workspace_id IN (SELECT tm.workspace_id FROM team_members tm
                                                 WHERE tm.user_id = $2 AND tm.status = 'active' AND tm.is_active = true))`,
                        [data.conversationId, userId]
                    );
                    if (result.rows.length > 0) {
                        if (data.isTyping) widgetTyping.set(data.conversationId, result.rows[0].name || 'Atendente');
                        else widgetTyping.clear(data.conversationId);
                    }
                } catch { /* non-critical */ }
            });
        });
    }

    /**
     * Emitir nova mensagem para usuário
     */
    emitNewMessage(userId: string, data: {
        conversationId: string;
        message: any;
        conversation?: any;
    }) {
        console.log(`[WebSocket] Emitindo nova mensagem para usuário ${userId}`);
        // Push no telemóvel quando um cliente escreve (só mensagens recebidas, fora de grupos)
        void import('./message-push.service')
            .then(({ notifyInboundMessage }) => notifyInboundMessage(userId, data))
            .catch((err) => console.warn('[Push] Mensagem recebida sem push:', err?.message || err));
        this.io.to(`user:${userId}`).emit('new_message', {
            // URLs de ficheiros pela API, sem o endereço do armazenamento
            ...rewriteStorageUrls(data),
            timestamp: new Date().toISOString()
        });
    }

    /**
     * Emitir atualização de status de mensagem
     */
    emitMessageStatusUpdate(userId: string, data: {
        messageId: string;
        conversationId: string;
        status: 'sent' | 'delivered' | 'read' | 'failed';
    }) {
        console.log(`[WebSocket] Emitindo atualização de status para usuário ${userId}: ${data.status}`);
        this.io.to(`user:${userId}`).emit('message_status_update', {
            ...data,
            timestamp: new Date().toISOString()
        });
    }

    /**
     * Emitir atualização de conversa
     */
    emitConversationUpdate(userId: string, data: {
        conversationId?: string;
        conversation?: any;
        updates?: any;
        type?: string;
        count?: number;
        campaignId?: string;
        campaignName?: string;
        stats?: any;
    }) {
        console.log(`[WebSocket] Emitindo atualização de conversa para usuário ${userId}`);
        this.io.to(`user:${userId}`).emit('conversation_update', {
            // URLs de ficheiros pela API, sem o endereço do armazenamento
            ...rewriteStorageUrls(data),
            timestamp: new Date().toISOString()
        });
    }

    /**
     * Emitir contador de não lidas atualizado
     */
    emitUnreadCountUpdate(userId: string, data: {
        totalUnread: number;
        conversationId?: string;
        unreadCount?: number;
    }) {
        this.io.to(`user:${userId}`).emit('unread_count_update', {
            ...data,
            timestamp: new Date().toISOString()
        });
    }

    /**
     * Emitir atualização de funil de vendas (Kanban)
     */
    emitLeadFunnelUpdate(userId: string, data: {
        leadId: string;
        leadName?: string;
        previousStatus?: string;
        newStatus: string;
        timestamp?: string;
    }) {
        console.log(`[WebSocket] Emitindo atualização de funil para usuário ${userId}: ${data.newStatus}`);
        this.io.to(`user:${userId}`).emit('lead_funnel_update', {
            ...data,
            timestamp: data.timestamp || new Date().toISOString()
        });
    }

    /**
     * Verificar se usuário está conectado
     */
    isUserConnected(userId: string): boolean {
        return this.connectedUsers.has(userId);
    }

    /**
     * Obter número de conexões ativas de um usuário
     */
    getUserConnectionCount(userId: string): number {
        return this.connectedUsers.get(userId)?.size || 0;
    }

    /**
     * Obter estatísticas gerais
     */
    getStats() {
        return {
            totalConnections: this.io.sockets.sockets.size,
            totalUsers: this.connectedUsers.size,
            users: Array.from(this.connectedUsers.entries()).map(([userId, sockets]) => ({
                userId,
                connections: sockets.size
            }))
        };
    }

    /**
     * Emitir nova conversa criada (primeiro contato de um número desconhecido)
     */
    emitNewConversation(userId: string, data: {
        conversationId: string;
        conversation?: any;
    }) {
        console.log(`[WebSocket] Emitindo nova conversa para usuário ${userId}: ${data.conversationId}`);
        this.io.to(`user:${userId}`).emit('new_conversation', {
            // URLs de ficheiros pela API, sem o endereço do armazenamento
            ...rewriteStorageUrls(data),
            timestamp: new Date().toISOString()
        });
    }

    /**
     * Emitir evento genérico para um usuário específico (usado pelo AssistantProcessor)
     */
    emitToUser(userId: string, event: string, data: any) {
        console.log(`[WebSocket] Emitindo evento "${event}" para usuário ${userId}`);
        this.io.to(`user:${userId}`).emit(event, {
            // URLs de ficheiros pela API, sem o endereço do armazenamento
            ...rewriteStorageUrls(data),
            timestamp: new Date().toISOString()
        });
    }
}

// Singleton instance
let wsService: WebSocketService | null = null;

/**
 * Inicializar WebSocket service
 */
export function initializeWebSocket(httpServer: HttpServer): WebSocketService {
    if (!wsService) {
        wsService = new WebSocketService(httpServer);
        console.log('[WebSocket] ✅ Serviço inicializado');
    }
    return wsService;
}

/**
 * Obter instância do WebSocket service
 */
export function getWebSocketService(): WebSocketService | null {
    return wsService;
}
