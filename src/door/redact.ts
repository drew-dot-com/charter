/** The error as one short line with every URL removed: an RPC URL may carry an API key. */
export function errorReason(e: unknown): string {
  const shortMessage = e instanceof Error ? (e as { shortMessage?: unknown }).shortMessage : undefined;
  const raw = e instanceof Error ? (typeof shortMessage === 'string' && shortMessage.length > 0 ? shortMessage : e.message) : String(e);
  const line = raw.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>').replace(/\s+/g, ' ');
  // Cut by code point: slice(0, 200) can split a surrogate pair at the cap and
  // leave a lone surrogate in the logged reason.
  return [...line].slice(0, 200).join('');
}
