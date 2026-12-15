const WS_TOKEN_PREFIX = "token.";

const encoder = new TextEncoder();

function resolveNativeTimingSafeEqual():
  ((a: ArrayBufferView, b: ArrayBufferView) => boolean) | null {
  const proc = (
    globalThis as {
      process?: {
        getBuiltinModule?: (id: string) => {
          timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean;
        };
      };
    }
  ).process;
  const fn = proc?.getBuiltinModule?.("node:crypto")?.timingSafeEqual;
  return typeof fn === "function" ? fn : null;
}

const nativeTimingSafeEqual = resolveNativeTimingSafeEqual();

/**
 * Constant-time UTF-8 token comparison backed by `node:crypto` `timingSafeEqual` on the host
 * without pulling `node:crypto` into browser bundles that import `wsAuthProtocols`.
 */
export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  if (expected.length === 0) return false;
  const expectedBytes = encoder.encode(expected);
  const providedBytes = encoder.encode(provided);
  if (nativeTimingSafeEqual !== null) {
    if (providedBytes.byteLength !== expectedBytes.byteLength) {
      nativeTimingSafeEqual(expectedBytes, expectedBytes);
      return false;
    }
    return nativeTimingSafeEqual(providedBytes, expectedBytes);
  }
  const len = expectedBytes.byteLength;
  let diff = providedBytes.byteLength ^ len;
  for (let i = 0; i < len; i++) {
    const p = i < providedBytes.byteLength ? providedBytes[i]! : 0;
    diff |= p ^ expectedBytes[i]!;
  }
  return diff === 0;
}

export interface WsUpgradeAuth {
  readonly origin: string | undefined;
  readonly protocol: string;
  readonly token: string;
  readonly originMessage?: string;
  readonly tokenMessage?: string;
}

/**
 * Builds the `Sec-WebSocket-Protocol` list carrying a bearer token out of the WebSocket URL.
 * `protocol` comes first so the 101 handshake echoes only it and never the credential.
 */
export function wsAuthProtocols(protocol: string, token: string): [string, string] {
  return [protocol, `${WS_TOKEN_PREFIX}${token}`];
}

/**
 * Validates an incoming WebSocket upgrade request carrying `wsAuthProtocols(protocol, token)`.
 * Requires exact `[protocol, "token.<token>"]` entries so duplicate subprotocols are rejected
 * and the 101 response echoes only `protocol`.
 */
export function hasWsAuthToken(request: Request, protocol: string, token: string): boolean {
  if (token.length === 0) return false;
  const raw = request.headers.get("sec-websocket-protocol");
  if (raw === null) return false;
  const protocols = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (protocols.length !== 2 || protocols[0] !== protocol) return false;
  const tokenEntry = protocols[1]!;
  if (!tokenEntry.startsWith(WS_TOKEN_PREFIX)) return false;
  return timingSafeTokenEqual(tokenEntry.slice(WS_TOKEN_PREFIX.length), token);
}

/**
 * Authenticates a WebSocket upgrade request BEFORE `server.upgrade()` runs.
 * Rejects mismatched `Origin` or invalid/reordered `Sec-WebSocket-Protocol` with HTTP 403 so
 * Bun never upgrades to 101 or echoes a credential in `Sec-WebSocket-Protocol`.
 */
export function refuseWsUpgrade(request: Request, auth: WsUpgradeAuth): Response | null {
  if (auth.origin === undefined || request.headers.get("origin") !== auth.origin) {
    return new Response(auth.originMessage ?? "This origin may not use this socket", {
      status: 403,
    });
  }
  if (!hasWsAuthToken(request, auth.protocol, auth.token)) {
    return new Response(auth.tokenMessage ?? "Unauthorized WebSocket connection", { status: 403 });
  }
  return null;
}
