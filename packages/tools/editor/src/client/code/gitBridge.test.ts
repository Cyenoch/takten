import { describe, expect, test } from "bun:test";

import { CodeLspBridge } from "./lspBridge";
import { CodeWorkspaceStore } from "./store";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
  readonly signal?: AbortSignal;
}

function createDeferred<T>(signal?: AbortSignal): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject, ...(signal ? { signal } : {}) };
}

function makeBridgeHarness() {
  const calls: Array<{
    readonly path: string;
    readonly body: unknown;
    readonly signal?: AbortSignal;
    readonly deferred: Deferred<unknown>;
  }> = [];

  const editor = {
    service: {
      post: (path: string, body: unknown, signal?: AbortSignal) => {
        const deferred = createDeferred<unknown>(signal);
        calls.push({ path, body, ...(signal ? { signal } : {}), deferred });
        return deferred.promise;
      },
    },
    report: () => {},
  } as unknown as ConstructorParameters<typeof CodeLspBridge>[1];

  const store = new CodeWorkspaceStore();
  const bridge = new CodeLspBridge("test-token", editor, store);
  return { bridge, store, calls };
}

describe("CodeLspBridge Git async race & state-machine contracts", () => {
  test("drops out-of-order openGitDiff responses and never resurrects diff after closeGitDiff", async () => {
    const { bridge, store, calls } = makeBridgeHarness();

    const first = bridge.openGitDiff("src/first.ts", "working-vs-head");
    const second = bridge.openGitDiff("src/second.ts", "working-vs-head");

    expect(calls).toHaveLength(2);
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(calls[1]!.signal?.aborted).toBe(false);

    // Resolve newer request first
    calls[1]!.deferred.resolve({
      ok: true,
      file: "src/second.ts",
      mode: "working-vs-head",
      originalLabel: "HEAD",
      modifiedLabel: "Working Tree",
      originalText: "v1",
      modifiedText: "v2",
      originalBinary: false,
      modifiedBinary: false,
      truncated: false,
      readOnly: true,
    });
    await second;
    expect(store.state.activeDiff?.file).toBe("src/second.ts");

    // Stale first response arrives later -> must NOT overwrite activeDiff
    calls[0]!.deferred.resolve({
      ok: true,
      file: "src/first.ts",
      mode: "working-vs-head",
      originalLabel: "HEAD",
      modifiedLabel: "Working Tree",
      originalText: "old",
      modifiedText: "stale",
      originalBinary: false,
      modifiedBinary: false,
      truncated: false,
      readOnly: true,
    });
    await first;
    expect(store.state.activeDiff?.file).toBe("src/second.ts");

    // Closing diff while third request is in flight aborts request & never resurrects activeDiff
    const third = bridge.openGitDiff("src/third.ts", "working-vs-staged");
    expect(calls).toHaveLength(3);
    bridge.closeGitDiff();
    expect(store.state.activeDiff).toBeNull();
    expect(calls[2]!.signal?.aborted).toBe(true);

    calls[2]!.deferred.resolve({
      ok: true,
      file: "src/third.ts",
      mode: "working-vs-staged",
      originalLabel: "Staged",
      modifiedLabel: "Working Tree",
      originalText: "a",
      modifiedText: "b",
      originalBinary: false,
      modifiedBinary: false,
      truncated: false,
      readOnly: true,
    });
    await third;
    expect(store.state.activeDiff).toBeNull();
  });

  test("refreshGitStatus enters explicit error state on failure, drops stale responses, and recovers on retry", async () => {
    const { bridge, store, calls } = makeBridgeHarness();
    expect(store.state.gitStatus.kind).toBe("idle");

    const p1 = bridge.refreshGitStatus();
    expect(store.state.gitStatus.kind).toBe("loading");
    expect(calls).toHaveLength(1);

    calls[0]!.deferred.reject(new Error("HTTP 500 Internal Error"));
    await p1;
    expect(store.state.gitStatus).toEqual({
      kind: "error",
      message: "HTTP 500 Internal Error",
    });

    // Manual retry moves from error -> loading -> ready; an earlier superseded call cannot clobber newer state
    const p2 = bridge.refreshGitStatus();
    const p3 = bridge.refreshGitStatus();
    expect(calls[1]!.signal?.aborted).toBe(true);

    calls[2]!.deferred.resolve({
      kind: "ready",
      branch: "main",
      head: "abcdef1",
      staged: [],
      unstaged: [],
      untracked: [],
      truncated: false,
    });
    await p3;

    calls[1]!.deferred.reject(new Error("stale failure"));
    await p2;

    expect(store.state.gitStatus).toMatchObject({
      kind: "ready",
      repo: { kind: "ready", branch: "main", head: "abcdef1" },
    });
  });
});
