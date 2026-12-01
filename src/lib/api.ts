import { GET_TIMEOUT_MS, loadCachedResponse, saveCachedResponse } from '@/app/lib/offlineCache';
import { ServerDownError, isServerDownResponse, reportServerDown, reportServerUp, timeoutSignal } from '@/app/lib/serverStatus';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000';

class ApiClient {
  private token: string | null = null;

  setToken(token: string) {
    this.token = token;
  }

  clearToken() {
    this.token = null;
  }

  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    // Auto-read token from localStorage (same key used by the rest of the app)
    const authToken = this.token || localStorage.getItem('leadflow_access_token');
    const headers: HeadersInit = {
      'Content-Type': 'application/json',
      ...(authToken && { Authorization: `Bearer ${authToken}` }),
      ...options.headers,
    };

    const isGet = (options.method || 'GET').toUpperCase() === 'GET';

    // Servidor inalcançável: um GET devolve a última cópia guardada no aparelho
    const serverDown = async (): Promise<T> => {
      if (isGet) {
        const cached = await loadCachedResponse(endpoint);
        if (cached) {
          reportServerDown(cached.savedAt);
          return cached.data as T;
        }
      }
      reportServerDown();
      throw new ServerDownError();
    };

    let response: Response;
    try {
      response = await fetch(`${API_URL}${endpoint}`, {
        ...options,
        headers,
        signal: options.signal ?? (isGet ? timeoutSignal(GET_TIMEOUT_MS) : undefined),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return serverDown();
    }

    const contentType = response.headers.get('content-type');
    if (isServerDownResponse(response.status, contentType)) return serverDown();

    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({}));
      if (isServerDownResponse(response.status, contentType, errorBody)) return serverDown();
      throw new Error(errorBody.message || errorBody.error || 'API Error');
    }

