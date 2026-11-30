// INBOX: Chat header - ManyChat-style with channel badge & resolve
import React, { useState, useRef, useEffect } from 'react';
import { WindowBadge } from './WhatsAppWindow';
import type { ConversationWithDetails } from '../../types/inbox';
import { usableImageUrl } from '../../utils/media-url';
import {
    MoreVertical,
    ChevronLeft,
    Search,
    CheckCircle2,
    MessageCircle,
    Edit2,
    Trash2,
    X,
    Cloud,
    Send,
    Facebook,
    Instagram,
    Mail,
    Globe,
    Smartphone,
    ChevronDown,
    Clock,
    RotateCcw,
    UserRound,
    Pin,
    PinOff,
} from 'lucide-react';
import { BrandIcon, brandForChannel } from '../base/BrandIcon';
import { ChatCallButton } from '../voice-agents/ChatCallButton';

interface ChatHeaderProps {
    conversation: ConversationWithDetails;
    onBack?: () => void;
    onEditLead?: () => void;
    onDeleteConversation?: () => void;
    onSearchInChat?: (query: string) => void;
    onResolve?: () => void;
    onStatusChange?: (status: 'open' | 'pending' | 'resolved') => void;
    layoutControls?: React.ReactNode;
    /** Toque na foto/nome: abre os dados do contacto (como no WhatsApp) */
    onOpenContact?: () => void;
    /** Fixar/desafixar a conversa no topo da lista */
    onTogglePin?: () => void;
    /** WhatsApp oficial: janela de 24 horas (só nestas conversas) */
    serviceWindow?: { open: boolean; expiresAt: Date | null };
}

// Channel display config
const CHANNEL_CONFIG: Record<string, { label: string; color: string; icon: React.ElementType }> = {
    whatsapp: { label: 'WhatsApp', color: '#25D366', icon: MessageCircle },
    whatsapp_cloud: { label: 'WhatsApp Business', color: '#25D366', icon: Cloud },
    telegram: { label: 'Telegram', color: '#0088cc', icon: Send },
    facebook: { label: 'Facebook', color: '#1877F2', icon: Facebook },
    instagram: { label: 'Instagram', color: '#E4405F', icon: Instagram },
    email: { label: 'Email', color: '#0891b2', icon: Mail },
    website: { label: 'Website', color: '#7c3aed', icon: Globe },
    twilio_sms: { label: 'SMS', color: '#0d9488', icon: Smartphone },
    sms: { label: 'SMS', color: '#0d9488', icon: Smartphone },
    twilio: { label: 'SMS', color: '#0d9488', icon: Smartphone },
};

