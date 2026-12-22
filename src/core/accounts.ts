/** Show only enough of a secret to recognize it without exposing the value. */
export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return "(unset)";
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

/** Parse one-key-per-line text into trimmed, non-empty, de-duplicated keys. */
export function parseKeyLines(raw: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const key = line.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}