    // 204 (ex.: eliminar um fluxo) não traz corpo
    const data = response.status === 204 ? undefined : await response.json();
    reportServerUp();
    if (isGet) void saveCachedResponse(endpoint, data);
    return data as T;
  }

  private buildQuery(params?: Record<string, string | number | boolean | null | undefined>): string {
    if (!params) {
      return '';
    }

    const query = new URLSearchParams();

    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null) {
        query.append(key, String(value));
      }
    });

    const queryString = query.toString();
    return queryString ? `?${queryString}` : '';
  }

  auth = {
    login: (email: string, password: string) =>
      this.request('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      }),
    register: (data: any) =>
      this.request('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    logout: () => this.request('/api/auth/logout', { method: 'POST' }),
    me: () => this.request('/api/auth/me'),
  };

  leads = {
    list: (params?: Record<string, string | number | boolean | null | undefined>) =>
      this.request(`/api/leads${this.buildQuery(params)}`),
    get: (id: string) => this.request(`/api/leads/${id}`),
    create: (data: any) =>
      this.request('/api/leads', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: string, data: any) =>
      this.request(`/api/leads/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    delete: (id: string) => this.request(`/api/leads/${id}`, { method: 'DELETE' }),
    normalizeStatuses: () =>
      this.request('/api/leads/normalize-statuses', { method: 'POST' }),
    searchSimple: (q: string, limit = 20) =>
      this.request(`/api/leads/search-simple?q=${encodeURIComponent(q)}&limit=${limit}`),
    renameFunnelStage: (oldStatus: string, newStatus: string) =>
      this.request('/api/leads/funnel-stage/rename', {
        method: 'PUT', body: JSON.stringify({ oldStatus, newStatus })
      }),
    addLeadsToFunnelStage: (status: string, leadIds: string[]) =>
      this.request('/api/leads/funnel-stage/add-leads', {
        method: 'PUT', body: JSON.stringify({ status, leadIds })
      }),
    renameLeadTag: (oldTag: string, newTag: string) =>
      this.request('/api/leads/lead-tag/rename', {
        method: 'PUT', body: JSON.stringify({ oldTag, newTag })
      }),
    deleteLeadTag: (tagName: string) =>
      this.request(`/api/leads/lead-tag/${encodeURIComponent(tagName)}`, { method: 'DELETE' }),
    addLeadsToTag: (tag: string, leadIds: string[]) =>
      this.request('/api/leads/lead-tag/add-leads', {
        method: 'PUT', body: JSON.stringify({ tag, leadIds })
      }),
    /** Returns distinct statuses in the user's funnel: [{ value, count }] */
    funnelStages: () =>
      this.request<{ value: string; count: number }[]>('/api/leads/funnel-stages'),
  };

  contacts = {
    list: (params?: Record<string, string | number | boolean | null | undefined>) =>
      this.request(`/api/contacts${this.buildQuery(params)}`),
    get: (id: string) => this.request(`/api/contacts/${id}`),
    create: (data: any) =>
      this.request('/api/contacts', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: string, data: any) =>
      this.request(`/api/contacts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    delete: (id: string) => this.request(`/api/contacts/${id}`, { method: 'DELETE' }),
  };

  whatsapp = {
    sendMessage: (data: any) =>
      this.request('/api/whatsapp/send', { method: 'POST', body: JSON.stringify(data) }),
    getStatus: (instanceId: string) => this.request(`/api/whatsapp/status/${instanceId}`),
    getQrCode: (instanceId: string) => this.request(`/api/whatsapp/qr/${instanceId}`),
    createInstance: (data: any) =>
      this.request('/api/whatsapp/instance', { method: 'POST', body: JSON.stringify(data) }),
    listInstances: () => this.request('/api/whatsapp/instances'),
  };

  campaigns = {
    list: () => this.request('/api/campaigns'),
    get: (id: string) => this.request(`/api/campaigns/${id}`),
    create: (data: any) =>
      this.request('/api/campaigns', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: string, data: any) =>
      this.request(`/api/campaigns/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  };

  remarketing = {
    list: () => this.request<any[]>('/api/remarketing'),
    get: (id: string) => this.request<any>(`/api/remarketing/${id}`),
    analytics: () => this.request<any>('/api/remarketing/analytics'),
    create: (data: any) =>
      this.request<any>('/api/remarketing', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: string, data: any) =>
      this.request<any>(`/api/remarketing/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    toggle: (id: string) =>
      this.request<any>(`/api/remarketing/${id}/toggle`, { method: 'PATCH' }),
    duplicate: (id: string) =>
      this.request<any>(`/api/remarketing/${id}/duplicate`, { method: 'POST' }),
    delete: (id: string) =>
      this.request<void>(`/api/remarketing/${id}`, { method: 'DELETE' }),
    stats: (id: string) => this.request<any>(`/api/remarketing/${id}/stats`),
    enroll: (id: string, leadIds: string[]) =>
      this.request<{ enrolled: number; already: number; opted_out: number; no_channel: number; not_found: number }>(
        `/api/remarketing/${id}/enroll`, { method: 'POST', body: JSON.stringify({ lead_ids: leadIds }) },
      ),
    test: (id: string, leadId: string) =>
      this.request<any>(`/api/remarketing/${id}/test`, { method: 'POST', body: JSON.stringify({ lead_id: leadId }) }),
  };

  aiRemarketing = {
    insights: () => this.request<any>('/api/ai-remarketing/insights'),
    opportunities: () => this.request<any>('/api/ai-remarketing/opportunities'),
    reactivationFlow: (group?: string) => this.request<any>('/api/ai-remarketing/reactivation-flow', { method: 'POST', body: JSON.stringify({ group: group || 'stale' }) }),
    analyze: () => this.request<any>('/api/ai-remarketing/analyze', { method: 'POST' }),
    leadScore: (leadId: string) => this.request<any>(`/api/ai-remarketing/lead/${leadId}/score`),
    generateMessage: (data: { leadId: string; bucket?: string }) =>
      this.request<any>('/api/ai-remarketing/generate-message', { method: 'POST', body: JSON.stringify(data) }),
    sendMessage: (data: { leadId: string; content: string }) =>
      this.request<any>('/api/ai-remarketing/send-message', { method: 'POST', body: JSON.stringify(data) }),
  };

  metaConversions = {
    config: () => this.request<any>('/api/meta-conversions/config'),
    save: (data: Record<string, any>) =>
      this.request<any>('/api/meta-conversions/config', { method: 'PUT', body: JSON.stringify(data) }),
    test: () => this.request<any>('/api/meta-conversions/test', { method: 'POST' }),
    events: (status?: 'sent' | 'pending' | 'failed') =>
      this.request<any>(`/api/meta-conversions/events${this.buildQuery({ status })}`),
    /** Liga sem tokens: dataset da conta WhatsApp Business (Embedded Signup) */
    auto: (channelId?: string) =>
      this.request<any>('/api/meta-conversions/auto', { method: 'POST', body: JSON.stringify(channelId ? { channel_id: channelId } : {}) }),
    diagnose: () => this.request<{ checks: { key: string; ok: boolean; detail?: string }[]; events: string[] }>('/api/meta-conversions/diagnose'),
    audience: (stages: string[]) =>
      this.request<{ csv: string; count: number }>(`/api/meta-conversions/audience${this.buildQuery({ stages: stages.join(',') })}`),
  };

  messages = {
    list: (params?: Record<string, string | number | boolean | null | undefined>) =>
      this.request(`/api/messages${this.buildQuery(params)}`),
    send: (data: any) =>
      this.request('/api/messages', { method: 'POST', body: JSON.stringify(data) }),
  };

  analytics = {
    dashboard: () => this.request('/api/analytics/dashboard'),
    leads: () => this.request('/api/analytics/leads'),
    messages: () => this.request('/api/analytics/messages'),
  };
}

export const api = new ApiClient();
export default api;
