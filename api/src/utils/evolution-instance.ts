// Dono de uma instância da Evolution (WhatsApp por QR): o nome começa por leadflow_<id da conta>.
// Usado em todas as rotas que recebem um nome de instância do pedido (envio, estado, QR, canais).

export function userInstancePrefix(userId: string): string {
  return `leadflow_${String(userId).replace(/[^a-zA-Z0-9]/g, '_')}`;
}

export function instanceBelongsToUser(instanceName: string, userId: string): boolean {
  if (!instanceName || !userId) return false;
  const prefix = userInstancePrefix(userId);
  return instanceName === prefix || instanceName.startsWith(`${prefix}_`);
}

/** A instância pertence a alguma destas contas (a própria ou o dono da equipa) */
export function instanceBelongsToAny(instanceName: string, userIds: string[]): boolean {
  return userIds.some((id) => instanceBelongsToUser(instanceName, id));
}
