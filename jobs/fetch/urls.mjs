// The URLS env value: newline-joined behind a leading-newline marker, so a URL may itself
// contain a comma (?ids=1,2). The legacy comma join still reads, for jobs issued before #609.
export function parseUrlsArg(v) {
  const s = v ?? '';
  const parts = s.startsWith('\n') ? s.slice(1).split('\n') : s.split(',');
  return parts.map((u) => u.trim()).filter(Boolean);
}
