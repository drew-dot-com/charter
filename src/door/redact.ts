/** The error as one short line with every URL removed: an RPC URL may carry an API key. */
export function errorReason(e: unknown): string {
  const shortMessage = e instanceof Error ? (e as { shortMessage?: unknown }).shortMessage : undefined;
  const raw = e instanceof Error ? (typeof shortMessage === 'string' && shortMessage.length > 0 ? shortMessage : e.message) : String(e);
  // Protocol-relative URLs (//host/v2/KEY) carry the same key with no scheme to match on.
  return raw
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/(^|[\s("'<=\[])\/\/\S+/g, '$1<url>')
    .replace(/\s+/g, ' ')
    .slice(0, 200);
}