export function ChatHeader({ conversation, onBack, onEditLead, onDeleteConversation, onSearchInChat, onResolve, onStatusChange, layoutControls, onOpenContact, onTogglePin, serviceWindow }: ChatHeaderProps) {
    const [showMenu, setShowMenu] = useState(false);
    const [showSearch, setShowSearch] = useState(false);
    const [showStatusMenu, setShowStatusMenu] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const menuRef = useRef<HTMLDivElement>(null);
    const statusMenuRef = useRef<HTMLDivElement>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);

    const handleStatusChange = (status: 'open' | 'pending' | 'resolved') => {
        setShowStatusMenu(false);
        if (onStatusChange) onStatusChange(status);
        else if (status === 'resolved' || status === 'open') onResolve?.();
    };
    
    const isGroup = (conversation as any).is_group || conversation.metadata?.is_group;
    const contactName = isGroup
        ? (conversation.metadata?.group_name || conversation.contact?.name || 'Grupo')
        : (conversation.contact?.name || conversation.contact?.phone || 'Contato');
    const avatarUrl = usableImageUrl(isGroup
        ? (conversation.metadata?.group_picture || conversation.metadata?.profile_picture || conversation.contact?.avatar_url || null)
        : (conversation.contact?.avatar_url || null));
    const channelType = conversation.channel?.type || 'whatsapp';
    const channelInfo = CHANNEL_CONFIG[channelType];
    const ChannelIcon = channelInfo?.icon || MessageCircle;
    const brand = brandForChannel(channelType);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
                setShowMenu(false);
            }
            if (statusMenuRef.current && !statusMenuRef.current.contains(event.target as Node)) {
                setShowStatusMenu(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    useEffect(() => {
        if (showSearch && searchInputRef.current) {
            searchInputRef.current.focus();
        }
    }, [showSearch]);

    const handleSearchSubmit = () => {
        if (searchQuery.trim() && onSearchInChat) {
            onSearchInChat(searchQuery.trim());
        }
    };

    const getAvatarColor = (name: string) => {
        const colors = [
            'from-blue-500 to-blue-600', 'from-emerald-500 to-emerald-600', 
            'from-violet-500 to-violet-600', 'from-pink-500 to-pink-600', 
            'from-indigo-500 to-indigo-600', 'from-cyan-500 to-cyan-600'
        ];
        const index = name.charCodeAt(0) % colors.length;
        return colors[index];
    };

    return (
        <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-card shadow-sm">

            {/* Left: Contact Info */}
            <div className="flex items-center gap-3 min-w-0">
                {onBack && (
                    <button
                        onClick={onBack}
                        aria-label="Voltar"
                        className="md:hidden h-10 w-8 -ml-2 -mr-1 flex items-center justify-center rounded-full text-foreground active:bg-muted/60 transition-colors"
                    >
                        <ChevronLeft size={24} />
                    </button>
                )}

                <button
                    type="button"
                    onClick={onOpenContact}
                    disabled={!onOpenContact}
                    title={onOpenContact ? 'Dados do contacto' : undefined}
                    className="flex min-w-0 items-center gap-3 rounded-lg text-left transition-opacity enabled:active:opacity-70"
                >
                    {/* Avatar */}
                    <div className="relative flex-shrink-0">
                        <div
                            className={`w-9 h-9 rounded-full flex items-center justify-center overflow-hidden ${
                                avatarUrl ? '' : `bg-gradient-to-br ${getAvatarColor(contactName)}`
                            }`}
                        >
                            {avatarUrl ? (
                                <img
                                    src={avatarUrl}
                                    alt={contactName}
                                    className="w-full h-full object-cover"
                                    onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                                />
                            ) : (
                                <span className="font-semibold text-sm text-white" translate="no">
                                    {contactName.charAt(0).toUpperCase()}
                                </span>
                            )}
                        </div>
                    </div>

                    {/* Nome (e o canal por baixo, no telemóvel) */}
                    <div className="min-w-0">
                        <h2 className="text-[14px] font-semibold truncate text-foreground" translate="no">
                            {contactName}
                        </h2>
                        {channelInfo && (
                            <p className="sm:hidden flex items-center gap-1 text-xs text-muted-foreground truncate">
                                {brand ? <BrandIcon brand={brand} className="h-3 w-3" /> : <ChannelIcon size={11} />}
                                {channelInfo.label}
                            </p>
                        )}
                        {/* Conversa de um comentário: a resposta vai em privado ao comentário */}
                        {(conversation.metadata?.is_comment || String((conversation as any).remote_jid || '').startsWith('comment:')) && (
                            <p className="text-xs text-muted-foreground truncate">Comentário · a resposta vai em privado</p>
                        )}
                        {serviceWindow && <p className="truncate"><WindowBadge open={serviceWindow.open} expiresAt={serviceWindow.expiresAt} /></p>}
                    </div>
                </button>

                {/* Channel Badge (ManyChat-style pill) */}
                {channelInfo && (
                    <span 
                        className="hidden sm:inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium border"
                        style={{
                            color: channelInfo.color,
                            borderColor: `${channelInfo.color}30`,
                            backgroundColor: `${channelInfo.color}10`,
                        }}
                    >
                        {brand ? <BrandIcon brand={brand} className="h-3 w-3" /> : <ChannelIcon size={12} />}
                        {channelInfo.label}
                    </span>
                )}
            </div>

            {/* Right: Actions */}
            <div className="flex items-center gap-1.5 flex-shrink-0">
                {/* Layout controls slot */}
                {layoutControls && (
                    <div className="flex items-center border-r border-border/60 pr-1.5 mr-0.5">
                        {layoutControls}
                    </div>
                )}
                {showSearch ? (
                    <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-border bg-muted">
                        <Search size={14} className="text-muted-foreground" />
                        <input
                            ref={searchInputRef}
                            type="text"
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && handleSearchSubmit()}
                            placeholder="Pesquisar..."
                            className="w-32 sm:w-40 bg-transparent text-sm text-foreground outline-none"
                        />
                        <button aria-label="Fechar pesquisa" 
                            onClick={() => { setShowSearch(false); setSearchQuery(''); }}
                            className="p-0.5 rounded text-muted-foreground hover:bg-muted"
                        >
                            <X size={14} />
                        </button>
                    </div>
                ) : (
                    <>
                        {/* Status split-button */}
                        <div className="hidden sm:flex items-center relative" ref={statusMenuRef}>
                            {/* Main action button */}
                            {conversation.status === 'resolved' ? (
                                <button
                                    onClick={() => handleStatusChange('open')}
                                    className="inline-flex items-center gap-1.5 pl-3 pr-2 py-1.5 rounded-l-lg text-xs font-medium border border-emerald-500/40 text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 hover:bg-emerald-500/20 transition-all duration-150"
                                    title="Reabrir conversa"
                                >
                                    <RotateCcw size={13} />
                                    Reabrir
                                </button>
                            ) : conversation.status === 'pending' ? (
                                <button
                                    onClick={() => handleStatusChange('resolved')}
                                    className="inline-flex items-center gap-1.5 pl-3 pr-2 py-1.5 rounded-l-lg text-xs font-medium border border-amber-500/40 text-amber-600 dark:text-amber-400 bg-amber-500/10 hover:bg-amber-500/20 transition-all duration-150"
                                    title="Resolver conversa"
                                >
                                    <Clock size={13} />
                                    Pendente
                                </button>
                            ) : (
                                <button
                                    onClick={() => handleStatusChange('resolved')}
                                    className="inline-flex items-center gap-1.5 pl-3 pr-2 py-1.5 rounded-l-lg text-xs font-medium border border-border text-muted-foreground hover:bg-emerald-500/10 hover:text-emerald-600 hover:border-emerald-500/30 transition-all duration-150"
                                    title="Resolver conversa"
                                >
                                    <CheckCircle2 size={13} />
                                    Resolver
                                </button>
                            )}
                            {/* Dropdown arrow */}
                            <button
                                onClick={() => setShowStatusMenu(v => !v)}
                                className={`inline-flex items-center justify-center px-1.5 py-1.5 rounded-r-lg text-xs font-medium border-y border-r transition-all duration-150 ${
                                    conversation.status === 'resolved'
                                        ? 'border-emerald-500/40 text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 hover:bg-emerald-500/20'
                                        : conversation.status === 'pending'
                                        ? 'border-amber-500/40 text-amber-600 dark:text-amber-400 bg-amber-500/10 hover:bg-amber-500/20'
                                        : 'border-border text-muted-foreground hover:bg-muted'
                                }`}
                                title="Mais opções de status"
                            >
                                <ChevronDown size={12} />
                            </button>

                            {/* Status dropdown */}
                            {showStatusMenu && (
                                <div className="absolute top-full right-0 mt-1 w-44 rounded-lg border border-border shadow-lg bg-card overflow-hidden z-50">
                                    <button
                                        onClick={() => handleStatusChange('resolved')}
                                        className="w-full px-3 py-2.5 flex items-center gap-2.5 text-sm hover:bg-muted/60 transition-colors text-emerald-600 dark:text-emerald-400"
                                    >
                                        <CheckCircle2 size={14} />
                                        Resolvido
                                    </button>
                                    <button
                                        onClick={() => handleStatusChange('pending')}
                                        className="w-full px-3 py-2.5 flex items-center gap-2.5 text-sm hover:bg-muted/60 transition-colors text-amber-600 dark:text-amber-400"
                                    >
                                        <Clock size={14} />
                                        Pendente
                                    </button>
                                    <div className="border-t border-border" />
                                    <button
                                        onClick={() => handleStatusChange('open')}
                                        className="w-full px-3 py-2.5 flex items-center gap-2.5 text-sm hover:bg-muted/60 transition-colors text-foreground"
                                    >
                                        <RotateCcw size={14} />
                                        Reabrir
                                    </button>
                                </div>
                            )}
                        </div>

                        {/* Ligar com o agente de voz (WhatsApp Business com agente a atender) */}
                        {!isGroup && (
                            <ChatCallButton
                                channelId={conversation.channel_id}
                                channelType={channelType}
                                remoteJid={conversation.remote_jid}
                                phone={conversation.contact?.phone}
                            />
                        )}

                        <button
                            onClick={() => setShowSearch(true)}
                            className="p-2 rounded-lg text-muted-foreground hover:bg-muted/50 transition-all"
                            title="Pesquisar"
                        >
                            <Search size={16} />
                        </button>
                    </>
                )}
                
                {/* More Options Menu */}
                <div className="relative" ref={menuRef}>
                    <button 
                        onClick={() => setShowMenu(!showMenu)}
                        className="p-2 rounded-lg text-muted-foreground hover:bg-muted/50 transition-all"
                        title="Mais opções"
                    >
                        <MoreVertical size={16} />
                    </button>
                    
                    {showMenu && (
                        <div 
                            className="absolute top-full right-0 mt-1 w-52 rounded-xl border border-border shadow-lg bg-card overflow-hidden z-50 animate-in fade-in zoom-in-95 duration-100 origin-top-right"
                        >
                            {onOpenContact && (
                                <button
                                    onClick={() => { setShowMenu(false); onOpenContact(); }}
                                    className="w-full px-3 py-2.5 flex items-center gap-2.5 text-sm text-foreground hover:bg-muted/50 transition-colors"
                                >
                                    <UserRound className="w-3.5 h-3.5" />
                                    Dados do contacto
                                </button>
                            )}
                            {onTogglePin && (
                                <button
                                    onClick={() => { setShowMenu(false); onTogglePin(); }}
                                    className="w-full px-3 py-2.5 flex items-center gap-2.5 text-sm text-foreground hover:bg-muted/50 transition-colors"
                                >
                                    {conversation.pinned_at ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
                                    {conversation.pinned_at ? 'Desafixar conversa' : 'Fixar conversa'}
                                </button>
                            )}
                            <button
                                onClick={() => { onEditLead?.(); setShowMenu(false); }}
                                className="w-full px-3 py-2.5 flex items-center gap-2.5 text-sm text-foreground hover:bg-muted/50 transition-colors"
                            >
                                <Edit2 className="w-3.5 h-3.5" />
                                Editar lead
                            </button>
                            <div className="border-t border-border" />
                            <button
                                onClick={() => { setShowMenu(false); onDeleteConversation?.(); }}
                                className="w-full px-3 py-2.5 flex items-center gap-2.5 text-sm hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors text-red-600 dark:text-red-400"
                            >
                                <Trash2 className="w-3.5 h-3.5" />
                                Apagar conversa
                            </button>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
