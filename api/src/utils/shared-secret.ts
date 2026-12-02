// Comparação de segredos partilhados (cabeçalhos de webhooks, chaves de operador) em tempo constante.
import crypto from 'crypto';

/** true só quando os dois valores existem e são iguais (tempo constante) */
export function safeEqual(got: unknown, expected: string | undefined | null): boolean {
  if (typeof got !== 'string' || !got || !expected) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Valor de um cabeçalho (o primeiro, se vier repetido) */
export function headerValue(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] || '' : value || '';
}
