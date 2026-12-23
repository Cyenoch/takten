import { describe, expect, test } from "bun:test";

import { withPatchedGlobals } from "../testing";
import { followCode } from "./codeChannel";

interface FakeSocket {
  onopen?: () => void;
  onmessage?: (ev: { readonly data: string }) => void;
  onclose?: () => void;
  close(): void;
}

describe("followCode", () => {
  test("clears a stale error banner when reconnecting to the same build after recovery", async () => {
    const sockets: FakeSocket[] = [];
    const shell: { code: { readonly error: string | null } | null } = { code: null };
    let contentRefreshes = 0;
    let reloadSignals = 0;

    await withPatchedGlobals({ location: { href: "http://127.0.0.1:4321/" } }, async () => {
      const stop = followCode(
        {
          set(patch) {
            shell.code = patch.code;
          },
        },
        {
          buildId: "build-1",
          baseRetryMs: 15,
          maxRetryMs: 30,
          onContentUpdated: () => {
            contentRefreshes += 1;
          },
          onReload: () => {
            reloadSignals += 1;
          },
          createSocket: () => {
            const sock: FakeSocket = { close: () => {} };
            sockets.push(sock);
            return sock as unknown as WebSocket;
          },
        },
      );

      expect(sockets).toHaveLength(1);
      sockets[0]!.onopen?.();
      sockets[0]!.onmessage?.({
        data: JSON.stringify({ buildId: "build-1", clearError: true }),
      });
      expect(shell.code).toBeNull();
      expect(contentRefreshes).toBe(0);

      // Receive a build error, then disconnect while the banner is shown.
      sockets[0]!.onmessage?.({
        data: JSON.stringify({ error: "src/main.ts: syntax error" }),
      });
      expect(shell.code).toEqual({ error: "src/main.ts: syntax error" });

      sockets[0]!.onclose?.();
      await expect.poll(() => sockets, { interval: 5 }).toHaveLength(2);

      // Reconnect after the server recovered back to the same buildId: handshake carries `clearError: true`.
      sockets[1]!.onopen?.();
      sockets[1]!.onmessage?.({
        data: JSON.stringify({ buildId: "build-1", clearError: true }),
      });
      expect(shell.code).toBeNull();
      expect(contentRefreshes).toBe(1);
      expect(reloadSignals).toBe(0);

      // If the server still has an error on reconnect, `clearError: false` + `{ error }` preserves it.
      sockets[1]!.onmessage?.({
        data: JSON.stringify({ error: "src/main.ts: broken again" }),
      });
      expect(shell.code).toEqual({ error: "src/main.ts: broken again" });
      sockets[1]!.onclose?.();
      await expect.poll(() => sockets, { interval: 5 }).toHaveLength(3);
      sockets[2]!.onopen?.();
      sockets[2]!.onmessage?.({
        data: JSON.stringify({ buildId: "build-1", clearError: false }),
      });
      expect(shell.code).toEqual({ error: "src/main.ts: broken again" });
      sockets[2]!.onmessage?.({
        data: JSON.stringify({ error: "src/main.ts: still broken" }),
      });
      expect(shell.code).toEqual({ error: "src/main.ts: still broken" });
      expect(reloadSignals).toBe(0);

      stop();
    });
  });
});
