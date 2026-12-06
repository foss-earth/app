/** Shared redaction for the dev agent bridge. Safe to import from the page and the dev server. */

const SECRET_VALUE = /\b(?:AIza[a-z\d_-]{20,}|sk-[a-z\d_-]{20,}|(?:gh[pousr]_|github_pat_)[a-z\d_]{20,}|(?:AKIA|ASIA)[a-z\d]{16})\b/gi;
const SECRET_KEY = /(?:^|[._-])(?:googleKey|cartoKey|gkey|apiKey|accessToken|refreshToken|idToken|clientSecret|secret|password|passwd|authorization|credential|cookie|token)$/i;
const SECRET_QUERY = /key|token|secret|password|auth/i;

/** Setting ids that stay closed even when a registry forgets `sensitive`. */
export function isSensitiveSettingId(id: string): boolean {
  return id === "map.source.googleKey" || id === "map.source.cartoKey" || SECRET_KEY.test(id);
}

/** A page address an agent can store. Query secrets are removed; ordinary `set.*` parameters stay. */
export function redactPageUrl(href: string): string {
  const clipped = href.slice(0, 2000);
  try {
    const url = new URL(clipped);
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_QUERY.test(key)) url.searchParams.set(key, "[redacted]");
    }
    if (SECRET_QUERY.test(url.hash)) url.hash = "";
    return url.href;
  } catch {
    return clipped.replace(/([?&#][^&#=]*?(?:key|token|secret|password|auth)[^&#=]*=)[^&#]*/gi, "$1[redacted]");
  }
}

/** Walks JSON and removes known secrets. Image frames are left intact. Coordinates are kept. */
export function redactBridgeData(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 12) return "[truncated]";
  if (typeof value === "string") return redactBridgeString(value, secrets);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 200).map(entry => redactBridgeData(entry, secrets, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value).slice(0, 200)) {
      out[key] = SECRET_KEY.test(key) ? "[redacted]" : redactBridgeData(entry, secrets, depth + 1);
    }
    return out;
  }
  return null;
}

function redactBridgeString(value: string, secrets: readonly string[]): string {
  if (value.startsWith("data:image/")) return value.length > 8_000_000 ? value.slice(0, 8_000_000) : value;
  let next = value.length > 200_000 ? `${value.slice(0, 200_000)}…` : value;
  const needles = [...secrets].filter(secret => secret.length > 0).sort((a, b) => b.length - a.length);
  for (const secret of needles) next = next.split(secret).join("[redacted]");
  return next.replace(new RegExp(SECRET_VALUE.source, "gi"), "[redacted]");
}
