import type { Schema } from "effect";

const MAX_REPRO_STRING_CHARS = 4000;
const MAX_REPRO_DEPTH = 6;
const MAX_REPRO_ITEMS = 128;

const REDACTED = "[redacted]";
const LOCAL_PATH_MASK = "<local-path>";

const SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
  /^(?:proxy-)?authorization$/i,
  /^(?:set-)?cookie$/i,
  /^sec-websocket-protocol$/i,
  /^(?:x-)?api[_-]?key$/i,
  /^(?:x-)?auth[_-]?(?:token|key|header|secret)?$/i,
  /token/i,
  /secret/i,
  /passw(?:or)?d/i,
  /credential/i,
  /private[_-]?key/i,
  /session[_-]?(?:id|key)/i,
  /signature/i,
  /ticket/i,
  /bearer/i,
  /jwt/i,
  /^sig$/i,
];

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function defineSafeProperty(
  target: Record<string, Schema.Json>,
  key: string,
  value: Schema.Json,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/** Strips Bearer/Basic tokens, WS auth/ticket subprotocols, URL credentials, JSON secrets, auth query params, cookies, keys, and local host paths. */
export function redactReproString(input: string): string {
  let out = input;
  out = out.replace(
    /(["'])([^"'\\]{1,64})\1\s*:\s*(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=\s*[,}])/g,
    (full, quote: string, key: string) =>
      isSensitiveKey(key) ? `${quote}${key}${quote}:"${REDACTED}"` : full,
  );
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
    REDACTED,
  );
  out = out.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi,
    `$1${REDACTED}:${REDACTED}@`,
  );
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`);
  out = out.replace(
    /\b(takten\.auth|token|ticket|bearer)\.([A-Za-z0-9._~+/=-]+)/gi,
    `$1.${REDACTED}`,
  );
  out = out.replace(
    /\b(Authorization|Proxy-Authorization|Cookie|Set-Cookie|Sec-WebSocket-Protocol|X-Api-Key|X-Auth-Token)\s*:\s*[^\r\n]+/gi,
    `$1: ${REDACTED}`,
  );
  out = out.replace(
    /((?:\\)?["'])([A-Za-z0-9_.-]{1,64})\1\s*:\s*((?:\\)?["'])((?:\\.|(?!\3)[^\\])*)\3/g,
    (full, q1: string, key: string, q2: string) =>
      isSensitiveKey(key) ? `${q1}${key}${q1}:${q2}${REDACTED}${q2}` : full,
  );
  out = out.replace(
    /([?&;,\s]|^)(authToken|access_token|refresh_token|id_token|token|ticket|secret|password|passwd|apiKey|api_key|api-key|key|sessionKey|session_id|cookie|sig|signature|jwt)=([^&\s;"']+)/gi,
    `$1$2=${REDACTED}`,
  );
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED);
  out = out.replace(
    /file:\/\/\/(?:[A-Za-z]:[/\\](?:Users|Documents and Settings|home|tmp)|Users|home|private\/tmp|tmp|var\/folders|root)[/\\][^\s"'`<>)\]]+/gi,
    LOCAL_PATH_MASK,
  );
  out = out.replace(
    /(?:\/Users|\/home|\/private\/tmp|\/private\/var|\/tmp|\/var\/folders|\/root)\/[^\s"'`<>)\]:]+/g,
    LOCAL_PATH_MASK,
  );
  out = out.replace(
    /[A-Za-z]:[/\\](?:Users|Documents and Settings)[/\\][^\s"'`<>)\]:]+/gi,
    LOCAL_PATH_MASK,
  );

  if (out.length > MAX_REPRO_STRING_CHARS) {
    return `${out.slice(0, MAX_REPRO_STRING_CHARS)}…`;
  }
  return out;
}

/** Deeply sanitizes arbitrary values into bounded, redacted `Schema.Json` trees. */
export function redactReproValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): Schema.Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "string") return redactReproString(value);
  if (typeof value !== "object") return redactReproString(String(value));

  if (seen.has(value)) return "[circular]";
  if (depth >= MAX_REPRO_DEPTH) return "[…]";
  seen.add(value);
  try {
    if (value instanceof Error) {
      return {
        name: redactReproString(value.name),
        message: redactReproString(value.message),
        ...(value.stack ? { stack: redactReproString(value.stack) } : {}),
      };
    }

    if (Array.isArray(value)) {
      const out: Schema.Json[] = [];
      for (let i = 0; i < value.length && i < MAX_REPRO_ITEMS; i++) {
        out.push(redactReproValue(value[i], depth + 1, seen));
      }
      return out;
    }

    const out: Record<string, Schema.Json> = {};
    let count = 0;
    for (const k of Object.keys(value)) {
      if (UNSAFE_OBJECT_KEYS.has(k)) continue;
      if (count++ >= MAX_REPRO_ITEMS) break;
      let raw: unknown;
      try {
        raw = (value as Record<string, unknown>)[k];
      } catch {
        defineSafeProperty(out, k, "[unreadable]");
        continue;
      }
      if (raw === undefined) continue;
      defineSafeProperty(
        out,
        k,
        isSensitiveKey(k) ? REDACTED : redactReproValue(raw, depth + 1, seen),
      );
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
