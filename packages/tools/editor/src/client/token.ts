export const TOKEN_KEY = "takten-editor.token";
export const DEFAULT_TOKEN_TIMEOUT_MS = 5_000;

export interface EngineTokenSlot {
  value?: string;
  arrived?: (token: string) => void;
}

export interface TokenEnv {
  readonly location: Pick<Location, "hash" | "pathname">;
  readonly history: Pick<History, "replaceState">;
  readonly sessionStorage: Pick<Storage, "getItem" | "setItem">;
  readonly global: { engineToken?: EngineTokenSlot };
}

export interface TakeTokenOptions {
  readonly timeoutMs?: number;
  readonly env?: TokenEnv;
}

const defaultEnv = (): TokenEnv => ({
  location,
  history,
  sessionStorage,
  global: globalThis as { engineToken?: EngineTokenSlot },
});

/**
 * Resolves the session token in order:
 * 1. Browser URL `#token` (stripped from the address bar into `sessionStorage`) or existing `sessionStorage`;
 * 2. Desktop shell in-memory `globalThis.engineToken.value` (kept out of `sessionStorage`);
 * 3. Async wait on `globalThis.engineToken.arrived` (without `Promise.withResolvers()` for macOS 14.0–14.3 webviews),
 *    returning `null` after `timeoutMs` (default 5s) so the editor enters its existing "no permission" state.
 */
export async function takeToken(options: TakeTokenOptions = {}): Promise<string | null> {
  const { timeoutMs = DEFAULT_TOKEN_TIMEOUT_MS, env = defaultEnv() } = options;
  if (env.location.hash.length > 1) {
    env.sessionStorage.setItem(TOKEN_KEY, env.location.hash.slice(1));
    env.history.replaceState(null, "", env.location.pathname);
  }
  const saved = env.sessionStorage.getItem(TOKEN_KEY);
  if (saved) return saved;

  const slot = (env.global.engineToken ??= {});
  if (typeof slot.value === "string" && slot.value.length > 0) return slot.value;

  return new Promise<string | null>((resolve) => {
    let settled = false;
    const previous = slot.arrived;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (slot.arrived === onArrived) delete slot.arrived;
      resolve(value);
    };
    const onArrived = (token: string) => {
      previous?.(token);
      if (token.length > 0) finish(token);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    slot.arrived = onArrived;
  });
}
