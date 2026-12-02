import { useState, useEffect, useRef } from 'react';
import { Input } from '../ui/input';
import { Mail, Lock, AlertCircle, Eye, EyeOff, Zap, Star } from 'lucide-react';
import { authApi } from '../../utils/api';
import { AppModal } from '../base/AppModal';
import { AppButton } from '../base/AppButton';
import { EmailCodeStep, useAuthColors } from './AuthShared';

const API_URL = import.meta.env.VITE_API_URL || 'https://api.leadsflowapi.com';


interface RatingSummary {
  average: number;
  total: number;
  reviews: { stars: number; message: string; user_name: string; created_at: string }[];
}

// Google icon SVG
const GoogleIcon = () => (
  <svg className="w-5 h-5" viewBox="0 0 24 24">
    <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
    <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
    <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/>
    <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/>
  </svg>
);

interface LoginPageProps {
  onSuccess: () => void;
  onSwitchToSignup: () => void;
  onForgotPassword?: () => void;
  onBackToHome?: () => void;
}

// ✅ TIPOS DE ERRO
type ErrorType = 'invalid_credentials' | 'not_found' | 'rate_limit' | 'network' | 'validation' | 'general';

interface ErrorState {
  message: string;
  type: ErrorType;
}


export default function LoginPage({ onSuccess, onSwitchToSignup, onForgotPassword }: LoginPageProps) {
  const c = useAuthColors();
  const [ratings, setRatings] = useState<RatingSummary | null>(null);
  const [, setCurrentReview] = useState(0);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<ErrorState | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});
  const [loading, setLoading] = useState(false);
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [resetEmail, setResetEmail] = useState('');
  const [resetSuccess, setResetSuccess] = useState(false);
  const [debugMode, setDebugMode] = useState(false);
  const [, setKeyPresses] = useState<number[]>([]);
  const [showPassword, setShowPassword] = useState(false);
  const [verificationModalOpen, setVerificationModalOpen] = useState(false);
  const [verificationEmail, setVerificationEmail] = useState('');
  const [pendingCredentials, setPendingCredentials] = useState<{ email: string; password: string } | null>(null);

  // Rate limiting
  const MAX_ATTEMPTS = 5;
  const LOCKOUT_SECONDS = 30;
  const [failedAttempts, setFailedAttempts] = useState(0);
  const [lockUntil, setLockUntil] = useState<number | null>(null);
  const [lockCountdown, setLockCountdown] = useState(0);

  // 2FA
  const [show2FAModal, setShow2FAModal] = useState(false);
  const [twoFACode, setTwoFACode] = useState('');
  const [twoFATempToken, setTwoFATempToken] = useState('');
  const [twoFAStatus, setTwoFAStatus] = useState<'idle' | 'loading'>('idle');
  const [twoFAError, setTwoFAError] = useState<string | null>(null);
  
  // ✅ REF para foco em erros (acessibilidade)
  const errorRef = useRef<HTMLDivElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const verificationInputRef = useRef<HTMLInputElement>(null);
  const twoFAInputRef = useRef<HTMLInputElement>(null);

  // Entrou pelo Google numa conta com 2FA: pedir o código (o App guardou o token temporário)
  useEffect(() => {
    let pending: string | null = null;
    try {
      pending = sessionStorage.getItem('leadflow_pending_2fa');
      if (pending) sessionStorage.removeItem('leadflow_pending_2fa');
    } catch { /* sem armazenamento */ }
    if (!pending) return;
    setTwoFATempToken(pending);
    setTwoFACode('');
    setTwoFAError(null);
    setTwoFAStatus('idle');
    setShow2FAModal(true);
  }, []);

  // Add keyboard listener
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key && e.key.toLowerCase() === 'd') {
        const now = Date.now();
        setKeyPresses(prev => {
          const newPresses = [...prev, now].filter(t => now - t < 1000);
          
          if (newPresses.length >= 3) {
            setDebugMode(true);
            console.log('🔧 Debug mode activated!');
            return [];
          }
          
          return newPresses;
        });
      }
    };
    
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  // Fetch real ratings summary
  useEffect(() => {
    fetch(`${API_URL}/api/feedback/summary`)
      .then(r => r.json())
      .then(data => { if (data.success) setRatings(data); })
      .catch(() => {});
  }, []);

  // Auto-rotate reviews
  useEffect(() => {
    if (!ratings?.reviews?.length) return;
    const t = setInterval(() => {
      setCurrentReview(prev => (prev + 1) % ratings.reviews.length);
    }, 4000);
    return () => clearInterval(t);
  }, [ratings?.reviews?.length]);

  // ✅ Focar no erro quando aparecer (acessibilidade)
  useEffect(() => {
    if (error && errorRef.current) {
      errorRef.current.focus();
    }
  }, [error]);

  useEffect(() => {
    if (verificationModalOpen) {
      const timeout = setTimeout(() => {
        verificationInputRef.current?.focus();
      }, 120);
      return () => clearTimeout(timeout);
    }
  }, [verificationModalOpen]);

  // Lockout countdown
  useEffect(() => {
    if (!lockUntil) return;
    const interval = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((lockUntil - Date.now()) / 1000));
      setLockCountdown(remaining);
      if (remaining === 0) {
        setLockUntil(null);
        setFailedAttempts(0);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [lockUntil]);

  // Focus 2FA input when modal opens
  useEffect(() => {
    if (show2FAModal) {
      const timeout = setTimeout(() => twoFAInputRef.current?.focus(), 120);
      return () => clearTimeout(timeout);
    }
  }, [show2FAModal]);

  // ✅ VALIDAÇÃO DE EMAIL
  const validateEmail = (email: string): boolean => {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
  };

  // ✅ LIMPAR ERROS quando usuário digitar
  const handleEmailChange = (value: string) => {
    setEmail(value);
    if (error) setError(null);
    if (fieldErrors.email) setFieldErrors(prev => ({ ...prev, email: undefined }));
  };

  const handlePasswordChange = (value: string) => {
    setPassword(value);
    if (error) setError(null);
    if (fieldErrors.password) setFieldErrors(prev => ({ ...prev, password: undefined }));
  };

  // ✅ VALIDAÇÃO DOS CAMPOS
  const validateForm = (): boolean => {
    const errors: { email?: string; password?: string } = {};
    
    if (!email.trim()) {
      errors.email = 'Por favor, insira seu email';
    } else if (!validateEmail(email)) {
      errors.email = 'Por favor, insira um email válido';
    }
    
    if (!password.trim()) {
      errors.password = 'A senha é obrigatória';
    } else if (password.length < 6) {
      errors.password = 'A senha deve ter no mínimo 6 caracteres';
    }
    
    setFieldErrors(errors);
    
    // Focar no primeiro campo com erro
    if (errors.email) {
      emailRef.current?.focus();
    } else if (errors.password) {
      passwordRef.current?.focus();
    }
    
    return Object.keys(errors).length === 0;
  };

  // Debug: Setup test account
  const handleDebugSetup = async () => {
    setError(null);
    setLoading(true);
    
    try {
      console.log('🧪 Creating test account via backend...');
      const response = await authApi.setupDemo();
      
      if (response.success) {
        console.log('✅ Test account created successfully');
        // Auto-fill credentials
        setEmail('demo@leadflow.com');
        setPassword('demo123456');
        
        // If the response indicates we need to wait, show message
        if (response.needsWait) {
          setError({ message: 'Conta de teste criada. Aguarde 10 segundos e clique em "Entrar".\n\nEmail: demo@leadflow.com\nSenha: demo123456', type: 'general' });
          setLoading(false);
          return;
        }
        
        // Try to login after delay
        console.log('Waiting 3 seconds before attempting login...');
        setTimeout(async () => {
          try {
            console.log('Attempting auto-login...');
            await authApi.signin('demo@leadflow.com', 'demo123456');
            onSuccess();
          } catch (loginErr: any) {
            console.error('Auto-login failed:', loginErr);
            setError({ message: 'Conta criada. Clique em "Entrar" para acessar.\n\nEmail: demo@leadflow.com\nSenha: demo123456', type: 'general' });
            setLoading(false);
          }
        }, 3000);
      }
    } catch (err: any) {
      console.error('Debug setup error:', err);
      setError({ message: 'Erro ao criar conta de teste: ' + err.message, type: 'general' });
      setLoading(false);
    }
  };

  // Setup Admin Account
  const handleAdminSetup = async () => {
    setError(null);
    setLoading(true);
    
    try {
      console.log('🔐 Creating admin account via backend...');
      const response = await authApi.setupAdmin();

      if (!response?.success) {
        throw new Error(response?.error || 'Admin setup failed');
      }

      console.log('✅ Backend says admin account ready');

      // Auto-fill credentials
      setEmail('admin@leadflow.com');
      setPassword('admin123456');

      // Show success message
      setError({ message: 'Conta admin criada/atualizada!\n\n Email: admin@leadflow.com\n Palavra-passe: admin123456\n\n Fazendo login em 6 segundos...', type: 'general' });

      // Wait 6 seconds then try login
      console.log('Waiting 6 seconds before login attempt...');
      setTimeout(async () => {
        try {
          console.log('>>> Attempting admin login...');
          const loginResponse = await authApi.signin('admin@leadflow.com', 'admin123456');
          console.log('>>> Login response:', loginResponse);

          if (loginResponse.success) {
            console.log('✅✅✅ Auto-login successful!');
            onSuccess();
          } else {
            throw new Error('Login returned false');
          }
        } catch (loginErr: any) {
          console.error('❌ Auto-login failed:', loginErr);
          setError({ message: 'Conta admin criada!\n\n Email: admin@leadflow.com\n Palavra-passe: admin123456\n\n Os campos estão preenchidos - clique em "Sign in"', type: 'general' });
          setLoading(false);
        }
      }, 6000);
    } catch (err: any) {
      console.error('❌ Admin setup error:', err);
      setError({ message: 'Erro:\n' + (err.message || 'Não foi possível criar a conta admin.'), type: 'general' });
      setLoading(false);
    }
  };

  const handleEmailLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    // Rate limit check
    if (lockUntil && Date.now() < lockUntil) {
      setError({ message: `Muitas tentativas incorretas. Aguarde ${lockCountdown}s para tentar novamente.`, type: 'rate_limit' });
      setLoading(false);
      return;
    }

    if (!validateForm()) {
      setLoading(false);
      return;
    }

    const trimmedEmail = email.trim();

    try {
      const response = await authApi.signin(trimmedEmail, password);

      // 2FA required
      if ('requires_2fa' in response && response.requires_2fa) {
        setTwoFATempToken(response.temp_token);
        setTwoFACode('');
        setTwoFAError(null);
        setTwoFAStatus('idle');
        setShow2FAModal(true);
        setLoading(false);
        return;
      }

      if (response.success) {
        setFailedAttempts(0);
        setLockUntil(null);
        setVerificationModalOpen(false);
        setPendingCredentials(null);
        onSuccess();
      }
    } catch (err: any) {
      const errorMessage = err.message || 'Erro ao fazer login';
      const errorCode = (err as any)?.code ? String((err as any).code) : '';
      
      console.error('Login error details:', err);
      
      const normalizedMessage = errorMessage.toLowerCase();
      if (errorCode === 'EMAIL_NOT_CONFIRMED' ||
          normalizedMessage.includes('email não confirmado') ||
          normalizedMessage.includes('email not confirmed')) {
        setPendingCredentials({ email: trimmedEmail, password });
        setVerificationEmail(trimmedEmail);
        setVerificationModalOpen(true);
        setError(null);
        return;
      }

      // Check if it's invalid credentials and suggest creating account
      if (errorMessage.includes('Invalid login credentials') ||
          errorMessage.includes('Invalid credentials') ||
          errorMessage.includes('Email ou senha incorretos') ||
          normalizedMessage.includes('wrong password') ||
          normalizedMessage.includes('senha incorreta')) {
        const newAttempts = failedAttempts + 1;
        setFailedAttempts(newAttempts);
        if (newAttempts >= MAX_ATTEMPTS) {
          const until = Date.now() + LOCKOUT_SECONDS * 1000;
          setLockUntil(until);
          setLockCountdown(LOCKOUT_SECONDS);
          setError({ message: `Muitas tentativas incorretas. Aguarde ${LOCKOUT_SECONDS} segundos para tentar novamente.`, type: 'rate_limit' });
        } else {
          setError({
            message: `Email ou palavra-passe incorretos. ${MAX_ATTEMPTS - newAttempts} tentativa${MAX_ATTEMPTS - newAttempts === 1 ? '' : 's'} restante${MAX_ATTEMPTS - newAttempts === 1 ? '' : 's'}.`,
            type: 'invalid_credentials',
          });
        }
      } else if (errorMessage.includes('não encontrado') || errorMessage.includes('not found')) {
        setError({ message: 'Email não encontrado. Por favor, crie uma conta clicando em "Criar conta".', type: 'not_found' });
      } else if (errorMessage.includes('Backend indisponível') || /servidor/i.test(errorMessage)) {
        setError({ message: errorMessage, type: 'network' });
      } else {
        setError({ message: errorMessage, type: 'general' });
      }
    } finally {
      setLoading(false);
    }
  };

  const handleForgotPassword = async () => {
    console.log('[Forgot Password] 📧 Starting password reset flow...');
    console.log('[Forgot Password] Email:', resetEmail);
    
    if (!resetEmail.trim()) {
      console.log('[Forgot Password] ❌ Empty email');
      setError({ message: 'Por favor, insira seu email.', type: 'validation' });
      return;
    }
    
    setError(null);
    setLoading(true);

    try {
      // Use the exact current URL without hash for better reliability
      const baseUrl = window.location.origin + window.location.pathname;
      const redirectUrl = `${baseUrl}#type=recovery`;
      
      console.log('[Forgot Password] 📍 Base URL:', baseUrl);
      console.log('[Forgot Password] 📍 Redirect URL:', redirectUrl);
      console.log('[Forgot Password] 📤 Sending reset email via API...');
      
      await authApi.requestPasswordReset(resetEmail, redirectUrl);
      
      console.log('[Forgot Password] ✅ Email sent successfully!');
      
      // ✅ SET FLAG to help detect password reset flow when user returns from email
      sessionStorage.setItem('password_reset_requested', 'true');
      console.log('[Forgot Password] ✅ Set password_reset_requested flag in sessionStorage');
      
      setResetSuccess(true);
      console.log('[Forgot Password] ✅ Showing success message...');
      
      setTimeout(() => {
        console.log('[Forgot Password] ✅ Closing modal...');
        setShowForgotPassword(false);
        setResetSuccess(false);
        setResetEmail('');
      }, 3000);
    } catch (err: any) {
      console.error('[Forgot Password] ❌ Error:', err);
      setError({ message: err.message || 'Erro ao enviar email de recuperação', type: 'general' });
    } finally {
      setLoading(false);
    }
  };

  const handle2FASubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = twoFACode.trim();
    if (trimmed.length < 6) { setTwoFAError('Digite os 6 dígitos do seu autenticador.'); return; }
    setTwoFAStatus('loading');
    setTwoFAError(null);
    try {
      const response = await authApi.verify2FALogin(twoFATempToken, trimmed);
      if (response.success) {
        setShow2FAModal(false);
        setFailedAttempts(0);
        setLockUntil(null);
        onSuccess();
      }
    } catch (err: any) {
      setTwoFAError(err.message || 'Código inválido. Tente novamente.');
      setTwoFAStatus('idle');
    }
  };

  const handleGoogleSignIn = async () => {
    setError(null);
    setLoading(true);

    try {
      await authApi.signInWithGoogle();
      // OAuth will redirect, so no need to call onSuccess here
    } catch (err: any) {
      console.error('Google sign-in error:', err);
      setError({
        message: err.message || 'Não foi possível entrar com o Google.',
        type: 'general',
      });
      setLoading(false);
    }
  };

  const FONT = 'var(--font-sans)';

  // Conta por confirmar: a mesma página, com o código de 6 dígitos (e entra logo a seguir)
  if (verificationModalOpen && verificationEmail) {
    return (
      <EmailCodeStep
        email={verificationEmail}
        password={pendingCredentials?.password}
        onVerified={() => { setVerificationModalOpen(false); setPendingCredentials(null); onSuccess(); }}
        onBack={() => { setVerificationModalOpen(false); setPendingCredentials(null); }}
      />
    );
  }

  return (
    <div className="min-h-[100dvh] relative flex items-center justify-center py-6 sm:py-16 px-4 overflow-hidden"
      style={{ background: 'transparent', fontFamily: FONT }}>

      {/* ── CARD + LOGO (coluna centrada) ─────────────────────────── */}
      <div className="relative z-10 w-full max-w-[520px] flex flex-col">

        {/* Logo — acima do card, alinhado à esquerda */}
        <div className="flex items-center gap-2.5 mb-5 sm:mb-8">
          <div className="w-9 h-9 rounded-[10px] flex items-center justify-center"
            style={{ background: '#2563EB' }}>
            <Zap className="w-5 h-5 text-white" />
          </div>
          <span className="text-[19px] font-semibold text-white tracking-tight">LeadsFlow</span>
        </div>

        <div className="rounded-[12px] p-6 sm:p-10"
          style={{
            background: c.card,
            border: `1px solid ${c.cardBorder}`,
            boxShadow: '0 4px 16px rgba(0,0,0,0.08), 0 8px 32px rgba(0,0,0,0.06)',
            backdropFilter: 'blur(20px)',
          }}>

          {/* Title */}
          <h1 className="font-serif text-[28px] leading-[36px] sm:text-[32px] sm:leading-[40px] font-medium mb-6 sm:mb-8" style={{ color: c.title }}>
            Entrar na conta
          </h1>

          {/* Error */}
          {error && (
            <div ref={errorRef} role="alert" aria-live="assertive" tabIndex={-1}
              className="mb-5 p-4 rounded-[8px] flex items-start gap-3 animate-in fade-in duration-200"
              style={{
                background: error.type === 'rate_limit' ? c.warnBg : c.errorBg,
                border: `1px solid ${error.type === 'rate_limit' ? 'rgba(204,75,0,0.3)' : 'rgba(230,25,71,0.3)'}`,
              }}>
              <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" style={{ color: error.type === 'rate_limit' ? c.warnText : c.errorIcon }} />
              <p className="text-[13px] leading-[18px] whitespace-pre-line" style={{ color: error.type === 'rate_limit' ? c.warnText : c.errorText, fontWeight: 400 }}>
                {error.message}
              </p>
            </div>
          )}

          {/* Form */}
          <form onSubmit={handleEmailLogin} className="space-y-4 sm:space-y-5 mb-5 sm:mb-6">
            {/* Email */}
            <div>
              <label htmlFor="email" style={{ display: 'block', fontSize: '14px', color: c.label, marginBottom: '8px', fontWeight: 500 }}>Email</label>
              <Input ref={emailRef} id="email" type="email" autoComplete="email" placeholder="seu@email.com" value={email}
                onChange={(e) => handleEmailChange(e.target.value)} required
                aria-invalid={!!fieldErrors.email} aria-describedby={fieldErrors.email ? 'email-error' : undefined}
                style={{
                  width: '100%', height: '48px', paddingLeft: '14px', paddingRight: '14px',
                  background: c.inputBg, border: `1px solid ${fieldErrors.email ? c.errorIcon : c.border}`,
                  borderRadius: '6px', fontSize: '16px', color: c.inputText, caretColor: '#2563EB',
                  boxShadow: fieldErrors.email ? '0 0 0 4px rgba(230,25,71,0.1)' : 'none',
                }}
                className="placeholder:text-[#BFC8D6] transition-colors focus:outline-none focus:border-[#2563EB] focus:shadow-[0_0_0_4px_rgba(37,99,235,0.1)]"
              />
              {fieldErrors.email && (
                <p id="email-error" className="mt-1.5 flex items-center gap-1" style={{ fontSize: '13px', color: c.errorIcon, fontWeight: 400 }}>
                  <AlertCircle className="w-3.5 h-3.5" />{fieldErrors.email}
                </p>
              )}
            </div>

            {/* Password */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label htmlFor="password" style={{ fontSize: '14px', color: c.label, fontWeight: 500 }}>Palavra-passe</label>
                <button type="button"
                  onClick={() => onForgotPassword ? onForgotPassword() : setShowForgotPassword(true)}
                  style={{ fontSize: '14px', color: c.link, fontWeight: 400 }}
                  className="transition-colors hover:text-[#2563EB]">
                  Esqueceu a palavra-passe?
                </button>
              </div>
              <div className="relative">
                <Input ref={passwordRef} id="password" type={showPassword ? 'text' : 'password'} autoComplete="current-password"
                  placeholder="Sua palavra-passe" value={password}
                  onChange={(e) => handlePasswordChange(e.target.value)} required
                  aria-invalid={!!fieldErrors.password} aria-describedby={fieldErrors.password ? 'password-error' : undefined}
                  style={{
                    width: '100%', height: '48px', paddingLeft: '14px', paddingRight: '48px',
                    background: c.inputBg, border: `1px solid ${fieldErrors.password ? c.errorIcon : c.border}`,
                    borderRadius: '6px', fontSize: '16px', color: c.inputText, caretColor: '#2563EB',
                    boxShadow: fieldErrors.password ? '0 0 0 4px rgba(230,25,71,0.1)' : 'none',
                  }}
                  className="placeholder:text-[#BFC8D6] transition-colors focus:outline-none focus:border-[#2563EB] focus:shadow-[0_0_0_4px_rgba(37,99,235,0.1)]"
                />
                <button aria-label={showPassword ? 'Esconder' : 'Mostrar'} type="button" onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 transition-colors"
                  style={{ color: c.subtle }}>
                  {showPassword ? <EyeOff className="w-[18px] h-[18px]" /> : <Eye className="w-[18px] h-[18px]" />}
                </button>
              </div>
              {fieldErrors.password && (
                <p id="password-error" className="mt-1.5 flex items-center gap-1" style={{ fontSize: '13px', color: c.errorIcon, fontWeight: 400 }}>
                  <AlertCircle className="w-3.5 h-3.5" />{fieldErrors.password}
                </p>
              )}
            </div>

            {/* Primary button */}
            <AppButton type="submit"
              loading={loading}
              disabled={lockUntil !== null && Date.now() < lockUntil}
              style={{
                width: '100%', height: '50px', fontSize: '16px', fontWeight: 500,
                borderRadius: '6px', border: 'none', marginTop: '8px',
                background: loading || (lockUntil !== null && Date.now() < lockUntil) ? c.border : '#2563EB',
                color: loading || (lockUntil !== null && Date.now() < lockUntil) ? c.body : '#FFFFFF',
                boxShadow: loading || (lockUntil !== null && Date.now() < lockUntil) ? 'none' : '0 0 0 1px #2563EB',
                transition: 'background-color 200ms ease',
              }}
              className="transition-colors hover:brightness-110 active:brightness-95 disabled:cursor-not-allowed disabled:opacity-60">
              {loading
                ? 'Entrando...'
                : lockUntil && Date.now() < lockUntil
                  ? `Aguarde ${lockCountdown}s`
                  : 'Entrar'
              }
            </AppButton>
          </form>

          {/* Create account */}
          <p className="text-center mb-4 sm:mb-6" style={{ fontSize: '14px', color: c.body, fontWeight: 400 }}>
            Não tem uma conta?{' '}
            <button onClick={onSwitchToSignup} style={{ color: c.link, fontWeight: 400 }} className="transition-colors hover:text-[#2563EB]">
              Criar conta
            </button>
          </p>

          {/* Divider */}
          <div className="flex items-center gap-3 mb-4">
            <div className="flex-1 border-t" style={{ borderColor: c.border }} />
            <span style={{ fontSize: '13px', color: c.subtle, fontWeight: 400 }}>ou continue com</span>
            <div className="flex-1 border-t" style={{ borderColor: c.border }} />
          </div>

          {/* Google button */}
          <AppButton type="button" onClick={handleGoogleSignIn} disabled={loading}
            style={{
              width: '100%', height: '48px', fontSize: '15px', fontWeight: 400,
              borderRadius: '6px', background: c.inputBg, border: `1px solid ${c.border}`,
              color: c.label, boxShadow: '0 1px 3px rgba(0,0,0,0.05)',
            }}
            className="flex items-center justify-center gap-3 transition-colors hover:border-[#93C5FD] hover:shadow-sm disabled:opacity-50">
            <GoogleIcon /><span>Entrar com Google</span>
          </AppButton>

          {/* Rating — dentro do card */}
          {ratings && ratings.total > 0 && (
            <div className="flex items-center justify-center gap-2 mt-4 sm:mt-5 pt-3 sm:pt-4 border-t" style={{ borderColor: c.divider }}>
              <div className="flex gap-0.5">
                {[1,2,3,4,5].map(n => (
                  <Star key={n} className="w-3.5 h-3.5"
                    fill={n <= Math.round(ratings.average) ? '#FBBF24' : 'none'}
                    stroke={n <= Math.round(ratings.average) ? '#FBBF24' : c.border} strokeWidth={1.5} />
                ))}
              </div>
              <span style={{ fontSize: '13px', color: c.subtle, fontWeight: 400 }}>
                {ratings.average.toFixed(1)} de 5 · <span style={{ color: c.faint }}>{ratings.total} avaliações</span>
              </span>
            </div>
          )}

          {debugMode && (
            <div className="flex flex-col gap-2 mt-4">
              <button onClick={handleDebugSetup} style={{ fontSize: '12px', color: c.subtle }}>Debug Setup</button>
              <button onClick={handleAdminSetup} style={{ fontSize: '12px', color: c.subtle }}>Admin Setup</button>
            </div>
          )}
        </div>
      </div>

      {/* ── 2FA MODAL ──────────────────────────────────────────────── */}
      {show2FAModal && (
        <AppModal
          open={show2FAModal}
          onOpenChange={(open) => { if (!open) { setShow2FAModal(false); setTwoFACode(''); setTwoFAError(null); } }}
          size="sm"
          className="p-8 space-y-0"
          title={
            <div className="text-center space-y-2 w-full" style={{ fontFamily: FONT }}>
              <div className="w-12 h-12 mx-auto rounded-full flex items-center justify-center"
                style={{ background: 'rgba(37,99,235,0.08)', border: '1px solid rgba(37,99,235,0.15)' }}>
                <Lock className="w-5 h-5" style={{ color: '#2563EB' }} />
              </div>
              <span className="block" style={{ fontSize: '20px', fontWeight: 600, color: c.title }}>Verificação em dois fatores</span>
              <p style={{ fontSize: '14px', color: c.body, fontWeight: 400 }}>Insira o código de 6 dígitos do seu app autenticador.</p>
            </div>
          }
        >
          <div className="space-y-6 pt-6" style={{ fontFamily: FONT }}>
            <form onSubmit={handle2FASubmit} className="space-y-4">
              <Input ref={twoFAInputRef} inputMode="numeric" placeholder="000000"
                value={twoFACode} onChange={(e) => { setTwoFACode(e.target.value.replace(/\D/g, '').slice(0, 6)); setTwoFAError(null); }} maxLength={6}
                style={{ width: '100%', height: '56px', background: c.inputBg, border: `1px solid ${c.border}`, borderRadius: '6px', fontSize: '24px', letterSpacing: '0.5em', textAlign: 'center', color: c.inputText, caretColor: '#2563EB' }}
                className="placeholder:text-[#BFC8D6] focus:outline-none focus:border-[#2563EB] focus:shadow-[0_0_0_4px_rgba(37,99,235,0.1)] transition-colors"
              />
              {twoFAError && (
                <p className="flex items-center gap-1" style={{ fontSize: '13px', color: c.errorIcon }}>
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />{twoFAError}
                </p>
              )}
              <AppButton type="submit" loading={twoFAStatus === 'loading'} disabled={twoFACode.length < 6}
                style={{ width: '100%', background: '#2563EB', borderRadius: '6px', height: '44px', fontWeight: 500, border: 'none', color: '#fff', boxShadow: '0 0 0 1px #2563EB' }}
                className="transition-colors hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed">
                {twoFAStatus === 'loading' ? 'A verificar...' : 'Verificar'}
              </AppButton>
            </form>
            <button type="button" style={{ width: '100%', textAlign: 'center', fontSize: '13px', color: c.subtle, fontWeight: 400 }}
              className="transition-colors hover:underline"
              onClick={() => { setShow2FAModal(false); setTwoFACode(''); setTwoFAError(null); }}>
              Cancelar e voltar
            </button>
          </div>
        </AppModal>
      )}

      {/* ── FORGOT PASSWORD MODAL ──────────────────────────────────── */}
      {showForgotPassword && (
        <AppModal
          open={showForgotPassword}
          onOpenChange={(open) => { if (!open) { setShowForgotPassword(false); setResetEmail(''); setError(null); } }}
          size="md"
          className="p-8 space-y-0"
          title={
            <div className="text-center space-y-1.5 w-full" style={{ fontFamily: FONT }}>
              <span className="block" style={{ fontSize: '24px', fontWeight: 600, color: c.title }}>Recuperar palavra-passe</span>
              <p style={{ fontSize: '14px', color: c.body, fontWeight: 400 }}>Digite seu email para receber o link de recuperação</p>
            </div>
          }
        >
          <div className="space-y-6 pt-6" style={{ fontFamily: FONT }}>
            {resetSuccess && (
              <div className="p-4 rounded-[8px]" style={{ background: c.okBg, border: '1px solid rgba(5,150,105,0.3)' }}>
                <p style={{ fontSize: '14px', color: c.okText }}>Email enviado. Veja a sua caixa de entrada.</p>
              </div>
            )}
            {error && (
              <div className="p-4 rounded-[8px] flex items-start gap-3" style={{ background: c.errorBg, border: '1px solid rgba(230,25,71,0.25)' }}>
                <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" style={{ color: c.errorIcon }} />
                <p style={{ fontSize: '13px', color: c.errorText }}>{error.message}</p>
              </div>
            )}
            <form onSubmit={(e) => { e.preventDefault(); handleForgotPassword(); }} className="space-y-4">
              <div>
                <label style={{ display: 'block', fontSize: '14px', color: c.label, marginBottom: '8px' }}>Email</label>
                <Input id="reset-email" type="email" placeholder="seu@email.com" value={resetEmail}
                  onChange={(e) => setResetEmail(e.target.value)}
                  style={{ width: '100%', height: '44px', paddingLeft: '12px', background: c.inputBg, border: `1px solid ${c.border}`, borderRadius: '6px', fontSize: '16px', color: c.inputText, caretColor: '#2563EB' }}
                  className="placeholder:text-[#BFC8D6] focus:outline-none focus:border-[#2563EB] focus:shadow-[0_0_0_4px_rgba(37,99,235,0.1)] transition-colors" required />
              </div>
              <div className="flex gap-3">
                <AppButton type="button" onClick={() => { setShowForgotPassword(false); setResetEmail(''); setError(null); }}
                  style={{ flex: 1, background: 'rgba(239,239,239,0.3)', border: `1px solid ${c.border}`, borderRadius: '6px', height: '44px', fontSize: '14px', color: c.label, fontWeight: 400 }}
                  className="transition-colors hover:border-[#93C5FD]">Cancelar
                </AppButton>
                <AppButton type="submit" loading={loading}
                  style={{ flex: 1, background: '#2563EB', borderRadius: '6px', height: '44px', fontSize: '14px', fontWeight: 500, border: 'none', color: '#fff', boxShadow: '0 0 0 1px #2563EB' }}
                  className="transition-colors hover:brightness-110 disabled:opacity-60">
                  {loading ? 'A enviar...' : 'Enviar link'}
                </AppButton>
              </div>
            </form>
          </div>
        </AppModal>
      )}
    </div>
  );
}
