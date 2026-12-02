import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import * as speakeasy from 'speakeasy';
import { query } from '../database/connection';
import { config } from '../config/env';
import { emailService } from './email.service';
import { safeEqual } from '../utils/shared-secret';

const REFRESH_TOKEN_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days
const PASSWORD_RESET_TTL = 60 * 60 * 1000; // 1 hour
const EMAIL_CONFIRMATION_TTL = 24 * 60 * 60 * 1000; // 24 hours

// Demo/Admin accounts - Only use env vars for security
// These endpoints should be DISABLED in production
const getDemoAccount = () => ({
  email: process.env.DEMO_EMAIL || '',
  password: process.env.DEMO_PASSWORD || '',
  name: process.env.DEMO_NAME || 'Demo User',
  role: 'user',
});

const getAdminAccount = () => ({
  email: process.env.ADMIN_EMAIL || '',
  password: process.env.ADMIN_PASSWORD || '',
  name: process.env.ADMIN_NAME || 'Leadflow Admin',
  role: 'admin',
});

// Check if demo/admin setup is allowed (should be disabled in production)
const isSetupAllowed = () => {
  return process.env.ALLOW_SETUP === 'true';
};

interface DbUser {
  id: string;
  email: string;
  password_hash: string;
  name?: string;
  avatar_url?: string;
  role?: string;
  is_active: boolean;
  email_verified: boolean;
  plan?: string;
  subscription_plan?: string;
  subscription_status?: string;
  subscription_expires_at?: string;
  plan_expires_at?: string;
  plan_activated_at?: string;
  two_factor_enabled?: boolean;
  two_factor_secret?: string;
  two_factor_backup_codes?: string[];
}

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const parseSettingValue = <T>(value: unknown): T | null => {
  if (!value) {
    return null;
  }

  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }

  return value as T;
};

const sanitizeUser = (user: DbUser) => ({
  id: user.id,
  email: user.email,
  name: user.name,
  avatar_url: user.avatar_url,
  role: user.role,
  email_verified: user.email_verified,
  plan: (user.plan || user.subscription_plan || 'free').toLowerCase(),
  subscription_plan: (user.plan || user.subscription_plan || 'free').toLowerCase(),
  subscription_status: user.subscription_status || 'active',
  // Expose expiry under both naming conventions so all frontend code finds it
  planExpiresAt: user.plan_expires_at || user.subscription_expires_at || null,
  plan_expires_at: user.plan_expires_at || user.subscription_expires_at || null,
  plan_activated_at: user.plan_activated_at || null,
});

const buildSessionResponse = (user: DbUser, session: { accessToken: string; refreshToken: string; expiresAt: Date }) => ({
  user: sanitizeUser(user),
  session: {
    access_token: session.accessToken,
    refresh_token: session.refreshToken,
    expires_at: session.expiresAt.toISOString(),
    token_type: 'bearer',
  },
});

const safeHashEqual = (a: string, b: string) => safeEqual(a, b);

/** O token (iat em segundos) foi emitido depois da última troca de palavra-passe? */
export function isIssuedAfterPasswordChange(iat: number | undefined, changedAt: Date | string | null | undefined): boolean {
  if (!changedAt) return true;
  const changed = new Date(changedAt).getTime();
  if (!Number.isFinite(changed)) return true;
  return typeof iat === 'number' && iat >= Math.floor(changed / 1000);
}

/** Tentativas falhadas de códigos de 6 dígitos (2FA) por conta: no máximo 5 em 15 minutos */
const CODE_FAILURE_LIMIT = 5;
const CODE_FAILURE_WINDOW_MS = 15 * 60_000;
const codeFailures = new Map<string, number[]>();
function recentFailures(key: string): number[] {
  const now = Date.now();
  const list = (codeFailures.get(key) || []).filter((t) => now - t < CODE_FAILURE_WINDOW_MS);
  if (list.length) codeFailures.set(key, list); else codeFailures.delete(key);
  return list;
}
function recordFailure(key: string) {
  const list = recentFailures(key);
  list.push(Date.now());
  codeFailures.set(key, list);
  if (codeFailures.size > 50_000) codeFailures.clear();
}

/** Máximo de tentativas por código de recuperação/confirmação (depois o código deixa de valer) */
const MAX_CODE_ATTEMPTS = 5;
/** Máximo de pedidos de código de recuperação por conta e por hora */
const MAX_RESET_REQUESTS_PER_HOUR = 5;
const resetRequests = new Map<string, number[]>();

