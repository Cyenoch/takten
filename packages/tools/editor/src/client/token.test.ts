import { describe, expect, test } from "bun:test";

import { DEFAULT_TOKEN_TIMEOUT_MS, takeToken, TOKEN_KEY, type TokenEnv } from "./token";

function makeEnv(
  init: {
    readonly hash?: string;
    readonly pathname?: string;
    readonly stored?: string | null;
    readonly engineToken?: { value?: string; arrived?: (token: string) => void };
  } = {},
) {
  const storage = new Map<string, string>();
  if (init.stored) storage.set(TOKEN_KEY, init.stored);
  const replaced: string[] = [];
  const globalObj: { engineToken?: { value?: string; arrived?: (token: string) => void } } = {};
  if (init.engineToken) globalObj.engineToken = init.engineToken;

  const env: TokenEnv = {
    location: { hash: init.hash ?? "", pathname: init.pathname ?? "/editor" },
    history: {
      replaceState: (_data, _unused, url) => {
        replaced.push(String(url ?? ""));
      },
    },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
    },
    global: globalObj,
  };
  return { env, storage, replaced, globalObj };
}

describe("editor takeToken", () => {
  test("browser URL #token is persisted to sessionStorage and stripped from the address bar", async () => {
    const { env, storage, replaced } = makeEnv({ hash: "#browser-secret", pathname: "/" });
    expect(await takeToken({ env })).toBe("browser-secret");
    expect(storage.get(TOKEN_KEY)).toBe("browser-secret");
    expect(replaced).toEqual(["/"]);
  });

  test("existing sessionStorage token is returned directly without waiting", async () => {
    const { env, replaced } = makeEnv({ stored: "saved-secret" });
    expect(await takeToken({ env, timeoutMs: 10 })).toBe("saved-secret");
    expect(replaced).toEqual([]);
  });

  test("desktop shell token injected before startup is read from globalThis.engineToken without touching sessionStorage", async () => {
    const { env, storage } = makeEnv({ engineToken: { value: "desktop-early-secret" } });
    expect(await takeToken({ env, timeoutMs: 10 })).toBe("desktop-early-secret");
    expect(storage.get(TOKEN_KEY)).toBeUndefined();
  });

  test("desktop shell token injected asynchronously via slot.arrived resolves and stays in memory only", async () => {
    const { env, storage, globalObj } = makeEnv();
    const pending = takeToken({ env, timeoutMs: 500 });
    expect(typeof globalObj.engineToken?.arrived).toBe("function");

    // Simulate the exact script executed by lockedWindow's handTokenOver().
    const slot = (globalObj.engineToken ??= {});
    slot.value = "desktop-late-secret";
    slot.arrived?.(slot.value);
    // Repeated navigation delivery is a harmless no-op.
    slot.arrived?.("second-delivery");

    expect(await pending).toBe("desktop-late-secret");
    expect(storage.get(TOKEN_KEY)).toBeUndefined();
    expect(globalObj.engineToken.arrived).toBeUndefined();
  });

  test("times out with null when no token arrives (default 5s) and cleans up slot.arrived", async () => {
    expect(DEFAULT_TOKEN_TIMEOUT_MS).toBe(5_000);
    const { env, globalObj } = makeEnv();
    expect(await takeToken({ env, timeoutMs: 15 })).toBeNull();
    expect(globalObj.engineToken?.arrived).toBeUndefined();
  });
});
