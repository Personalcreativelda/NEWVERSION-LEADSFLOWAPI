import axios from 'axios';
import { withOfflineCache } from '../../lib/axiosOffline';
import type { AgentAgenda } from '../../components/voice-agents/agentTemplates';
import type {
  VoiceAgent,
  CreateVoiceAgentInput,
  UpdateVoiceAgentInput,
  VoiceAgentCall,
  ElevenLabsVoice,
  ElevenLabsConvAIAgent,
  ElevenLabsPhoneNumber,
  AICallResult,
  ConvAIConversation,
  TestCallInput,
} from '../../types/voice-agents';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000';
const baseURL = API_URL.endsWith('/api') ? API_URL : `${API_URL}/api`;

// Axios instance with default configuration
const api = withOfflineCache(axios.create({
  baseURL,
  headers: {
    'Content-Type': 'application/json'
  }
}));

// Add auth token to requests
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('leadflow_access_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

export const voiceAgentsApi = {
  /**
   * Get user's voice agent settings
   */
  async getSettings(): Promise<{
    elevenlabs_configured: boolean;
    elevenlabs_api_key_preview: string | null;
    openai_configured: boolean;
    openai_api_key_preview: string | null;
    anthropic_configured: boolean;
    anthropic_api_key_preview: string | null;
    google_configured: boolean;
    google_api_key_preview: string | null;
    preferred_ai_model: string;
    voice_settings: Record<string, any>;
  }> {
    const response = await api.get('/voice-agents/settings');
    return response.data;
  },

  /**
   * Update user's voice agent settings
   */
  async updateSettings(data: {
    elevenlabs_api_key?: string | null;
    openai_api_key?: string | null;
    anthropic_api_key?: string | null;
    google_api_key?: string | null;
    preferred_ai_model?: string;
    voice_settings?: Record<string, any>;
  }): Promise<{ success: boolean; message: string }> {
    const response = await api.put('/voice-agents/settings', data);
    return response.data;
  },

  /**
   * Get all voice agents
   */
  async getAll(): Promise<VoiceAgent[]> {
    const response = await api.get('/voice-agents');
    return response.data;
  },

  /**
   * Get a specific voice agent
   */
  async getById(id: string): Promise<VoiceAgent> {
    const response = await api.get(`/voice-agents/${id}`);
    return response.data;
  },

  /**
   * Create a new voice agent
   */
  async create(data: CreateVoiceAgentInput): Promise<VoiceAgent> {
    const response = await api.post('/voice-agents', data);
    return response.data;
  },

  /**
   * Update a voice agent
   */
  async update(id: string, data: UpdateVoiceAgentInput): Promise<VoiceAgent> {
    const response = await api.put(`/voice-agents/${id}`, data);
    return response.data;
  },

  /**
   * Delete a voice agent
   */
  async delete(id: string): Promise<void> {
    await api.delete(`/voice-agents/${id}`);
  },

  /**
   * Toggle voice agent active status
   */
  async toggle(id: string, is_active: boolean): Promise<VoiceAgent> {
    const response = await api.post(`/voice-agents/${id}/toggle`, { is_active });
    return response.data;
  },

  /**
   * Make a test call with a voice agent
   */
  async testCall(id: string, data: TestCallInput): Promise<{ success: boolean; message: string; type?: string; call_url?: string }> {
    const response = await api.post(`/voice-agents/${id}/test-call`, data);
    return response.data;
  },

  /**
   * Get available ElevenLabs voices
   */
  async getElevenLabsVoices(): Promise<ElevenLabsVoice[]> {
    const response = await api.get('/voice-agents/providers/elevenlabs/voices');
    return response.data;
  },

  /**
   * Get call history for a voice agent
   */
  async getCallHistory(agentId: string): Promise<VoiceAgentCall[]> {
    // TODO: Implement this endpoint in the backend
    const response = await api.get(`/voice-agents/${agentId}/calls`);
    return response.data;
  },

  /**
   * Run diagnosis check to verify database schema
   */
  async diagnose(): Promise<any> {
    const response = await api.get('/voice-agents/diagnose');
    return response.data;
  },

  // ─── ElevenLabs Conversational AI (ConvAI) ──────────────────────────────────

  /**
   * List all Conversational AI agents in the user's ElevenLabs account.
   */
  async listConvAIAgents(): Promise<ElevenLabsConvAIAgent[]> {
    const response = await api.get('/voice-agents/elevenlabs/agents');
    return response.data.agents || [];
  },

  /**
   * Create a new Conversational AI agent in ElevenLabs directly from the platform.
   */
  async createConvAIAgent(data: {
    name: string;
    system_prompt: string;
    first_message: string;
    voice_id?: string;
    language?: string;
    llm?: string;
  }): Promise<{ success: boolean; agent: ElevenLabsConvAIAgent }> {
    const response = await api.post('/voice-agents/elevenlabs/agents', data);
    return response.data;
  },

  /**
   * List all registered SIP phone numbers in the user's ElevenLabs account.
   */
  async listPhoneNumbers(): Promise<ElevenLabsPhoneNumber[]> {
    const response = await api.get('/voice-agents/elevenlabs/phone-numbers');
    return response.data.phone_numbers || [];
  },

  /**
   * Register a Wavoip SIP trunk as a phone number in ElevenLabs.
   * ElevenLabs will use this to make outbound WhatsApp calls.
   */
  async registerSipTrunk(data: {
    label?: string;
    phone_number: string;
    sip_host: string;
    sip_username: string;
    sip_password: string;
  }): Promise<{ success: boolean; phone_number: ElevenLabsPhoneNumber }> {
    const response = await api.post('/voice-agents/elevenlabs/phone-numbers', data);
    return response.data;
  },

  /**
   * Delete a registered SIP phone number from ElevenLabs.
   */
  async deletePhoneNumber(phoneNumberId: string): Promise<void> {
    await api.delete(`/voice-agents/elevenlabs/phone-numbers/${phoneNumberId}`);
  },

  /**
   * Start an outbound AI call via ElevenLabs ConvAI + Wavoip SIP.
   * The agent must have elevenlabs_agent_id and phone_number_id configured.
   */
  async startAICall(agentId: string, data: { phone_number: string }): Promise<AICallResult> {
    const response = await api.post(`/voice-agents/${agentId}/call`, data);
    return response.data;
  },

  /**
   * Get the current status and transcript of an AI conversation.
   */
  async getConversation(conversationId: string): Promise<ConvAIConversation> {
    const response = await api.get(`/voice-agents/conversations/${conversationId}`);
    return response.data;
  },

  /** Chamadas do WhatsApp Business atendidas por agentes de voz */
  async getWhatsAppCalls(): Promise<WhatsAppCallsState> {
    const response = await api.get('/whatsapp-calls');
    return response.data;
  },

  async setWhatsAppCalls(channelId: string, data: { enabled: boolean; voice_agent_id: string | null }) {
    const response = await api.put(`/whatsapp-calls/${channelId}`, data);
    return response.data;
  },

  async getCallVoices(): Promise<CallVoice[]> {
    const response = await api.get('/whatsapp-calls/voices');
    return response.data?.voices || [];
  },

  async saveCallAgent(id: string | null, data: CallAgentInput) {
    const response = id
      ? await api.put(`/whatsapp-calls/agents/${id}`, data)
      : await api.post('/whatsapp-calls/agents', data);
    return response.data;
  },

  async deleteCallAgent(id: string) {
    const response = await api.delete(`/whatsapp-calls/agents/${id}`);
    return response.data;
  },

  /** O agente liga a um cliente */
  async startCall(data: { channel_id: string; voice_agent_id: string; to: string; greeting: string; purpose?: string }) {
    const response = await api.post('/whatsapp-calls/outbound', data);
    return response.data as { id: string };
  },

  /** O cliente autorizou chamadas deste número? */
  async getCallPermission(channelId: string, to: string): Promise<CallPermission> {
    const response = await api.get('/whatsapp-calls/permission', { params: { channel_id: channelId, to } });
    return response.data;
  },

  /** Pede autorização ao cliente por mensagem do WhatsApp */
  async requestCallPermission(channelId: string, to: string, text?: string) {
    const response = await api.post('/whatsapp-calls/permission', { channel_id: channelId, to, text });
    return response.data;
  },

  /** Foto do agente → URL para guardar no agente */
  async uploadAgentAvatar(file: File): Promise<string> {
    const form = new FormData();
    form.append('avatar', file);
    const response = await api.post('/whatsapp-calls/avatar', form, { headers: { 'Content-Type': 'multipart/form-data' } });
    return response.data.url;
  },

  /** Desligar uma chamada em curso */
  async hangupCall(id: string) {
    const response = await api.post(`/whatsapp-calls/calls/${id}/hangup`);
    return response.data;
  },

  /** Entrar numa chamada em curso (pessoa da equipa): oferta WebRTC → resposta da ponte */
  async joinCall(id: string, sdp: string): Promise<{ sdp: string }> {
    const response = await api.post(`/whatsapp-calls/calls/${id}/join`, { sdp }, { timeout: 30_000 });
    return response.data;
  },

  /** Clientes em linha à espera de uma pessoa da equipa */
  async waitingHuman(): Promise<{ waiting: { callId: string; name: string | null; phone: string; reason: string | null }[]; live: boolean }> {
    const response = await api.get('/whatsapp-calls/waiting', { noOffline: true } as any);
    return response.data;
  },

  /** Lista de números para o agente ligar */
  async createCallList(input: CallListInput): Promise<{ list_id: string; added: number; skipped: number; invalid: number }> {
    const response = await api.post('/whatsapp-calls/lists', input, { timeout: 60_000 });
    return response.data;
  },

  async cancelCallList(id: string): Promise<{ cancelled: number }> {
    const response = await api.delete(`/whatsapp-calls/lists/${id}`);
    return response.data;
  },

  async cancelCallback(id: string) {
    const response = await api.delete(`/whatsapp-calls/callbacks/${id}`);
    return response.data;
  },

  /** Som de fundo para ouvir antes de guardar (WAV, ~8 s) */
  async getAmbiencePreview(a: AgentAmbience): Promise<Blob> {
    const response = await api.get('/whatsapp-calls/ambience/preview', {
      params: { type: a.type, volume: a.volume, typing: a.typing ? '1' : '0' },
      responseType: 'blob',
      timeout: 90_000,
    });
    return response.data;
  },

  /** Gravação da chamada (MP3) */
  async getCallRecording(callId: string): Promise<Blob> {
    const response = await api.get(`/whatsapp-calls/calls/${callId}/audio`, { responseType: 'blob', timeout: 90_000 });
    return response.data;
  },
};

export interface CallAgentInput {
  name: string;
  instructions: string;
  greeting: string;
  voice_id: string;
  language: string;
  /** Ações ligadas (grupos: agenda, funil, etiquetas, contacto, mensagens, conversoes, equipa) */
  tools?: string[];
  agenda?: AgentAgenda;
  avatar_url?: string | null;
  /** Agente pronto de origem (o plano mínimo é verificado na API) */
  template_id?: string | null;
  /** Mensagem no WhatsApp com o combinado, depois da chamada */
  after_call_message?: boolean;
  /** Voltar a ligar quando o cliente não atende (até 2 vezes) */
  retry_no_answer?: boolean;
  /** Função na equipa (os colegas leem-na para saber quando passar a chamada) */
  role?: string;
  /** Colegas a quem este agente pode passar a chamada, sem o cliente notar */
  team?: string[];
  /** Som de fundo da chamada e teclado enquanto o agente usa as ações */
  ambience?: AgentAmbience;
  /** Passar a chamada a uma pessoa da equipa, que atende no LeadsFlow (ligado por omissão) */
  human_transfer?: boolean;
}

export interface CallListInput {
  channel_id: string;
  voice_agent_id: string;
  name?: string;
  numbers?: string[];
  tags?: string[];
  statuses?: string[];
  purpose: string;
  greeting?: string;
  permission_text?: string;
  permission_template?: { name: string; language: string; params: string[] } | null;
  start_at?: string;
}

export interface CallList {
  id: string;
  name: string | null;
  purpose: string | null;
  agent_name: string | null;
  created_at: string;
  total: number;
  pending: number;
  waiting: number;
  done: number;
  failed: number;
}

export interface AgentAmbience {
  type: 'none' | 'sala' | 'escritorio' | 'atendimento' | 'cafe';
  volume: 'baixo' | 'medio' | 'alto';
  typing: boolean;
}

export const DEFAULT_AMBIENCE: AgentAmbience = { type: 'none', volume: 'medio', typing: false };

export interface CallAgent extends CallAgentInput {
  id: string;
  ready: boolean;
  managed: boolean;
}

export interface CallVoice {
  voice_id: string;
  name: string;
  gender: string | null;
  accent: string | null;
  preview_url: string | null;
}

export interface WhatsAppCallsState {
  available: boolean;
  limit: number;
  plan: string;
  /** Plano mínimo de cada agente pronto */
  template_plans: Record<string, string>;
  channels: { id: string; name: string; phone: string | null; enabled: boolean; voice_agent_id: string | null }[];
  agents: CallAgent[];
  calls: {
    id: string; phone_number: string; status: string; duration_seconds: number | null; transcript: string | null;
    started_at: string | null; ended_at: string | null; caller_name: string | null; lead_id: string | null; agent_name: string | null;
    has_audio: boolean;
    direction: 'inbound' | 'outbound';
    reject_reason: string | null;
    purpose: string | null;
    /** O agente pediu uma pessoa (e se já alguém entrou) */
    human_requested_at: string | null;
    human_reason: string | null;
    human_joined_at: string | null;
  }[];
  usage: VoiceUsage | null;
  /** Chamadas agendadas por fazer */
  callbacks?: VoiceCallback[];
  /** Listas de chamadas (progresso) */
  lists?: CallList[];
}

export interface VoiceUsage {
  agents_limit: number;
  minutes_limit: number;      // -1 = sem limite
  call_max_minutes: number;
  used_seconds: number;
  remaining_seconds: number;  // -1 = sem limite
  period_start: string;
}

export interface CallPermission {
  status: 'no_permission' | 'temporary' | 'permanent' | string;
  expires_at: string | null;
  can_call: boolean;
  can_request: boolean;
}

export interface VoiceCallback {
  id: string;
  phone: string;
  scheduled_at: string;
  reason: string | null;
  source: 'requested' | 'retry' | 'list';
  status: 'pending' | 'waiting_permission' | 'calling';
  last_error: string | null;
  attempt: number;
  agent_name: string | null;
  lead_name: string | null;
}
