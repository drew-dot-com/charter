// The URL list travels as one URLS env value. New jobs newline-join it behind a leading
// newline marker, so a URL may itself contain a comma (?ids=1,2); jobs issued before that
// comma-joined the list, and those still have to read, so both encodings are accepted here.
export function parseUrls(raw) {
  const newline = String.fromCharCode(10);
  const parts = raw.startsWith(newline) ? raw.split(newline) : raw.split(',');
  return parts.map((u) => u.trim()).filter(Boolean);
}
