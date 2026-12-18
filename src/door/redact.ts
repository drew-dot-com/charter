/** The error as one short line with every URL and credential header removed: an RPC URL may carry an API key, and a client error may echo the headers it sent. */
export function errorReason(e: unknown): string {
  const shortMessage = e instanceof Error ? (e as { shortMessage?: unknown }).shortMessage : undefined;
  const raw = e instanceof Error ? (typeof shortMessage === 'string' && shortMessage.length > 0 ? shortMessage : e.message) : String(e);
  return raw
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/\bBearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/\b(x-api-key|api[-_ ]?key|authorization)\s*[:=]\s*\S+/gi, '$1: <redacted>')
    .replace(/\s+/g, ' ')
    .slice(0, 200);
}