export class AuthService {
  private generateAccessToken(user: DbUser) {
    return jwt.sign(
      { userId: user.id, email: user.email, role: user.role },
      config.jwtSecret,
      { expiresIn: '24h' }
    );
  }

  private async createSession(user: DbUser, ip?: string, userAgent?: string) {
    const refreshToken = crypto.randomBytes(48).toString('hex');
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL);
    const tokenHash = hashToken(refreshToken);

    await query(
      'INSERT INTO sessions (user_id, token_hash, expires_at, ip_address, user_agent) VALUES ($1, $2, $3, $4, $5)',
      [user.id, tokenHash, expiresAt, ip || null, userAgent || null]
    );

    return {
      accessToken: this.generateAccessToken(user),
      refreshToken,
      expiresAt,
    };
  }

  private async getUserByEmail(email: string): Promise<DbUser | null> {
    const result = await query('SELECT * FROM users WHERE email = $1', [email.toLowerCase().trim()]);
    return result.rows[0] || null;
  }

  private async getUserById(id: string): Promise<DbUser | null> {
    const result = await query('SELECT * FROM users WHERE id = $1', [id]);
    return result.rows[0] || null;
  }

  private async upsertSystemUser(options: { email: string; password: string; name?: string; role?: string }) {
    const passwordHash = await bcrypt.hash(options.password, 12);
    const result = await query(
      `INSERT INTO users (email, password_hash, name, role, email_verified, email_proven, is_active)
       VALUES ($1, $2, $3, $4, true, true, true)
       ON CONFLICT (email) DO UPDATE SET
         password_hash = EXCLUDED.password_hash,
         name = COALESCE(EXCLUDED.name, users.name),
         role = EXCLUDED.role,
         email_verified = true,
         is_active = true,
         updated_at = NOW()
       RETURNING *`,
      [options.email.toLowerCase().trim(), passwordHash, options.name || null, options.role || 'user']
    );

    return result.rows[0] as DbUser;
  }

  async register(data: { email: string; password: string; metadata?: Record<string, any> }) {
    const email = data.email.toLowerCase().trim();
    const existing = await this.getUserByEmail(email);
    if (existing) {
      throw new Error('Email already registered');
    }

    const passwordHash = await bcrypt.hash(data.password, 12);
    const name = data.metadata?.name || data.metadata?.fullName || data.metadata?.nome || null;

    // Check if email confirmation is enabled
    const requiresConfirmation = process.env.REQUIRE_EMAIL_CONFIRMATION === 'true';

    const result = await query(
      `INSERT INTO users (email, password_hash, name, email_verified, is_active, plan_limits)
       VALUES ($1, $2, $3, $4, $5,
         COALESCE(
           (SELECT limits FROM plans WHERE id = 'free' AND is_active = true LIMIT 1),
           '{"leads": 100, "messages": 100, "massMessages": 200}'::jsonb
         )
       )
       RETURNING *`,
      [email, passwordHash, name, !requiresConfirmation, true]
    );

    const user = result.rows[0] as DbUser;

    // Send confirmation email if required
    if (requiresConfirmation) {
      // Generate 6-digit confirmation token
      const token = crypto.randomInt(100000, 999999).toString();
      const tokenHash = hashToken(token);
      const expiresAt = new Date(Date.now() + EMAIL_CONFIRMATION_TTL).toISOString();

      const value = JSON.stringify({ token_hash: tokenHash, expires_at: expiresAt });
      await query(
        `INSERT INTO settings (user_id, key, value)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [user.id, 'email_confirmation', value]
      );

      // Send confirmation email
      const appUrl = process.env.APP_URL || 'http://localhost:3000';
      try {
        await emailService.sendEmailConfirmation(email, token, appUrl);
        console.log(`[AuthService] Confirmation email sent to ${email}`);
      } catch (error) {
        console.error(`[AuthService] Failed to send confirmation email to ${email}:`, error);
      }

      // Return without session - user needs to confirm email
      return {
        success: true,
        requiresEmailConfirmation: true,
        user: sanitizeUser(user),
      };
    }

    // If confirmation not required, create session and send welcome email
    const session = await this.createSession(user);

    // Send welcome email
    try {
      await emailService.sendWelcomeEmail(email, name || 'User');
    } catch (error) {
      console.error(`[AuthService] Failed to send welcome email to ${email}:`, error);
    }

    return buildSessionResponse(user, session);
  }

  async login(email: string, password: string) {
    // Limite de falhas por conta: 10 em 15 minutos
    const failureKey = `login:${String(email || '').toLowerCase().trim()}`;
    if (recentFailures(failureKey).length >= 10) {
      throw new Error('Demasiadas tentativas. Aguarde 15 minutos e tente de novo.');
    }
    const user = await this.getUserByEmail(email);
    if (!user || !user.is_active) {
      recordFailure(failureKey);
      throw new Error('Invalid credentials');
    }

    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      recordFailure(failureKey);
      throw new Error('Invalid credentials');
    }
    codeFailures.delete(failureKey);

    // Check if email confirmation is required and not yet verified
    const requiresConfirmation = process.env.REQUIRE_EMAIL_CONFIRMATION === 'true';
    if (requiresConfirmation && !user.email_verified) {
      const error = new Error('Email não confirmado. Por favor, confirme seu email para continuar.') as Error & { code?: string };
      error.code = 'EMAIL_NOT_CONFIRMED';
      throw error;
    }

    // Check if 2FA is enabled — return temp token instead of full session
    if (user.two_factor_enabled) {
      const tempToken = jwt.sign(
        { user_id: user.id, purpose: 'two_factor_login' },
        config.jwtSecret,
        { expiresIn: '5m' }
      );
      return { requires_2fa: true as const, temp_token: tempToken };
    }

    const session = await this.createSession(user);
    return buildSessionResponse(user, session);
  }

  async verify2FALogin(tempToken: string, code: string) {
    let payload: { user_id: string; purpose: string };
    try {
      payload = jwt.verify(tempToken, config.jwtSecret) as { user_id: string; purpose: string };
    } catch {
      throw new Error('Token inválido ou expirado. Faça login novamente.');
    }

    if (payload.purpose !== 'two_factor_login') {
      throw new Error('Token inválido.');
    }

    const user = await this.getUserById(payload.user_id);
    if (!user || !user.is_active) {
      throw new Error('Usuário não encontrado.');
    }

    if (!user.two_factor_enabled || !user.two_factor_secret) {
      throw new Error('2FA não está ativado.');
    }

    // Limite de tentativas por conta (antes não havia: dava para tentar códigos sem parar)
    const failureKey = `2fa:${user.id}`;
    if (recentFailures(failureKey).length >= CODE_FAILURE_LIMIT) {
      throw new Error('Demasiadas tentativas. Aguarde 15 minutos e tente de novo.');
    }

    const verified = speakeasy.totp.verify({
      secret: user.two_factor_secret as string,
      encoding: 'base32',
      token: String(code || '').replace(/\s/g, ''),
      window: 2,
    });

    if (!verified) {
      recordFailure(failureKey);
      throw new Error('Código 2FA inválido. Verifique seu aplicativo autenticador.');
    }
    codeFailures.delete(failureKey);

    const session = await this.createSession(user);
    return buildSessionResponse(user, session);
  }

  async loginWithOAuth(data: { email: string; name?: string; avatar_url?: string; provider: string }) {
    const email = data.email.toLowerCase().trim();

    // Try to find existing user
    let user = await this.getUserByEmail(email);

    if (!user) {
      // Create new user with OAuth provider
      // Since there's no password for OAuth users, we generate a random one that can't be used
      const randomPassword = crypto.randomBytes(32).toString('hex');
      const passwordHash = await bcrypt.hash(randomPassword, 12);

      const result = await query(
        `INSERT INTO users (email, password_hash, name, avatar_url, email_verified, email_proven, is_active, plan_limits)
         VALUES ($1, $2, $3, $4, true, true, true,
           COALESCE(
             (SELECT limits FROM plans WHERE id = 'free' AND is_active = true LIMIT 1),
             '{"leads": 100, "messages": 100, "massMessages": 200}'::jsonb
           )
         )
         RETURNING *`,
        [email, passwordHash, data.name || null, data.avatar_url || null]
      );

      user = result.rows[0] as DbUser;
      console.log(`[Auth] Created new user via ${data.provider} OAuth:`, email);
    } else {
      // Conta criada com este email sem nunca o provar (registo sem confirmação): quem entra pelo Google
      // prova o email, por isso a palavra-passe e as sessões antigas deixam de valer. Antes, alguém podia
      // registar o email da vítima antes dela, esperar que entrasse com Google e usar a sua palavra-passe.
      if (!user.is_active) throw new Error('Conta desativada.');
      if ((user as any).email_proven === false) {
        const randomPassword = crypto.randomBytes(32).toString('hex');
        await query(
          `UPDATE users SET password_hash = $1, email_proven = true, email_verified = true, updated_at = NOW() WHERE id = $2`,
          [await bcrypt.hash(randomPassword, 12), user.id]
        );
        await this.passwordChanged(user.id);
        console.warn(`[Auth] Conta ${user.id} com email não provado: palavra-passe anulada ao entrar com ${data.provider}`);
        user = await this.getUserById(user.id) as DbUser;
      }
      // Update avatar and name if provided
      if (data.name || data.avatar_url) {
        await query(
          `UPDATE users SET
            name = COALESCE($1, name),
            avatar_url = COALESCE($2, avatar_url),
            subscription_plan = COALESCE(NULLIF(plan, ''), subscription_plan, 'free'),
            email_verified = true,
            updated_at = NOW()
           WHERE id = $3`,
          [data.name || null, data.avatar_url || null, user.id]
        );

        // Refresh user data
        user = await this.getUserById(user.id) as DbUser;
      }
      console.log(`[Auth] Existing user logged in via ${data.provider} OAuth:`, email);

      // 2FA ativo: o login com Google também pede o código (antes saltava-o)
      if (user.two_factor_enabled) {
        const tempToken = jwt.sign(
          { user_id: user.id, purpose: 'two_factor_login' },
          config.jwtSecret,
          { expiresIn: '5m' }
        );
        return { requires_2fa: true as const, temp_token: tempToken };
      }
    }

    const session = await this.createSession(user);
    return buildSessionResponse(user, session);
  }

  async refreshSession(refreshToken: string) {
    if (!refreshToken) {
      throw new Error('refresh_token is required');
    }

    const tokenHash = hashToken(refreshToken);
    const sessionResult = await query('SELECT * FROM sessions WHERE token_hash = $1', [tokenHash]);
    const sessionRow = sessionResult.rows[0];

    if (!sessionRow) {
      throw new Error('Invalid refresh token');
    }

    if (new Date(sessionRow.expires_at).getTime() < Date.now()) {
      await query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
      throw new Error('Session expired');
    }

    await query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);

    const user = await this.getUserById(sessionRow.user_id);
    if (!user || !user.is_active) {
      throw new Error('User not found');
    }

    const session = await this.createSession(user, sessionRow.ip_address, sessionRow.user_agent);
    return buildSessionResponse(user, session);
  }

  async updatePassword(userId: string, newPassword: string) {
    const passwordHash = await bcrypt.hash(newPassword, 12);
    await query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, userId]);
    await this.passwordChanged(userId);
  }

  /**
   * Depois de trocar a palavra-passe: as sessões (refresh) acabam e os tokens de acesso emitidos antes
   * deixam de valer (validateToken compara com password_changed_at). Antes quem já tinha uma sessão
   * continuava dentro depois de a vítima mudar a palavra-passe. Com issueSession devolve uma sessão nova
   * para quem fez a troca continuar dentro.
   */
  async passwordChanged(userId: string, issueSession = false) {
    await query('UPDATE users SET password_changed_at = NOW(), updated_at = NOW() WHERE id = $1', [userId]);
    await query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    if (!issueSession) return null;
    const user = await this.getUserById(userId);
    if (!user || !user.is_active) return null;
    return buildSessionResponse(user, await this.createSession(user)).session;
  }

  async logout(refreshToken?: string) {
    if (!refreshToken) {
      return true;
    }

    const tokenHash = hashToken(refreshToken);
    await query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
    return true;
  }

  /** Utilizador ativo (sem campos sensíveis) — usado pelos tokens da API pública */
  async getActiveUser(userId: string) {
    const user = await this.getUserById(userId);
    return user && user.is_active ? sanitizeUser(user) : null;
  }

  async validateToken(token: string) {
    try {
      const payload = jwt.verify(token, config.jwtSecret) as { userId: string; iat?: number };
      const user = await this.getUserById(payload.userId);
      if (!user || !user.is_active) {
        return null;
      }
      // Token emitido antes da última troca de palavra-passe já não vale
      if (!isIssuedAfterPasswordChange(payload.iat, (user as any).password_changed_at)) return null;
      return sanitizeUser(user);
    } catch {
      return null;
    }
  }

  async requestPasswordReset(email: string) {
    const user = await this.getUserByEmail(email);
    if (!user) {
      // Don't reveal if user exists
      console.log(`[AuthService] Password reset requested for non-existent email: ${email}`);
      return;
    }

    // No máximo 5 códigos por hora por conta (cada código aceita 5 tentativas): adivinhar deixa de ser viável
    const now = Date.now();
    const recent = (resetRequests.get(user.id) || []).filter((t) => now - t < 60 * 60_000);
    if (recent.length >= MAX_RESET_REQUESTS_PER_HOUR) {
      console.warn(`[AuthService] Demasiados pedidos de recuperação para ${user.id}`);
      return;
    }
    recent.push(now);
    resetRequests.set(user.id, recent);
    if (resetRequests.size > 50_000) resetRequests.clear();

    // Generate 6-digit token for easier user input
    const token = crypto.randomInt(100000, 1000000).toString();
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL).toISOString();

    const value = JSON.stringify({ token_hash: tokenHash, expires_at: expiresAt, attempts: 0 });
    await query(
      `INSERT INTO settings (user_id, key, value)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [user.id, 'password_reset', value]
    );

    // Send password reset email
    const appUrl = process.env.APP_URL || 'http://localhost:3000';
    try {
      await emailService.sendPasswordReset(email, token, appUrl);
      console.log(`[AuthService] Password reset email sent to ${email}`);
    } catch (error) {
      console.error(`[AuthService] Failed to send password reset email to ${email}:`, error);
      // Don't throw error - we don't want to reveal if email sending failed
    }
  }

  async completePasswordReset(email: string, token: string, newPassword: string) {
    const user = await this.getUserByEmail(email);
    if (!user) {
      throw new Error('User not found');
    }

    const settingsResult = await query(
      'SELECT value FROM settings WHERE user_id = $1 AND key = $2',
      [user.id, 'password_reset']
    );
    const settingsRow = settingsResult.rows[0];

    if (!settingsRow?.value) {
      throw new Error('Reset token not found');
    }

    const parsed = parseSettingValue<{ token_hash: string; expires_at: string; attempts?: number }>(settingsRow.value);
    if (!parsed) {
      throw new Error('Reset token not found');
    }

    const { token_hash: storedHash, expires_at: expiresAt } = parsed;
    if (!storedHash || !expiresAt || new Date(expiresAt).getTime() < Date.now()) {
      throw new Error('Reset token expired');
    }

    if (!safeHashEqual(storedHash, hashToken(String(token || '')))) {
      await this.countCodeFailure(user.id, 'password_reset', parsed);
      throw new Error('Invalid reset token');
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    // O código chegou ao email: o email fica provado
    await query('UPDATE users SET password_hash = $1, email_proven = true WHERE id = $2', [passwordHash, user.id]);
    await query('DELETE FROM settings WHERE user_id = $1 AND key = $2', [user.id, 'password_reset']);
    await this.passwordChanged(user.id);
  }

  /** Conta uma tentativa errada de um código guardado em settings; à 5.ª o código é apagado */
  private async countCodeFailure(userId: string, key: string, parsed: Record<string, any>) {
    const attempts = (Number(parsed.attempts) || 0) + 1;
    if (attempts >= MAX_CODE_ATTEMPTS) {
      await query('DELETE FROM settings WHERE user_id = $1 AND key = $2', [userId, key]);
      return;
    }
    await query(
      'UPDATE settings SET value = $3, updated_at = NOW() WHERE user_id = $1 AND key = $2',
      [userId, key, JSON.stringify({ ...parsed, attempts })],
    );
  }

  async verifyEmail(email: string) {
    const user = await this.getUserByEmail(email);
    if (!user) {
      throw new Error('User not found');
    }
    await query('UPDATE users SET email_verified = true WHERE id = $1', [user.id]);
  }

  async verifySignupOtp(email: string, token: string) {
    const user = await this.getUserByEmail(email);
    if (!user) {
      throw new Error('User not found');
    }

    // Get confirmation token from settings
    const settingsResult = await query(
      'SELECT value FROM settings WHERE user_id = $1 AND key = $2',
      [user.id, 'email_confirmation']
    );
    const settingsRow = settingsResult.rows[0];

    if (!settingsRow?.value) {
      throw new Error('Confirmation token not found');
    }

    const parsed = parseSettingValue<{ token_hash: string; expires_at: string; attempts?: number }>(settingsRow.value);
    if (!parsed) {
      throw new Error('Confirmation token not found');
    }

    const { token_hash: storedHash, expires_at: expiresAt } = parsed;
    if (!storedHash || !expiresAt || new Date(expiresAt).getTime() < Date.now()) {
      throw new Error('Confirmation token expired');
    }

    if (!safeHashEqual(storedHash, hashToken(String(token || '')))) {
      await this.countCodeFailure(user.id, 'email_confirmation', parsed);
      throw new Error('Invalid confirmation token');
    }

    // Mark email as verified and clean up token
    await query('UPDATE users SET email_verified = true, email_proven = true WHERE id = $1', [user.id]);
    await query('DELETE FROM settings WHERE user_id = $1 AND key = $2', [user.id, 'email_confirmation']);

    // Send welcome email
    try {
      await emailService.sendWelcomeEmail(email, user.name || 'User');
    } catch (error) {
      console.error(`[AuthService] Failed to send welcome email to ${email}:`, error);
    }

    console.log(`[AuthService] Email verified for ${email}`);
  }

  async resendConfirmation(email: string) {
    const user = await this.getUserByEmail(email);
    if (!user) {
      throw new Error('User not found');
    }

    if (user.email_verified) {
      throw new Error('Email already verified');
    }

    // Generate new 6-digit confirmation token
    const token = crypto.randomInt(100000, 999999).toString();
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + EMAIL_CONFIRMATION_TTL).toISOString();

    const value = JSON.stringify({ token_hash: tokenHash, expires_at: expiresAt });
    await query(
      `INSERT INTO settings (user_id, key, value)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [user.id, 'email_confirmation', value]
    );

    // Send confirmation email
    const appUrl = process.env.APP_URL || 'http://localhost:3000';
    try {
      await emailService.sendEmailConfirmation(email, token, appUrl);
      console.log(`[AuthService] Confirmation email resent to ${email}`);
    } catch (error) {
      console.error(`[AuthService] Failed to resend confirmation email to ${email}:`, error);
      throw new Error('Failed to send confirmation email');
    }

    return true;
  }

  async setupDemoAccount() {
    if (!isSetupAllowed()) {
      throw new Error('Setup endpoints are disabled. Set ALLOW_SETUP=true to enable.');
    }

    const demoAccount = getDemoAccount();
    if (!demoAccount.email || !demoAccount.password) {
      throw new Error('Demo account credentials not configured. Set DEMO_EMAIL and DEMO_PASSWORD env vars.');
    }

    const user = await this.upsertSystemUser(demoAccount);
    return {
      success: true,
      needsWait: false,
      user: sanitizeUser(user),
      credentials: {
        email: demoAccount.email,
        password: demoAccount.password,
      },
    };
  }

  async setupAdminAccount() {
    if (!isSetupAllowed()) {
      throw new Error('Setup endpoints are disabled. Set ALLOW_SETUP=true to enable.');
    }

    const adminAccount = getAdminAccount();
    if (!adminAccount.email || !adminAccount.password) {
      throw new Error('Admin account credentials not configured. Set ADMIN_EMAIL and ADMIN_PASSWORD env vars.');
    }

    const user = await this.upsertSystemUser(adminAccount);
    return {
      success: true,
      user: sanitizeUser(user),
      credentials: {
        email: adminAccount.email,
        password: adminAccount.password,
      },
    };
  }
}

const authService = new AuthService();

export const loginWithEmail = (email: string, password: string) => authService.login(email, password);
export const verify2FALogin = (tempToken: string, code: string) => authService.verify2FALogin(tempToken, code);
export const loginWithOAuth = (data: { email: string; name?: string; avatar_url?: string; provider: string }) =>
  authService.loginWithOAuth(data);
export const registerWithEmail = (email: string, password: string, metadata?: Record<string, any>) =>
  authService.register({ email, password, metadata });
export const logoutSession = (refreshToken?: string) => authService.logout(refreshToken);
export const refreshSession = (refreshToken: string) => authService.refreshSession(refreshToken);
export const requestPasswordReset = (email: string, _redirectTo?: string) => authService.requestPasswordReset(email);
export const resetPasswordWithToken = (email: string, token: string, password: string) =>
  authService.completePasswordReset(email, token, password);
export const updatePassword = (userId: string, password: string) => authService.updatePassword(userId, password);
/** Depois de trocar a palavra-passe: acaba as sessões antigas; com issueSession devolve uma nova */
export const passwordChanged = (userId: string, issueSession = false) => authService.passwordChanged(userId, issueSession);
export const verifySignupOtp = (email: string, token: string) => authService.verifySignupOtp(email, token);
export const resendSignupConfirmation = (email: string) => authService.resendConfirmation(email);
export const setupDemoAccount = () => authService.setupDemoAccount();
export const setupAdminAccount = () => authService.setupAdminAccount();

export { authService };
