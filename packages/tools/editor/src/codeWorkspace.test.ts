import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type Socket as TcpSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoring } from "@takten/build";
import { createLspCodeReferenceGuard, ProjectFiles, serveSession } from "@takten/session";
import { openWebSocket, SessionClient, SOCKET_PATH } from "@takten/session/client";
import {
  connectTcp,
  ENGINE_ROOT,
  isCaseInsensitiveRoot,
  MAX_CODE_FILE_BYTES,
  openWebView,
  ProjectServiceKey,
  renameAtomic,
  ServerServiceKey,
} from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import { codeWsProtocols } from "./authGuard";
import { CodeLspBridge } from "./client/code/lspBridge";
import { CodeWorkspaceStore } from "./client/code/store";
import type { EditorService } from "./client/editor";
import {
  LSP_SESSION_HEADER,
  mountCodeRoutes,
  type CodeReadResponse,
  type CodeTreeEntry,
} from "./codeRoutes";
import { lspWsProtocols, mountLspRoutes, type LspController } from "./lspRoutes";
import { t } from "./client/messages";
import { openEditor } from "./run";
import { SaveReceiptRegistry } from "./saveReceipts";
import { createEditorTestHost } from "./testing";

setDefaultTimeout(60_000);

let tempRoot: string;
beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "takten-code-workspace-"));
});
afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function encodeMaskedWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength;
  let headerLen = 2;
  if (len >= 65_536) headerLen = 10;
  else if (len >= 126) headerLen = 4;
  const mask = crypto.getRandomValues(new Uint8Array(4));
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65_536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  frame.set(mask, headerLen);
  const bodyOffset = headerLen + 4;
  for (let i = 0; i < len; i++) {
    frame[bodyOffset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

/**
 * Deterministic RFC 6455 client over `node:net` for `/_editor/lsp` integration tests.
 * Avoids Bun 1.4.5's client `new WebSocket` Zig ring-buffer false-positive `WS_ERR_UNEXPECTED_RSV_2_3`
 * abort under heavy parallel load while strictly asserting `RSV === 0` on every server frame.
 */
class TestLspWsClient {
  private socket: TcpSocket | null = null;
  private readonly abortConnect = new AbortController();
  private phase: "handshaking" | "open" | "closed" = "handshaking";
  private rejectReadyFn!: (err: unknown) => void;
  readonly events: unknown[] = [];
  private seq = 0;
  private readonly pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: unknown) => void }
  >();
  sessionId = "";
  resumeSecret = "";
  lspGeneration = 0;
  readonly ready: Promise<void>;

  get sessionProof(): string {
    return `${this.sessionId}:${this.resumeSecret}`;
  }

  /**
   * Single idempotent termination entry point shared by caller `close()`, peer close frames,
   * socket `close`, socket `error`, and protocol validation failures — guarantees zero hanging
   * `ready` or in-flight `pending` RPC promises on any teardown path.
   */
  private terminate(reason: string, transportAction: "send-close-frame" | "end" | "destroy"): void {
    if (this.phase === "closed") return;
    const wasOpen = this.phase === "open";
    this.phase = "closed";
    const err = new Error(reason);
    this.rejectReadyFn(err);
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
    this.abortConnect.abort();
    const socket = this.socket;
    if (!socket) return;
    if (transportAction === "send-close-frame" && wasOpen) {
      const codeBuf = Buffer.allocUnsafe(2);
      codeBuf.writeUInt16BE(1000, 0);
      socket.end(encodeMaskedWsFrame(0x8, codeBuf));
    } else if (transportAction === "end") {
      socket.end();
    } else {
      socket.destroy();
    }
  }

  constructor(origin: string, token: string) {
    let resolveReady!: () => void;
    let settledReady = false;
    this.ready = new Promise((res, rej) => {
      resolveReady = () => {
        if (!settledReady) {
          settledReady = true;
          res();
        }
      };
      this.rejectReadyFn = (err) => {
        if (!settledReady) {
          settledReady = true;
          rej(err);
        }
      };
    });

    const parsed = new URL(origin);
    const port = Number(parsed.port);
    const hostname = parsed.hostname;
    const wsKey = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
    const protocols = lspWsProtocols(token).join(", ");

    let rxBuf: Buffer = Buffer.alloc(0);
    let fragChunks: Buffer[] = [];
    let fragOpcode = 0;

    const handleTextMessage = (rawText: string) => {
      const msg = JSON.parse(rawText) as Record<string, unknown>;
      this.events.push(msg);
      if (msg["type"] === "welcome") {
        this.sessionId = msg["sessionId"] as string;
        this.resumeSecret = msg["resumeSecret"] as string;
        this.lspGeneration = msg["lspGeneration"] as number;
        resolveReady();
      } else if (msg["type"] === "generation") {
        this.lspGeneration = msg["lspGeneration"] as number;
      } else if (msg["type"] === "response") {
        const reqId = msg["reqId"] as string;
        const entry = this.pending.get(reqId);
        if (!entry) return;
        this.pending.delete(reqId);
        if (msg["ok"]) entry.resolve(msg["result"]);
        else entry.reject(msg["error"]);
      }
    };

    const drainFrames = () => {
      while (rxBuf.byteLength >= 2) {
        const b0 = rxBuf[0]!;
        const b1 = rxBuf[1]!;
        const fin = (b0 & 0x80) !== 0;
        const rsv = (b0 & 0x70) >> 4;
        const opcode = b0 & 0x0f;
        if (rsv !== 0) {
          this.terminate(`Server emitted non-zero RSV bits (${rsv})`, "destroy");
          return;
        }
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let hdrLen = 2;
        if (payloadLen === 126) {
          if (rxBuf.byteLength < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          hdrLen = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.byteLength < 10) return;
          payloadLen = Number(rxBuf.readBigUInt64BE(2));
          hdrLen = 10;
        }
        if (masked) hdrLen += 4;
        if (rxBuf.byteLength < hdrLen + payloadLen) return;

        const payload = Buffer.from(rxBuf.subarray(hdrLen, hdrLen + payloadLen));
        if (masked) {
          const maskOffset = hdrLen - 4;
          for (let i = 0; i < payloadLen; i++) {
            payload[i] = payload[i]! ^ rxBuf[maskOffset + (i & 3)]!;
          }
        }
        rxBuf = rxBuf.subarray(hdrLen + payloadLen);

        if (opcode === 0x8) {
          const closeCode = payload.byteLength >= 2 ? payload.readUInt16BE(0) : 1005;
          const closeReason = payload.byteLength > 2 ? payload.subarray(2).toString("utf8") : "";
          this.terminate(
            `TestLspWsClient closed (code=${closeCode}, reason=${closeReason})`,
            "end",
          );
          return;
        }
        if (opcode === 0x9) {
          if (this.phase === "open") {
            this.socket?.write(encodeMaskedWsFrame(0x0a, payload));
          }
          continue;
        }
        if (opcode === 0x0a) continue;

        if (opcode === 0x0) {
          fragChunks.push(payload);
          if (fin) {
            const fullPayload = Buffer.concat(fragChunks);
            fragChunks = [];
            if (fragOpcode === 0x1) handleTextMessage(fullPayload.toString("utf8"));
            fragOpcode = 0;
          }
        } else if (!fin) {
          fragOpcode = opcode;
          fragChunks = [payload];
        } else if (opcode === 0x1) {
          handleTextMessage(payload.toString("utf8"));
        }
      }
    };

    void connectTcp({ port, host: hostname, signal: this.abortConnect.signal }).then(
      (socket) => {
        if (this.phase === "closed") {
          socket.destroy();
          return;
        }
        this.socket = socket;
        socket.on("data", (chunk: Buffer) => {
          rxBuf = rxBuf.byteLength === 0 ? Buffer.from(chunk) : Buffer.concat([rxBuf, chunk]);
          if (this.phase === "handshaking") {
            const sep = rxBuf.indexOf("\r\n\r\n");
            if (sep < 0) return;
            const headerText = rxBuf.subarray(0, sep).toString("latin1");
            rxBuf = rxBuf.subarray(sep + 4);
            const statusLine = headerText.split("\r\n")[0] ?? "";
            if (!statusLine.startsWith("HTTP/1.1 101")) {
              this.terminate(`WebSocket upgrade rejected: ${statusLine}`, "destroy");
              return;
            }
            this.phase = "open";
          }
          if (this.phase === "open") {
            drainFrames();
          }
        });

        socket.on("error", (err) => {
          this.terminate(`TestLspWsClient socket error: ${err.message}`, "destroy");
        });
        socket.on("close", () => {
          this.terminate("TestLspWsClient socket closed", "destroy");
        });

        const reqLines = [
          "GET /_editor/lsp HTTP/1.1",
          `Host: ${parsed.host}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          `Sec-WebSocket-Key: ${wsKey}`,
          `Sec-WebSocket-Protocol: ${protocols}`,
          `Origin: ${origin}`,
          "",
          "",
        ];
        socket.write(reqLines.join("\r\n"));
      },
      (err) => {
        this.terminate(
          `TestLspWsClient socket error: ${err instanceof Error ? err.message : String(err)}`,
          "destroy",
        );
      },
    );
  }

  send<T = unknown>(payload: Record<string, unknown>): Promise<T> {
    if (this.phase !== "open" || !this.socket) {
      return Promise.reject(new Error(`TestLspWsClient is not open (phase=${this.phase})`));
    }
    const socket = this.socket;
    const reqId = `t-${++this.seq}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(reqId, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      const raw = Buffer.from(JSON.stringify({ ...payload, reqId }), "utf8");
      socket.write(encodeMaskedWsFrame(0x1, raw));
    });
  }

  close(): void {
    this.terminate("TestLspWsClient closed by caller", "send-close-frame");
  }
}

async function waitUntil(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(25);
  }
}

function makeProject(dir: string): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "scenes"), { recursive: true });
  mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(dir, ".takten"), { recursive: true });
  mkdirSync(join(dir, "node_modules/fake-pkg"), { recursive: true });

  writeFileSync(join(dir, "takten.json"), JSON.stringify({ name: "code-ws-test" }));
  writeFileSync(
    join(dir, "src/main.ts"),
    [
      `import { createApp } from "@takten/core";`,
      `import { Effect } from "effect";`,
      `export const initialValue = 10;`,
      `export const inputs = [];`,
      `export const configure = (options: Parameters<typeof createApp>[0]) => Effect.succeed(createApp(options));`,
      ``,
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "src/authoring.ts"),
    `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
  );
  writeFileSync(join(dir, "scenes/main.scene"), `{"entities":{}}\n`);
  writeFileSync(join(dir, "scenes/other.scene"), `{"entities":{}}\n`);
  writeFileSync(join(dir, ".git/config"), "[core]\n");
  writeFileSync(join(dir, ".takten/services.env"), "SECRET_KEY=top-secret\n");
  writeFileSync(join(dir, "node_modules/fake-pkg/index.js"), "module.exports = 1;\n");
}

describe("Code Workspace end-to-end contracts (§10.1 #2–#3)", () => {
  test("codeRoutes enforces pathPolicy, .takten allowlist, 409 conflicts, CRUD + WS treeChanges, and blocks managed saves on POST", async () => {
    const project = join(tempRoot, "code-routes");
    const outside = join(tempRoot, "outside-secret.txt");
    writeFileSync(outside, "OUTSIDE_SECRET\n");
    makeProject(project);
    symlinkSync(outside, join(project, "src/escape.ts"));

    const env = await createEditorTestHost(project);
    const { url, token, stop } = await openEditor(env.host, 0);
    const { origin } = new URL(url);
    const headers = {
      Origin: origin,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
    const post = (path: string, body: unknown) =>
      fetch(`${origin}${path}`, { method: "POST", headers, body: JSON.stringify(body) });

    const codeEvents: unknown[] = [];
    const codeWs = new WebSocket(`${origin.replace("http", "ws")}/_editor/code`, {
      protocols: [...codeWsProtocols(token)],
      headers: { origin },
    } as never);
    codeWs.onmessage = ({ data }) => codeEvents.push(JSON.parse(data as string));

    try {
      // 1. Tree hides .git and .takten/services.env / session.json, shows allowlisted .takten/* read-only.
      const treeRes = await post("/_editor/code/tree", {});
      expect(treeRes.status).toBe(200);
      const { entries } = (await treeRes.json()) as { readonly entries: readonly CodeTreeEntry[] };
      expect(entries.some((e) => e.path === ".git" || e.path.startsWith(".git/"))).toBe(false);
      expect(entries.some((e) => e.path === ".takten/services.env")).toBe(false);
      expect(entries.some((e) => e.path === ".takten/session.json")).toBe(false);
      expect(entries.some((e) => e.path === "src/escape.ts")).toBe(false);
      expect(entries.some((e) => e.path === "src/main.ts" && !e.readOnly)).toBe(true);
      expect(entries.some((e) => e.path === "scenes/main.scene" && e.managed)).toBe(true);

      // 2. Read rejects reserved/symlink/outside paths (403) and allows .takten/documents.ts read-only.
      expect((await post("/_editor/code/read", { file: ".takten/services.env" })).status).toBe(403);
      expect((await post("/_editor/code/read", { file: ".takten/session.json" })).status).toBe(403);
      expect((await post("/_editor/code/read", { file: ".git/config" })).status).toBe(403);
      expect((await post("/_editor/code/read", { file: "src/escape.ts" })).status).toBe(403);
      expect((await post("/_editor/code/read", { file: "../outside-secret.txt" })).status).toBe(
        403,
      );

      const genDocRead = await post("/_editor/code/read", { file: ".takten/documents.ts" });
      expect(genDocRead.status).toBe(200);
      expect(((await genDocRead.json()) as CodeReadResponse).readOnly).toBe(true);

      // 3. Create, Read, Save (with 409 conflict detection), Rename, Delete + WS treeChanges!
      const createRes = await post("/_editor/code/create", {
        path: "src/helper.ts",
        kind: "file",
        content: "export const n = 1;\n",
      });
      expect(createRes.status).toBe(200);
      const created = (await createRes.json()) as { readonly baseHash: string };

      // Stale hash -> 409 Conflict with latest diskText & baseHash.
      const conflictRes = await post("/_editor/code/save", {
        file: "src/helper.ts",
        text: "export const n = 2;\n",
        baseHash: "stale-hash",
      });
      expect(conflictRes.status).toBe(409);
      const conflictBody = (await conflictRes.json()) as {
        readonly conflict: boolean;
        readonly diskText: string;
        readonly baseHash: string;
      };
      expect(conflictBody.conflict).toBe(true);
      expect(conflictBody.diskText).toBe("export const n = 1;\n");
      expect(conflictBody.baseHash).toBe(created.baseHash);

      // Fresh hash -> 200 OK.
      const saveRes = await post("/_editor/code/save", {
        file: "src/helper.ts",
        text: "export const n = 2;\n",
        baseHash: created.baseHash,
      });
      expect(saveRes.status).toBe(200);
      expect(readFileSync(join(project, "src/helper.ts"), "utf8")).toBe("export const n = 2;\n");

      // Managed document save via POST `/_editor/code/save` is rejected (must go via ordered WS `managedSave`).
      const managedPostRes = await post("/_editor/code/save", {
        file: "scenes/main.scene",
        text: '{"entities":{}}',
        baseHash: "any",
      });
      expect(managedPostRes.status).toBe(409);

      // Rename + Delete.
      expect(
        (await post("/_editor/code/rename", { from: "src/helper.ts", to: "src/helper2.ts" }))
          .status,
      ).toBe(200);
      expect((await post("/_editor/code/delete", { path: "src/helper2.ts" })).status).toBe(200);

      await waitUntil(() =>
        codeEvents.some((ev) => typeof ev === "object" && ev !== null && "treeChanges" in ev),
      );
    } finally {
      codeWs.close();
      await stop?.();
      await env.dispose();
    }
  });

  test("unified ordered WS /_editor/lsp enforces didChange->lspRequest order, multi-tab rw/ro + takeOver, managedSave isolation & superseded, and crash-restart replay", async () => {
    const project = join(tempRoot, "unified-ws");
    makeProject(project);

    const env = await createEditorTestHost(project);
    let lspCtrl: LspController | undefined;
    const { url, token, stop } = await openEditor(env.host, 0, {
      onLspReady: (c) => {
        lspCtrl = c;
      },
    });
    const { origin } = new URL(url);
    const { client: visualClient, close: closeVisual } = await env.openSession();
    const ws1 = new TestLspWsClient(origin, token);
    const ws2 = new TestLspWsClient(origin, token);

    try {
      await Promise.all([ws1.ready, ws2.ready]);
      await waitUntil(() => ws1.lspGeneration >= 1);
      const gen1 = ws1.lspGeneration;

      // 1. Open src/main.ts on ws1 (rw) and ws2 (ro).
      const opened1 = await ws1.send<{
        serverVersion: number;
        lspGeneration: number;
        access: "rw" | "ro";
      }>({ type: "openDocument", file: "src/main.ts" });
      expect(opened1.access).toBe("rw");

      const opened2 = await ws2.send<{ access: "rw" | "ro" }>({
        type: "openDocument",
        file: "src/main.ts",
      });
      expect(opened2.access).toBe("ro");

      // 2. Pipeline `changeDocument(V+1)` IMMEDIATELY followed by `lspRequest(hover, V+1)` without awaiting!
      const v2 = opened1.serverVersion + 1;
      const updatedTs = [
        `import { createApp } from "@takten/core";`,
        `import { Effect } from "effect";`,
        `export const pipelinedBrandNewSymbol: number = 777;`,
        `export const inputs = [];`,
        `export const configure = (options: Parameters<typeof createApp>[0]) => Effect.succeed(createApp(options));`,
        ``,
      ].join("\n");
      const changePromise = ws1.send<{ ok: boolean; serverVersion: number }>({
        type: "changeDocument",
        file: "src/main.ts",
        version: v2,
        changes: [{ text: updatedTs }],
      });
      const hoverPromise = ws1.send<{ status: string; result?: { contents: string } }>({
        type: "lspRequest",
        method: "hover",
        file: "src/main.ts",
        docVersion: v2,
        lspGeneration: gen1,
        line: 3,
        column: 18,
      });
      const [changeRes, hoverRes] = await Promise.all([changePromise, hoverPromise]);
      expect(changeRes.ok).toBe(true);
      expect(hoverRes.status).toBe("ok");
      expect(hoverRes.result?.contents).toContain("pipelinedBrandNewSymbol");
      const tsSnapshot = await visualClient.request({ type: "snapshot" });
      expect(tsSnapshot.files["src/main.ts"]).toBe(updatedTs);

      // Stale docVersion returns stale.
      const staleRes = await ws1.send<{ status: string }>({
        type: "lspRequest",
        method: "hover",
        file: "src/main.ts",
        docVersion: opened1.serverVersion,
        lspGeneration: gen1,
        line: 3,
        column: 18,
      });
      expect(staleRes.status).toBe("stale");

      // 3. Multi-tab takeOver transfers rw to ws2 and downgrades ws1 via `accessChanged`.
      const taken = await ws2.send<{ ok: boolean }>({ type: "takeOver", file: "src/main.ts" });
      expect(taken.ok).toBe(true);
      await waitUntil(() =>
        ws1.events.some(
          (e) =>
            typeof e === "object" &&
            e !== null &&
            (e as { type?: string }).type === "accessChanged",
        ),
      );

      // 4. Crash-restart (SIGKILL on real child PID) increments `lspGeneration` and replays dirty `src/main.ts`!
      expect(lspCtrl).toBeDefined();
      const pidBeforeKill = await lspCtrl!.currentPid();
      expect(pidBeforeKill).not.toBeNull();
      process.kill(pidBeforeKill!, "SIGKILL");
      await waitUntil(() => ws2.lspGeneration > gen1, 12_000);
      const gen2 = ws2.lspGeneration;
      const replayedHover = await ws2.send<{ status: string; result?: { contents: string } }>({
        type: "lspRequest",
        method: "hover",
        file: "src/main.ts",
        docVersion: v2,
        lspGeneration: gen2,
        line: 3,
        column: 18,
      });
      expect(replayedHover.status).toBe("ok");
      expect(replayedHover.result?.contents).toContain("pipelinedBrandNewSymbol");

      // 5. Managed document mutual exclusion & single-file `managedSave` (does NOT save other visual scene!).
      await visualClient.run("entity.create", {
        file: "scenes/other.scene",
        entity: "unsavedVisual",
      });
      expect(visualClient.state.status.unsaved).toContain("scenes/other.scene");
      const otherDiskBefore = readFileSync(join(project, "scenes/other.scene"), "utf8");

      // Opening visually dirty `scenes/other.scene` in code WS forces read-only (`access: "ro"`).
      const openedDirtyOther = await ws1.send<{ access: "rw" | "ro" }>({
        type: "openDocument",
        file: "scenes/other.scene",
      });
      expect(openedDirtyOther.access).toBe("ro");

      // Open clean `scenes/main.scene` in ws1, edit -> atomically acquires `source` lock!
      const openedScene = await ws1.send<{
        serverVersion: number;
        access: "rw" | "ro";
        baseHash: string;
      }>({ type: "openDocument", file: "scenes/main.scene" });
      expect(openedScene.access).toBe("rw");

      const sv2 = openedScene.serverVersion + 1;
      await ws1.send({
        type: "changeDocument",
        file: "scenes/main.scene",
        version: sv2,
        changes: [{ text: JSON.stringify({ entities: { hero: {} } }, null, 2) + "\n" }],
      });

      // Visual/MCP write to source-locked `scenes/main.scene` MUST fail with `MANAGED_IN_SOURCE_EDIT`!
      const snapshot = await visualClient.request({ type: "snapshot" });
      expect(snapshot.revision).not.toBe(tsSnapshot.revision);
      expect(snapshot.files["src/main.ts"]).toBe(updatedTs);
      expect(snapshot.files["scenes/other.scene"]).toContain("unsavedVisual");
      expect(snapshot.files["scenes/main.scene"]).toContain("hero");
      expect(Object.keys(visualClient.state.status.sourceDrafts ?? {})).toEqual([
        "scenes/main.scene",
      ]);
      await expect(
        visualClient.request({
          type: "preview",
          label: "conflicting edit",
          expectedRevision: snapshot.revision,
          commands: [
            { name: "entity.create", input: { file: "scenes/main.scene", entity: "blocked" } },
          ],
        }),
      ).rejects.toMatchObject({ code: "MANAGED_IN_SOURCE_EDIT" });
      await expect(
        visualClient.run("entity.create", { file: "scenes/main.scene", entity: "blocked" }),
      ).rejects.toMatchObject({ code: "MANAGED_IN_SOURCE_EDIT" });

      // `managedSave` saves ONLY `scenes/main.scene`, leaves `scenes/other.scene` unsaved on disk, and keeps `source` lock!
      const savedScene = await ws1.send<{
        superseded: boolean;
        dirty: boolean;
        baseHash: string;
        managedOwner: { mode: string };
      }>({
        type: "managedSave",
        file: "scenes/main.scene",
        docVersion: sv2,
        expectedDiskHash: openedScene.baseHash,
      });
      expect(savedScene.superseded).toBe(false);
      expect(savedScene.dirty).toBe(false);
      expect(savedScene.managedOwner.mode).toBe("source");
      expect(readFileSync(join(project, "scenes/main.scene"), "utf8")).toContain('"hero"');
      expect(readFileSync(join(project, "scenes/other.scene"), "utf8")).toBe(otherDiskBefore);
      expect(visualClient.state.status.unsaved).toContain("scenes/other.scene");

      // Visual write is STILL blocked until explicit `handoff`!
      await expect(
        visualClient.run("entity.create", { file: "scenes/main.scene", entity: "stillBlocked" }),
      ).rejects.toMatchObject({ code: "MANAGED_IN_SOURCE_EDIT" });

      // 6. Superseded managedSave: send `changeDocument(sv3)` -> `managedSave` -> immediately `changeDocument(sv4)`
      //    while disk I/O runs -> server MUST return `superseded: true`, keep `dirty: true`, and keep `source` lock!
      const sv3 = sv2 + 1;
      await ws1.send({
        type: "changeDocument",
        file: "scenes/main.scene",
        version: sv3,
        changes: [{ text: JSON.stringify({ entities: { hero: {}, step3: {} } }, null, 2) + "\n" }],
      });
      const saveP = ws1.send<{
        superseded: boolean;
        dirty: boolean;
        savedVersion: number;
        serverVersion: number;
        baseHash: string;
        managedOwner: { mode: string };
      }>({
        type: "managedSave",
        file: "scenes/main.scene",
        docVersion: sv3,
        expectedDiskHash: savedScene.baseHash,
      });
      const sv4 = sv3 + 1;
      const concurrentChangeP = ws1.send<{ ok: boolean; serverVersion: number }>({
        type: "changeDocument",
        file: "scenes/main.scene",
        version: sv4,
        changes: [
          {
            text: JSON.stringify({ entities: { hero: {}, step3: {}, step4: {} } }, null, 2) + "\n",
          },
        ],
      });
      const [supersededRes, concurrentChangeRes] = await Promise.all([saveP, concurrentChangeP]);
      expect(concurrentChangeRes.ok).toBe(true);
      expect(supersededRes.superseded).toBe(true);
      expect(supersededRes.dirty).toBe(true);
      expect(supersededRes.savedVersion).toBe(sv3);
      expect(supersededRes.serverVersion).toBe(sv4);
      expect(supersededRes.managedOwner.mode).toBe("source");

      // Save sv4 cleanly before handoff.
      const finalSave = await ws1.send<{ superseded: boolean; dirty: boolean }>({
        type: "managedSave",
        file: "scenes/main.scene",
        docVersion: sv4,
        expectedDiskHash: supersededRes.baseHash,
      });
      expect(finalSave.superseded).toBe(false);
      expect(finalSave.dirty).toBe(false);

      const file = "scenes/main.scene";
      const next = await ws1.send<{ serverVersion: number }>({ type: "openDocument", file });
      await ws1.send({
        type: "changeDocument",
        file,
        version: next.serverVersion + 1,
        changes: [{ text: '{"entities":{"draft":{}}}' }],
      });
      const observer = editorConnection(origin, token);
      try {
        await observer.ready();
        expect(Object.keys(observer.state.status.sourceDrafts ?? {})).toEqual([file]);
        await ws1.send({ type: "revertDocument", file });
        await waitUntil(() => !observer.state.status.sourceDrafts?.[file]);
        expect((await observer.request({ type: "snapshot" })).files[file]).toBeUndefined();
      } finally {
        observer.dispose();
      }

      // Explicit `handoff` releases lock back to `clean`!
      const handedOff = await ws1.send<{ owner: { mode: string } }>({
        type: "handoff",
        file: "scenes/main.scene",
      });
      expect(handedOff.owner.mode).toBe("clean");
      await visualClient.run("entity.create", {
        file: "scenes/main.scene",
        entity: "afterHandoff",
      });
    } finally {
      ws1.close();
      ws2.close();
      closeVisual();
      await stop?.();
      await env.dispose();
    }
  });

  function editorConnection(origin: string, token: string) {
    const socket = new URL(SOCKET_PATH, origin);
    socket.protocol = "ws:";
    return new SessionClient(
      openWebSocket(
        socket,
        token,
        (href, protocols) =>
          new WebSocket(href, { headers: { Origin: origin }, protocols: [...protocols] } as never),
      ),
    );
  }

  const recipe = "gangway.collision.json";
  const source = "collision/gangway.glb";
  const target = "collision/ramp.glb";

  async function collisionWorkspace(name: string, { reference = source, shared = false } = {}) {
    const project = join(tempRoot, name);
    makeProject(project);
    writeFileSync(
      join(project, "takten.json"),
      JSON.stringify({ name: "code-ws-test", plugins: [{ use: "@takten/media/collision" }] }),
    );
    const example = join(ENGINE_ROOT, "tools/media/tests/fixtures");
    mkdirSync(join(project, "collision"));
    copyFileSync(join(example, "gangway.glb"), join(project, source));
    const insensitive = isCaseInsensitiveRoot(project);
    if (reference !== source && !insensitive) {
      copyFileSync(join(project, source), join(project, reference));
    }
    copyFileSync(join(example, "gangway.glb"), join(project, "draft.glb"));
    const second = "other.collision.json";
    const data = JSON.parse(readFileSync(join(example, recipe), "utf8"));
    writeFileSync(join(project, recipe), JSON.stringify({ ...data, source: reference }));
    if (shared) {
      copyFileSync(join(project, source), join(project, "only-draft.glb"));
      writeFileSync(
        join(project, second),
        JSON.stringify({ ...data, name: "other", source: "draft.glb" }),
      );
    }
    const readSource = () => JSON.parse(readFileSync(join(project, recipe), "utf8")).source;

    const env = await createEditorTestHost(project);
    const { url, token, stop } = await openEditor(env.host, 0);
    const { origin } = new URL(url);
    const client = editorConnection(origin, token);
    const request = (path: string, body: unknown) =>
      fetch(origin + path, {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const post = (action: string, body: object) =>
      request(`/_editor/code/${action}`, { connectionId: client.connectionId, ...body });
    return {
      project,
      readSource,
      client,
      post,
      request,
      origin,
      token,
      second,
      insensitive,
      async [Symbol.asyncDispose]() {
        client.dispose();
        await stop?.();
        await env.dispose();
      },
    };
  }

  test("collision recipe rename belongs to its editor and folder moves preserve independent visual edits", async () => {
    await using workspace = await collisionWorkspace("collision-undo");
    const { project, client, readSource, post } = workspace;
    await client.ready();
    for (const path of [source, "collision"]) {
      const deletion = await post("delete", { path });
      expect(deletion.status).toBe(409);
      expect(await deletion.text()).toContain(recipe);
      expect(existsSync(join(project, source))).toBe(true);
    }
    const { origin, token } = workspace;
    const peer = editorConnection(origin, token);
    const bridge = new CodeLspBridge(
      token,
      {
        connection: client,
        service: {
          async post(path: string, body: unknown) {
            const response = await workspace.request(path, body);
            if (!response.ok) throw new Error(await response.text());
            return response.json();
          },
        },
      } as unknown as EditorService,
      new CodeWorkspaceStore(),
    );
    try {
      await peer.ready();
      const rejected = await post("rename", {
        from: source,
        to: target,
        connectionId: peer.state.source,
      });
      expect(rejected.status).toBe(409);
      await bridge.renameEntry(source, target);
      await peer.request({ type: "undo" });
      expect(readSource()).toBe(target);
    } finally {
      bridge.dispose();
      peer.dispose();
    }
    expect(existsSync(join(project, target))).toBe(true);
    expect(await client.read(recipe)).toMatchObject({ content: { source: target } });
    await client.request({ type: "undo" });
    expect(readSource()).toBe(source);
    expect(existsSync(join(project, source))).toBe(true);

    // Immediately after undo, change only the visual copy before moving the folder on disk.
    await client.run("data.set", { file: recipe, path: ["source"], value: "draft.glb" });
    const folder = await post("rename", { from: "collision", to: "proxies" });
    expect(folder.status, await folder.text()).toBe(200);
    expect(readSource()).toBe("proxies/gangway.glb");
    expect(existsSync(join(project, "proxies/gangway.glb"))).toBe(true);
    expect(await client.read(recipe)).toMatchObject({ content: { source: "draft.glb" } });
    expect((await post("delete", { path: "draft.glb" })).status).toBe(409);
    const draft = await post("rename", { from: "draft.glb", to: "preview.glb" });
    expect(draft.status, await draft.text()).toBe(200);
    expect(await client.read(recipe)).toMatchObject({ content: { source: "preview.glb" } });
    expect(readSource()).toBe("proxies/gangway.glb");
  });

  test("collision recipe source drafts guard shared references during rename, undo and redo", async () => {
    await using workspace = await collisionWorkspace("collision-drafts", { shared: true });
    const { project, client, readSource, post, origin, token, second } = workspace;
    await client.ready();
    const editor = new TestLspWsClient(origin, token);
    const changeSource = async (file: string, path: string, version: number) => {
      const data = JSON.parse(readFileSync(join(project, file), "utf8"));
      const change = await editor.send({
        type: "changeDocument",
        file,
        version,
        changes: [{ text: JSON.stringify({ ...data, source: path }) }],
      });
      expect(change).toMatchObject({ ok: true });
    };
    const draft = async (file: string, path: string) => {
      const opened = await editor.send<{ serverVersion: number }>({ type: "openDocument", file });
      await changeSource(file, path, opened.serverVersion + 1);
      return opened.serverVersion + 1;
    };
    const rename = () => post("rename", { from: source, to: target });
    try {
      await editor.ready;
      const version = await draft(second, source);
      const locked = await rename();
      expect(locked.status).toBe(409);
      expect(await locked.text()).toContain(second);
      expect(readSource()).toBe(source);
      expect(existsSync(join(project, source))).toBe(true);
      // The existing source owner can type a new reference during the disk exchange.
      await changeSource(second, "only-draft.glb", version + 1);
      {
        const exchange = ProjectFiles.prototype.exchange;
        using _exchange = spyOn(ProjectFiles.prototype, "exchange").mockImplementation(
          async function (this: ProjectFiles, ...args) {
            if (args[0] === recipe) await changeSource(second, source, version + 2);
            return exchange.apply(this, args);
          },
        );
        const raced = await rename();
        expect(raced.status).toBe(409);
        expect(await raced.text()).toContain(second);
        expect(readSource()).toBe(source);
        expect(existsSync(join(project, source))).toBe(true);
        expect(existsSync(join(project, target))).toBe(false);
        expect(client.state.status.canUndo).toBe(false);
      }

      await editor.send({ type: "closeDocument", file: second });
      expect((await rename()).status).toBe(200);
      for (const [type, path] of [
        ["undo", target],
        ["redo", source],
      ] as const) {
        await draft(second, path);
        await expect(client.request({ type })).rejects.toThrow(second);
        expect(readSource()).toBe(path);
        expect(existsSync(join(project, path))).toBe(true);
        await editor.send({ type: "closeDocument", file: second });
        await client.request({ type });
      }
      expect(readSource()).toBe(target);
      await draft(recipe, "only-draft.glb");
      expect((await post("delete", { path: "only-draft.glb" })).status).toBe(409);
      expect((await post("rename", { from: "only-draft.glb", to: "preview.glb" })).status).toBe(
        409,
      );
      expect(existsSync(join(project, "only-draft.glb"))).toBe(true);
    } finally {
      editor.close();
    }
  });

  test("collision recipe rename checks saved references from another editor on undo and redo", async () => {
    await using workspace = await collisionWorkspace("collision-saved-peer", { shared: true });
    const { project, client, readSource, post, origin, token, second, insensitive } = workspace;
    await client.ready();
    const peer = editorConnection(origin, token);
    const saveSource = async (value: string) => {
      await peer.run("data.set", { file: second, path: ["source"], value });
      await peer.request({ type: "save" });
      expect(JSON.parse(readFileSync(join(project, second), "utf8")).source).toBe(value);
    };
    try {
      await peer.ready();
      const moved = await post("rename", { from: source, to: target });
      expect(moved.status, await moved.text()).toBe(200);
      for (const [type, from, to, reference] of [
        ["undo", target, source, "collision/Ramp.glb"],
        ["redo", source, target, "collision/Gangway.glb"],
      ] as const) {
        if (!insensitive) copyFileSync(join(project, from), join(project, reference));
        await saveSource(reference);
        if (insensitive) {
          await expect(client.request({ type })).rejects.toMatchObject({
            code: "CONFLICT",
            issues: [{ file: second, path: "/source", message: `names ${reference}` }],
          });
          expect(readSource()).toBe(from);
          expect(existsSync(join(project, from))).toBe(true);
          expect(existsSync(join(project, to))).toBe(false);
          await saveSource("draft.glb");
        }
        await client.request({ type });
        expect(readSource()).toBe(to);
        expect(existsSync(join(project, to))).toBe(true);
        if (!insensitive) expect(existsSync(join(project, reference))).toBe(true);
      }
    } finally {
      peer.dispose();
    }
  });

  test("collision recipe references follow the project volume's case rules", async () => {
    const reference = "collision/Gangway.glb";
    await using workspace = await collisionWorkspace("collision-case", { reference });
    const { insensitive, client, readSource, post } = workspace;
    await client.ready();
    const moved = await post("rename", { from: source, to: target });
    expect(moved.status, await moved.text()).toBe(200);
    expect(readSource()).toBe(insensitive ? target : reference);
    if (insensitive) {
      await client.request({ type: "undo" });
      expect(readSource()).toBe(reference);
    }
    expect((await post("delete", { path: insensitive ? source : target })).status).toBe(
      insensitive ? 409 : 200,
    );
  });

  test("directory delete/move enforces subtree policy & reference guards, stages asset deletes, and serializes concurrent renames", async () => {
    const project = join(tempRoot, "dir-policy-and-rename-race");
    makeProject(project);
    mkdirSync(join(project, "assets/chars"), { recursive: true });
    mkdirSync(join(project, "prefabs/enemies"), { recursive: true });
    mkdirSync(join(project, "src/dir-with-link"), { recursive: true });
    mkdirSync(join(project, "src/dir-with-fifo"), { recursive: true });

    writeFileSync(join(project, ".takten/tables.ts"), 'export type UnitsId = "hero" | "slime";\n');
    writeFileSync(join(project, ".takten/services.env"), "SECRET=1\n");
    writeFileSync(
      join(project, "src/authoring.ts"),
      [
        `import { ComponentRegistry } from "@takten/scene";`,
        `import { authoring as sprite } from "@takten/sprite/authoring";`,
        `import { authoring as transform } from "@takten/transform/authoring";`,
        `export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, sprite);`,
        ``,
      ].join("\n"),
    );
    writeFileSync(join(project, "assets/chars/hero.png"), "hero-bytes");
    writeFileSync(join(project, "assets/chars/.keep"), "");
    writeFileSync(join(project, "assets/unused.png"), "unused-bytes");
    writeFileSync(join(project, "prefabs/enemies/.keep"), "");
    writeFileSync(
      join(project, "prefabs/enemies/enemy.prefab"),
      JSON.stringify({ entities: { body: { Transform2D: { x: 0, y: 0 } } }, root: "body" }) + "\n",
    );
    writeFileSync(
      join(project, "scenes/main.scene"),
      JSON.stringify({
        entities: {
          player: { Sprite: { texture: "chars/hero.png", layer: "world" } },
          foe: { prefab: "prefabs/enemies/enemy" },
        },
      }) + "\n",
    );
    writeFileSync(join(project, "scenes/unused.scene"), `{"entities":{}}\n`);
    writeFileSync(join(project, "src/raceA.ts"), "export const winner = 'A';\n");
    writeFileSync(join(project, "src/raceB.ts"), "export const winner = 'B';\n");
    symlinkSync(join(project, "src/main.ts"), join(project, "src/dir-with-link/sym.ts"));
    expect(Bun.spawnSync(["mkfifo", join(project, "src/dir-with-fifo/pipe.ts")]).exitCode).toBe(0);

    const env = await createEditorTestHost(project);
    const { url, token, stop } = await openEditor(env.host, 0);
    const { origin } = new URL(url);
    const client = editorConnection(origin, token);
    const headers = {
      Origin: origin,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
    const post = (path: string, body: object) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ connectionId: client.connectionId, ...body }),
      });

    try {
      await client.ready();
      // 1. Plain unreferenced asset delete succeeds via `asset.delete { file, to }` staging.
      const delUnusedAsset = await post("/_editor/code/delete", { path: "assets/unused.png" });
      expect(delUnusedAsset.status).toBe(200);
      expect(existsSync(join(project, "assets/unused.png"))).toBe(false);
      await client.request({ type: "undo" });
      expect(readFileSync(join(project, "assets/unused.png"), "utf8")).toBe("unused-bytes");

      // 2. Unreferenced managed scene delete succeeds.
      const delUnusedScene = await post("/_editor/code/delete", { path: "scenes/unused.scene" });
      expect(delUnusedScene.status).toBe(200);
      expect(existsSync(join(project, "scenes/unused.scene"))).toBe(false);

      // 3. Directory delete on `assets/chars` (contains `chars/hero.png` referenced by `scenes/main.scene`) is refused (409)!
      const delAssetsDir = await post("/_editor/code/delete", { path: "assets/chars" });
      expect(delAssetsDir.status).toBe(409);
      expect(existsSync(join(project, "assets/chars/hero.png"))).toBe(true);

      // 4. Directory delete on `prefabs/enemies` (contains `enemies/enemy.prefab` referenced by `scenes/main.scene`) is refused (409)!
      const delPrefabsDir = await post("/_editor/code/delete", { path: "prefabs/enemies" });
      expect(delPrefabsDir.status).toBe(409);
      expect(existsSync(join(project, "prefabs/enemies/enemy.prefab"))).toBe(true);

      // 5. Directory delete/rename containing nested symlink or FIFO is refused by subtree policy (403)!
      expect((await post("/_editor/code/delete", { path: "src/dir-with-link" })).status).toBe(403);
      expect((await post("/_editor/code/delete", { path: "src/dir-with-fifo" })).status).toBe(403);
      expect(
        (
          await post("/_editor/code/rename", {
            from: "src/dir-with-link",
            to: "src/dir-moved-link",
          })
        ).status,
      ).toBe(403);

      // 5b. R2 #1: Dotfile (`.keep`) inside `assets/chars` or `prefabs/enemies` MUST NOT bypass managed `asset.rename`!
      // Moving `assets/chars` outside `assets/` (`src/escaped-chars`) is refused (409), NOT executed via raw `renameAtomic`!
      const escapeAssetsRename = await post("/_editor/code/rename", {
        from: "assets/chars",
        to: "src/escaped-chars",
      });
      expect(escapeAssetsRename.status).toBe(409);
      expect(existsSync(join(project, "assets/chars/hero.png"))).toBe(true);
      expect(existsSync(join(project, "src/escaped-chars"))).toBe(false);

      // Moving `prefabs/enemies` into a dot-directory (`prefabs/.hidden-enemies`) is refused (409)!
      const dotDirRename = await post("/_editor/code/rename", {
        from: "prefabs/enemies",
        to: "prefabs/.hidden-enemies",
      });
      expect(dotDirRename.status).toBe(409);
      expect(existsSync(join(project, "prefabs/enemies/enemy.prefab"))).toBe(true);

      // Valid rename `assets/chars` -> `assets/heroes` runs `asset.rename`, rewrites `scenes/main.scene`
      // `Sprite.texture` to `"heroes/hero.png"`, AND moves sibling `.keep`!
      const validAssetsRename = await post("/_editor/code/rename", {
        from: "assets/chars",
        to: "assets/heroes",
      });
      expect(validAssetsRename.status).toBe(200);
      expect(existsSync(join(project, "assets/heroes/hero.png"))).toBe(true);
      expect(existsSync(join(project, "assets/heroes/.keep"))).toBe(true);
      expect(readFileSync(join(project, "scenes/main.scene"), "utf8")).toContain(
        '"heroes/hero.png"',
      );

      // 6. Concurrent same-session renames targeting the same destination serialize cleanly:
      //    one succeeds (200), the other rejects (409), and the loser file is preserved untouched!
      const [rA, rB] = await Promise.all([
        post("/_editor/code/rename", { from: "src/raceA.ts", to: "src/raceTarget.ts" }),
        post("/_editor/code/rename", { from: "src/raceB.ts", to: "src/raceTarget.ts" }),
      ]);
      expect([rA.status, rB.status].sort()).toEqual([200, 409]);
      expect(existsSync(join(project, "src/raceTarget.ts"))).toBe(true);
      if (rA.status === 200) {
        expect(readFileSync(join(project, "src/raceTarget.ts"), "utf8")).toBe(
          "export const winner = 'A';\n",
        );
        expect(readFileSync(join(project, "src/raceB.ts"), "utf8")).toBe(
          "export const winner = 'B';\n",
        );
      } else {
        expect(readFileSync(join(project, "src/raceTarget.ts"), "utf8")).toBe(
          "export const winner = 'B';\n",
        );
        expect(readFileSync(join(project, "src/raceA.ts"), "utf8")).toBe(
          "export const winner = 'A';\n",
        );
      }
    } finally {
      client.dispose();
      await stop?.();
      await env.dispose();
    }
  });

  test("rejected changeDocument never strands ManagedEditOwner locks, and markSaved requires a valid single-use server SaveReceipt", async () => {
    const project = join(tempRoot, "lock-rollback-and-receipts");
    makeProject(project);

    const env = await createEditorTestHost(project);
    const { url, token, stop } = await openEditor(env.host, 0);
    const { origin } = new URL(url);
    const { client: visualClient, close: closeVisual } = await env.openSession();
    const ws1 = new TestLspWsClient(origin, token);
    const ws2 = new TestLspWsClient(origin, token);

    const post = (path: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      });

    try {
      await Promise.all([ws1.ready, ws2.ready]);
      const openedMain = await ws1.send<{ serverVersion: number; access: "rw" | "ro" }>({
        type: "openDocument",
        file: "scenes/main.scene",
      });
      expect(openedMain.access).toBe("rw");
      const openedRo = await ws2.send<{ access: "rw" | "ro" }>({
        type: "openDocument",
        file: "scenes/main.scene",
      });
      expect(openedRo.access).toBe("ro");

      // 1a. Read-only observer `ws2` attempting `changeDocument` fails (`read-only`) and MUST NOT lock `scenes/main.scene`.
      const roReject = await ws2.send<{ ok: boolean; reason?: string }>({
        type: "changeDocument",
        file: "scenes/main.scene",
        version: openedMain.serverVersion + 1,
        changes: [{ text: '{"entities":{"roHack":{}}}\n' }],
      });
      expect(roReject.ok).toBe(false);
      expect(roReject.reason).toBe("read-only");

      // 1b. Unopened managed document `scenes/other.scene` edit fails (`not-open`) and MUST NOT lock `scenes/other.scene`.
      const notOpenReject = await ws1.send<{ ok: boolean; reason?: string }>({
        type: "changeDocument",
        file: "scenes/other.scene",
        version: 2,
        changes: [{ text: '{"entities":{"unopened":{}}}\n' }],
      });
      expect(notOpenReject.ok).toBe(false);
      expect(notOpenReject.reason).toBe("not-open");

      // 1c. Non-monotonic version on `scenes/main.scene` fails (`non-monotonic-version`) and MUST NOT lock `scenes/main.scene`.
      const staleVerReject = await ws1.send<{ ok: boolean; reason?: string }>({
        type: "changeDocument",
        file: "scenes/main.scene",
        version: openedMain.serverVersion,
        changes: [{ text: '{"entities":{"staleVer":{}}}\n' }],
      });
      expect(staleVerReject.ok).toBe(false);
      expect(staleVerReject.reason).toBe("non-monotonic-version");

      // 1d. Oversized (> 2 MiB) buffer edit acquires then rolls back `source` lock (`too-large`), never stranding lock!
      const tooLargeReject = await ws1.send<{ ok: boolean; reason?: string }>({
        type: "changeDocument",
        file: "scenes/main.scene",
        version: openedMain.serverVersion + 1,
        changes: [{ text: "x".repeat(MAX_CODE_FILE_BYTES + 128) }],
      });
      expect(tooLargeReject.ok).toBe(false);
      expect(tooLargeReject.reason).toBe("too-large");

      // Prove neither `scenes/main.scene` nor `scenes/other.scene` was stranded in `source` lock!
      await visualClient.run("entity.create", { file: "scenes/main.scene", entity: "visualOk1" });
      await visualClient.run("entity.create", { file: "scenes/other.scene", entity: "visualOk2" });

      // 2. Server-minted SaveReceipt enforcement on `markSaved`:
      const openedTs = await ws1.send<{ serverVersion: number; baseHash: string }>({
        type: "openDocument",
        file: "src/main.ts",
      });
      const tsV2 = openedTs.serverVersion + 1;
      const nextTsText =
        readFileSync(join(project, "src/main.ts"), "utf8") + "export const receiptTest = 1;\n";
      await ws1.send({
        type: "changeDocument",
        file: "src/main.ts",
        version: tsV2,
        changes: [{ text: nextTsText }],
      });

      // 2a. Legacy credential-less `markSaved` without `receipt` is rejected (`BAD_MESSAGE`).
      await expect(
        ws1.send({
          type: "markSaved",
          file: "src/main.ts",
          savedVersion: tsV2,
          baseHash: openedTs.baseHash,
        }),
      ).rejects.toMatchObject({ code: "BAD_MESSAGE" });

      // 2b. Forged receipt string is rejected (`INVALID_SAVE_RECEIPT`).
      await expect(
        ws1.send({
          type: "markSaved",
          file: "src/main.ts",
          receipt: "sr_999_forged",
        }),
      ).rejects.toMatchObject({ code: "INVALID_SAVE_RECEIPT" });

      // 2c. R2 #2: Client-reported `ownerSessionId` / `docVersion` in HTTP body is strictly rejected (400),
      // and saving an owned open document without valid `X-Takten-Lsp-Session` proof or with `ws2` proof is rejected (409)!
      const bodySpoofHttp = await post(
        "/_editor/code/save",
        {
          file: "src/main.ts",
          text: nextTsText,
          baseHash: openedTs.baseHash,
          ownerSessionId: ws1.sessionId,
          docVersion: tsV2,
        },
        { [LSP_SESSION_HEADER]: ws1.sessionProof },
      );
      expect(bodySpoofHttp.status).toBe(400);

      const unauthOwnerSave = await post("/_editor/code/save", {
        file: "src/main.ts",
        text: nextTsText,
        baseHash: openedTs.baseHash,
      });
      expect(unauthOwnerSave.status).toBe(409);

      const wrongSecretSave = await post(
        "/_editor/code/save",
        {
          file: "src/main.ts",
          text: nextTsText,
          baseHash: openedTs.baseHash,
        },
        { [LSP_SESSION_HEADER]: `${ws1.sessionId}:forged-secret` },
      );
      expect(wrongSecretSave.status).toBe(409);

      const otherSessionSave = await post(
        "/_editor/code/save",
        {
          file: "src/main.ts",
          text: nextTsText,
          baseHash: openedTs.baseHash,
        },
        { [LSP_SESSION_HEADER]: ws2.sessionProof },
      );
      expect(otherSessionSave.status).toBe(409);

      // Saving an unopened file succeeds on disk (200) and issues ZERO `saveReceipt`.
      writeFileSync(join(project, "src/unopened.ts"), "export const u = 1;\n");
      const unopenedHash = new Bun.CryptoHasher("sha256")
        .update("export const u = 1;\n")
        .digest("hex");
      const unopenedSave = await post(
        "/_editor/code/save",
        {
          file: "src/unopened.ts",
          text: "export const u = 2;\n",
          baseHash: unopenedHash,
        },
        { [LSP_SESSION_HEADER]: ws1.sessionProof },
      );
      expect(unopenedSave.status).toBe(200);
      expect(
        ((await unopenedSave.json()) as { readonly saveReceipt?: unknown }).saveReceipt,
      ).toBeUndefined();

      // Authenticated `ws1.sessionProof` mints a receipt bound to server `(docId, dev, ino, tsV2, baseHash, expiresAt)`.
      const saveHttp = await post(
        "/_editor/code/save",
        {
          file: "src/main.ts",
          text: nextTsText,
          baseHash: openedTs.baseHash,
        },
        { [LSP_SESSION_HEADER]: ws1.sessionProof },
      );
      expect(saveHttp.status).toBe(200);
      const savedPayload = (await saveHttp.json()) as {
        readonly baseHash: string;
        readonly saveReceipt: {
          readonly receipt: string;
          readonly docId: string;
          readonly version: number;
          readonly dev: string;
          readonly ino: string;
          readonly expiresAt: number;
        };
      };
      const receiptToken = savedPayload.saveReceipt.receipt;
      expect(typeof receiptToken).toBe("string");
      expect(savedPayload.saveReceipt.version).toBe(tsV2);
      expect(savedPayload.saveReceipt.docId.length).toBeGreaterThan(0);

      // 2d. Another session (`ws2`) cannot redeem `ws1`'s receipt, and wrong file cannot redeem it!
      await ws1.send({ type: "openDocument", file: "src/authoring.ts" });
      await expect(
        ws2.send({
          type: "markSaved",
          file: "src/main.ts",
          receipt: receiptToken,
        }),
      ).rejects.toMatchObject({ code: "INVALID_SAVE_RECEIPT" });
      await expect(
        ws1.send({
          type: "markSaved",
          file: "src/authoring.ts",
          receipt: receiptToken,
        }),
      ).rejects.toMatchObject({ code: "INVALID_SAVE_RECEIPT" });

      // 2e. Legitimate owner `ws1` redeems receipt -> `dirty: false`!
      const marked = await ws1.send<{ dirty: boolean; savedVersion: number }>({
        type: "markSaved",
        file: "src/main.ts",
        receipt: receiptToken,
      });
      expect(marked.dirty).toBe(false);
      expect(marked.savedVersion).toBe(tsV2);

      // 2f. Replaying the already-consumed single-use receipt is rejected (`INVALID_SAVE_RECEIPT`).
      await expect(
        ws1.send({
          type: "markSaved",
          file: "src/main.ts",
          receipt: receiptToken,
        }),
      ).rejects.toMatchObject({ code: "INVALID_SAVE_RECEIPT" });

      // 2g. Closing & reopening `src/main.ts` (`doc_1` -> `doc_2`) invalidates an unredeemed receipt from `doc_1`!
      const tsV3 = tsV2 + 1;
      const nextTsText2 = nextTsText + "export const receiptTest2 = 2;\n";
      await ws1.send({
        type: "changeDocument",
        file: "src/main.ts",
        version: tsV3,
        changes: [{ text: nextTsText2 }],
      });
      const saveDoc1Again = await post(
        "/_editor/code/save",
        {
          file: "src/main.ts",
          text: nextTsText2,
          baseHash: savedPayload.baseHash,
        },
        { [LSP_SESSION_HEADER]: ws1.sessionProof },
      );
      expect(saveDoc1Again.status).toBe(200);
      const staleDocIdReceipt = (
        (await saveDoc1Again.json()) as {
          readonly baseHash: string;
          readonly saveReceipt: { readonly receipt: string };
        }
      ).saveReceipt.receipt;

      // Close on both ws1 and ws2 so `src/main.ts` leaves `editor-open`, then reopen (minting a fresh `docId`).
      await ws1.send({ type: "closeDocument", file: "src/main.ts" });
      await ws2.send({ type: "closeDocument", file: "src/main.ts" });
      const reopenedTs = await ws1.send<{ docId: string; serverVersion: number; baseHash: string }>(
        { type: "openDocument", file: "src/main.ts" },
      );
      expect(reopenedTs.docId).not.toBe(savedPayload.saveReceipt.docId);
      await expect(
        ws1.send({
          type: "markSaved",
          file: "src/main.ts",
          receipt: staleDocIdReceipt,
        }),
      ).rejects.toMatchObject({ code: "INVALID_SAVE_RECEIPT" });

      // 2h. Replacing the file inode on disk before redeeming `markSaved` invalidates the receipt (`(dev, ino)` mismatch)!
      const tsReopenNext = reopenedTs.serverVersion + 1;
      const nextTsText3 = nextTsText2 + "export const receiptTest3 = 3;\n";
      await ws1.send({
        type: "changeDocument",
        file: "src/main.ts",
        version: tsReopenNext,
        changes: [{ text: nextTsText3 }],
      });
      const saveBeforeInodeSwap = await post(
        "/_editor/code/save",
        {
          file: "src/main.ts",
          text: nextTsText3,
          baseHash: reopenedTs.baseHash,
        },
        { [LSP_SESSION_HEADER]: ws1.sessionProof },
      );
      expect(saveBeforeInodeSwap.status).toBe(200);
      const inodeSwapReceipt = (
        (await saveBeforeInodeSwap.json()) as {
          readonly saveReceipt: { readonly receipt: string };
        }
      ).saveReceipt.receipt;
      const tmpSwapPath = join(project, "src/.inode-swap-tmp.ts");
      writeFileSync(tmpSwapPath, nextTsText3);
      renameSync(tmpSwapPath, join(project, "src/main.ts"));
      await expect(
        ws1.send({
          type: "markSaved",
          file: "src/main.ts",
          receipt: inodeSwapReceipt,
        }),
      ).rejects.toMatchObject({ code: "INVALID_SAVE_RECEIPT" });

      // 2i. TTL expiration in `SaveReceiptRegistry` rejects expired receipts deterministically.
      let fakeClock = 10_000;
      const ttlRegistry = new SaveReceiptRegistry({ ttlMs: 500, now: () => fakeClock });
      const issuedShort = ttlRegistry.issue({
        docId: "doc_ttl",
        absPath: join(project, "src/main.ts"),
        file: "src/main.ts",
        identity: { dev: 1n, ino: 2n },
        ownerSessionId: "s1",
        version: 1,
        baseHash: "h1",
      });
      fakeClock = 10_501;
      const expiredRes = ttlRegistry.consume({
        receipt: issuedShort.receipt,
        file: "src/main.ts",
        docId: "doc_ttl",
        docUri: issuedShort.docUri,
        identity: { dev: 1n, ino: 2n },
        contentHash: "h1",
        sessionId: "s1",
      });
      expect(expiredRes).toEqual({ ok: false, reason: "Save receipt has expired" });
    } finally {
      ws1.close();
      ws2.close();
      closeVisual();
      await stop?.();
      await env.dispose();
    }
  });

  test("live uncommitted TypeScript and visual/source references block destructive managed saves and deletes before disk write", async () => {
    const project = join(tempRoot, "live-uncommitted-refs");
    makeProject(project);
    mkdirSync(join(project, "locales"), { recursive: true });
    mkdirSync(join(project, "prefabs"), { recursive: true });

    writeFileSync(
      join(project, "takten.json"),
      JSON.stringify({
        name: "live-uncommitted-refs",
        i18n: { source: "zh-CN", locales: [] },
      }),
    );
    writeFileSync(
      join(project, "locales/zh-CN.messages"),
      JSON.stringify({ "msg.keep": "保留", "msg.live": "编辑中引用" }, null, 2) + "\n",
    );
    writeFileSync(
      join(project, "prefabs/box.prefab"),
      JSON.stringify({ entities: { body: {} }, root: "body" }, null, 2) + "\n",
    );
    writeFileSync(
      join(project, "src/main.ts"),
      [
        `import { createApp, type App } from "@takten/core";`,
        `import { defineI18n } from "@takten/i18n";`,
        `import type { MessageParamsMap } from "@project/messages";`,
        `import { Effect } from "effect";`,
        `const Texts = defineI18n<MessageParamsMap>()({`,
        `  source: "zh-CN",`,
        `  catalog: { "msg.keep": "保留", "msg.live": "编辑中引用" },`,
        `  locales: {},`,
        `});`,
        `export const show = (app: App) => app.get(Texts).t("msg.keep");`,
        `export const inputs = [];`,
        `export const configure = (options: Parameters<typeof createApp>[0]) => Effect.succeed(createApp(options));`,
        ``,
      ].join("\n"),
    );

    const env = await createEditorTestHost(project);
    const { url, token, stop } = await openEditor(env.host, 0);
    const { origin } = new URL(url);
    const { client: visualClient, close: closeVisual } = await env.openSession();
    const ws1 = new TestLspWsClient(origin, token);

    try {
      await ws1.ready;
      await waitUntil(() => ws1.lspGeneration >= 1);

      // 1. Add an UNCOMMITTED reference to `"msg.live"` in `src/main.ts` (in-memory LSP buffer only, NOT saved to disk).
      const openedTs = await ws1.send<{ serverVersion: number }>({
        type: "openDocument",
        file: "src/main.ts",
      });
      const liveTsText = readFileSync(join(project, "src/main.ts"), "utf8").replace(
        't("msg.keep")',
        't("msg.live")',
      );
      await ws1.send({
        type: "changeDocument",
        file: "src/main.ts",
        version: openedTs.serverVersion + 1,
        changes: [{ text: liveTsText }],
      });

      // Attempt to remove `"msg.live"` via `managedSave` on `locales/zh-CN.messages` -> MUST be blocked by live TS overlay!
      const openedMsg = await ws1.send<{ serverVersion: number; baseHash: string }>({
        type: "openDocument",
        file: "locales/zh-CN.messages",
      });
      const msgV2 = openedMsg.serverVersion + 1;
      await ws1.send({
        type: "changeDocument",
        file: "locales/zh-CN.messages",
        version: msgV2,
        changes: [{ text: JSON.stringify({ "msg.keep": "保留" }, null, 2) + "\n" }],
      });
      let saveErr: unknown;
      try {
        await ws1.send({
          type: "managedSave",
          file: "locales/zh-CN.messages",
          docVersion: msgV2,
          expectedDiskHash: openedMsg.baseHash,
        });
      } catch (err) {
        saveErr = err;
      }
      expect(saveErr).toBeDefined();
      expect(readFileSync(join(project, "locales/zh-CN.messages"), "utf8")).toContain('"msg.live"');

      // 2. Add an UNCOMMITTED visual prefab instance referencing `prefabs/box` in `scenes/other.scene` (not saved to disk),
      //    then try deleting `prefabs/box.prefab` -> MUST be refused (409) before touching disk!
      await visualClient.run("prefab.instantiate", {
        file: "scenes/other.scene",
        entity: "liveBoxInstance",
        prefab: "prefabs/box",
      });
      const delPrefabRes = await fetch(`${origin}/_editor/code/delete`, {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "prefabs/box.prefab" }),
      });
      expect(delPrefabRes.status).toBe(409);
      expect(existsSync(join(project, "prefabs/box.prefab"))).toBe(true);
    } finally {
      ws1.close();
      closeVisual();
      await stop?.();
      await env.dispose();
    }
  });

  test("rejects FIFOs without hanging, enforces strict CSP with zero inline scripts on healthy and failure pages, and preserves drafts + fresh scene models in a real browser", async () => {
    const project = join(tempRoot, "browser-csp-reconnect-and-models");
    makeProject(project);
    expect(Bun.spawnSync(["mkfifo", join(project, "src/named.pipe")]).exitCode).toBe(0);

    // First verify broken project serves strict CSP + external failure assets with zero inline scripts.
    const brokenProject = join(tempRoot, "broken-csp-page");
    makeProject(brokenProject);
    writeFileSync(join(brokenProject, "src/main.ts"), "export const syntaxError = (;\n");
    const brokenEnv = await createEditorTestHost(brokenProject);
    const brokenEditor = await openEditor(brokenEnv.host, 0);
    try {
      const brokenOrigin = new URL(brokenEditor.url).origin;
      const failRes = await fetch(brokenOrigin, {
        headers: { Host: new URL(brokenOrigin).host },
      });
      expect(failRes.status).toBe(500);
      const failCsp = failRes.headers.get("content-security-policy") ?? "";
      expect(failCsp).toContain("default-src 'none'");
      expect(failCsp).toContain("script-src 'self' 'wasm-unsafe-eval';");
      expect(failCsp).not.toContain("'unsafe-eval'");
      const failHtml = await failRes.text();
      expect(/<script(?![^>]*\bsrc=)/i.test(failHtml)).toBe(false);
      expect((await fetch(`${brokenOrigin}/_editor/failure.js`)).status).toBe(200);
      expect((await fetch(`${brokenOrigin}/_editor/failure.css`)).status).toBe(200);
    } finally {
      await brokenEditor.stop?.();
      await brokenEnv.dispose();
    }

    const env = await createEditorTestHost(project);
    const { url, token, stop } = await openEditor(env.host, 0);
    const { origin } = new URL(url);
    const { client: visualClient, close: closeVisual } = await env.openSession();
    const verifierWs = new TestLspWsClient(origin, token);
    await using view = await openWebView({ width: 1280, height: 800 });

    try {
      await verifierWs.ready;
      await waitUntil(() => verifierWs.lspGeneration >= 1);

      // 1. Healthy HTML has strict CSP header & zero inline `<script>` tags.
      const okHtmlRes = await fetch(origin);
      expect(okHtmlRes.status).toBe(200);
      const okCsp = okHtmlRes.headers.get("content-security-policy") ?? "";
      expect(okCsp).toContain("default-src 'none'");
      expect(okCsp).toContain("script-src 'self' 'wasm-unsafe-eval';");
      expect(okCsp).not.toContain("'unsafe-eval'");
      const okHtml = await okHtmlRes.text();
      expect(/<script(?![^>]*\bsrc=)/i.test(okHtml)).toBe(false);

      // 2. FIFO read over HTTP (`/_editor/code/read`) and WS (`openDocument`) fails fast (< 2s) without blocking.
      const fifoStarted = Date.now();
      const fifoHttp = await fetch(`${origin}/_editor/code/read`, {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ file: "src/named.pipe" }),
      });
      expect(fifoHttp.status).toBe(403);
      await expect(
        verifierWs.send({ type: "openDocument", file: "src/named.pipe" }),
      ).rejects.toBeDefined();
      expect(Date.now() - fifoStarted).toBeLessThan(8_000);

      // 3. Real Browser (`openWebView`) end-to-end verification:
      await view.navigate(`${url}#${token}`);
      const evalWait = async (expr: string, label: string, timeoutMs = 15_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await view.evaluate(expr)) return;
          await Bun.sleep(30);
        }
        throw new Error(`Timed out waiting in browser for: ${label}`);
      };

      await evalWait(`document.querySelectorAll('[role="tab"]').length >= 2`, "workbench tabs");
      await view.evaluate(`(() => {
        window.__nativeConfirmCalls = 0;
        window.confirm = () => {
          window.__nativeConfirmCalls += 1;
          throw new Error("window.confirm forbidden");
        };
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (e) => {
          window.__cspViolations.push(e.violatedDirective + ":" + e.blockedURI);
        });
        window.__lspSockets = [];
        const origSend = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          if (typeof this.url === "string" && this.url.includes("/_editor/lsp") && !window.__lspSockets.includes(this)) {
            window.__lspSockets.push(this);
          }
          return origSend.call(this, data);
        };
        const OrigWS = window.WebSocket;
        window.WebSocket = class extends OrigWS {
          constructor(wsUrl, protocols) {
            super(wsUrl, protocols);
            if (String(wsUrl).includes("/_editor/lsp") && !window.__lspSockets.includes(this)) {
              window.__lspSockets.push(this);
            }
          }
        };
        return true;
      })()`);

      // Switch to Code mode and open the left "Files" sidebar panel -> Monaco loads with zero CSP violations.
      await evalWait(
        `(() => {
          const codeTab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(t.app.viewCode)});
          if (!codeTab) return false;
          if (codeTab.getAttribute("aria-selected") !== "true") {
            codeTab.click();
            return false;
          }
          const filesTab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === "Files");
          if (!filesTab) return false;
          if (filesTab.getAttribute("aria-selected") !== "true") {
            filesTab.click();
            return false;
          }
          return true;
        })()`,
        "click Code mode and Files panel",
      );
      await evalWait(
        `Boolean(document.querySelector('[role="treeitem"][title="src/main.ts"]'))`,
        "src/main.ts tree item",
      );

      // Open `src/main.ts` in CodeWorkspace and wait for its Monaco model & captured LSP socket.
      await view.evaluate(`(() => {
        document.querySelector('[role="treeitem"][title="src/main.ts"]').click();
        return true;
      })()`);
      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          return window.__lspSockets.length >= 1 && m.editor.getModels().some((mod) => mod.uri.path === "/src/main.ts");
        })()`,
        "Monaco model and LSP socket for src/main.ts",
      );

      // Disconnect the live `/_editor/lsp` WS, edit `src/main.ts` offline inside the 10s grace window,
      // and verify `CodeLspBridge` reconnects (`resumeSession`) and replays the offline draft to `ProjectLsp`!
      await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/main.ts");
        window.__lspSockets.at(-1).close();
        const next = model.getValue() + "\\nexport const reconnectedDraftSymbol: number = 4242;\\n";
        model.pushEditOperations([], [{ range: model.getFullModelRange(), text: next }], () => null);
        return true;
      })()`);
      await evalWait(
        `window.__lspSockets.length >= 2 && window.__lspSockets.at(-1).readyState === 1`,
        "LSP WS reconnect within 10s grace window",
      );

      // Verify server LSP received the replayed draft via `verifierWs` hover!
      await waitUntil(() => verifierWs.lspGeneration >= 1);
      let hoverSawDraft = false;
      for (let attempt = 0; attempt < 40 && !hoverSawDraft; attempt++) {
        const docInfo = await verifierWs.send<{ serverVersion: number; text: string }>({
          type: "openDocument",
          file: "src/main.ts",
        });
        if (docInfo.text.includes("reconnectedDraftSymbol")) {
          const lineIdx =
            docInfo.text.split("\n").findIndex((l) => l.includes("reconnectedDraftSymbol")) + 1;
          const hover = await verifierWs.send<{ status: string; result?: { contents: string } }>({
            type: "lspRequest",
            method: "hover",
            file: "src/main.ts",
            docVersion: docInfo.serverVersion,
            lspGeneration: verifierWs.lspGeneration,
            line: lineIdx,
            column: 16,
          });
          if (hover.status === "ok" && hover.result?.contents.includes("reconnectedDraftSymbol")) {
            hoverSawDraft = true;
            break;
          }
        }
        await Bun.sleep(50);
      }
      expect(hoverSawDraft).toBe(true);

      // Closing dirty `src/main.ts` tab opens built-in `<Dialog>` (never `window.confirm`), guards rapid re-click,
      // and preserves the tab + draft on cancel!
      await view.evaluate(`(() => {
        const btn = document.querySelector('[aria-label="Close src/main.ts"]');
        btn.click();
        btn.click();
        return true;
      })()`);
      await evalWait(
        `(() => {
          const dialogs = document.querySelectorAll('[role="dialog"]');
          return dialogs.length === 1 && dialogs[0].textContent?.includes("src/main.ts");
        })()`,
        "built-in discard confirmation dialog for dirty src/main.ts",
      );
      expect(await view.evaluate(`document.querySelectorAll('[role="dialog"]').length`)).toBe(1);
      await view.evaluate(`(() => {
        const cancelBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Cancel");
        cancelBtn?.click();
        return Boolean(cancelBtn);
      })()`);
      await evalWait(
        `!document.querySelector('[role="dialog"]')`,
        "cancel closeTab confirm dialog",
      );
      const draftPreservedAfterCancel = await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/main.ts");
        const tabOpen = Boolean(document.querySelector('[role="tab"][title="src/main.ts"]'));
        return tabOpen && Boolean(model && model.getValue().includes("reconnectedDraftSymbol"));
      })()`);
      expect(draftPreservedAfterCancel).toBe(true);
      // A failing rename on dirty `src/main.ts` (`to: "src/authoring.ts"` -> 409) MUST also preserve the open tab and draft!
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="main.ts actions"]').click();
        return true;
      })()`);
      await evalWait(
        `(() => {
          const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("Rename"));
          if (!item) return false;
          item.click();
          return true;
        })()`,
        "click Rename menuitem",
      );
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "rename dialog open",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "src/authoring.ts");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `(() => {
          const btn = document.querySelector('[role="dialog"] button[type="submit"]');
          if (!btn || btn.disabled) return false;
          btn.click();
          return true;
        })()`,
        "submit rename to src/authoring.ts",
      );
      await evalWait(
        `(() => {
          const alert = document.querySelector('[role="dialog"] [role="alert"]');
          return Boolean(alert && alert.textContent && alert.textContent.trim() !== "");
        })()`,
        "409 rename error alert rendered inside dialog",
      );
      expect(await view.evaluate(`document.querySelector('[role="dialog"] input')?.value`)).toBe(
        "src/authoring.ts",
      );
      const draftStillPresent = await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/main.ts");
        const tabOpen = Boolean(document.querySelector('[role="tab"][title="src/main.ts"]'));
        return tabOpen && Boolean(model && model.getValue().includes("reconnectedDraftSymbol"));
      })()`);
      expect(draftStillPresent).toBe(true);
      await view.evaluate(`(() => {
        const cancelBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Cancel");
        cancelBtn?.click();
        return Boolean(cancelBtn);
      })()`);
      await evalWait(`!document.querySelector('[role="dialog"]')`, "close 409 rename dialog");

      // R2 #4: Edits typed in Monaco WHILE an async `/_editor/code/rename` is in flight MUST be preserved on `nextFile`!
      writeFileSync(join(project, "src/inFlightRename.ts"), "export const beforeRename = 1;\n");
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="Refresh file tree"]')?.click();
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="treeitem"][title="src/inFlightRename.ts"]'))`,
        "src/inFlightRename.ts tree item",
      );
      await view.evaluate(`(() => {
        document.querySelector('[role="treeitem"][title="src/inFlightRename.ts"]').click();
        return true;
      })()`);
      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          return m.editor.getModels().some((mod) => mod.uri.path === "/src/inFlightRename.ts");
        })()`,
        "Monaco model for src/inFlightRename.ts",
      );

      // Gate `/_editor/code/rename` in browser fetch so we can type into Monaco mid-flight!
      await view.evaluate(`(() => {
        const origFetch = window.fetch.bind(window);
        window.__origFetch = origFetch;
        window.__renameInFlight = false;
        window.__releaseRename = null;
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input.url;
          const resp = await origFetch(input, init);
          if (u.includes("/_editor/code/rename")) {
            window.__renameInFlight = true;
            await new Promise((resolve) => {
              window.__releaseRename = resolve;
            });
            window.fetch = origFetch;
          }
          return resp;
        };
        document.querySelector('[aria-label="inFlightRename.ts actions"]').click();
        return true;
      })()`);
      await evalWait(
        `(() => {
          const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("Rename"));
          if (!item) return false;
          item.click();
          return true;
        })()`,
        "click Rename on inFlightRename.ts",
      );
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "inFlightRename dialog open",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "src/inFlightRenamed.ts");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `(() => {
          const btn = document.querySelector('[role="dialog"] button[type="submit"]');
          if (!btn || btn.disabled) return false;
          btn.click();
          return true;
        })()`,
        "submit inFlightRename to src/inFlightRenamed.ts",
      );
      await evalWait(`window.__renameInFlight === true`, "rename HTTP request in flight");

      // Type new code into `src/inFlightRename.ts` WHILE rename is in flight, then release rename!
      await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/inFlightRename.ts");
        const edited = model.getValue() + "export const typedDuringAsyncRename = 9876;\\n";
        model.pushEditOperations([], [{ range: model.getFullModelRange(), text: edited }], () => null);
        window.__releaseRename();
        return true;
      })()`);

      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/inFlightRenamed.ts");
          const dirtyDot = document.querySelector('[role="tab"][title="src/inFlightRenamed.ts"] [aria-label="Unsaved"]');
          return Boolean(model && dirtyDot && model.getValue().includes("typedDuringAsyncRename = 9876"));
        })()`,
        "migrated src/inFlightRenamed.ts model & dirty tab preserving in-flight edit",
      );
      // The page shows the draft first and sends it after; what counts is that the service gets it.
      const readRenamed = () =>
        verifierWs.send<{ text: string; dirty: boolean }>({
          type: "openDocument",
          file: "src/inFlightRenamed.ts",
        });
      let serverRenamedDoc = await readRenamed();
      for (
        const deadline = Date.now() + 15_000;
        !serverRenamedDoc.dirty && Date.now() < deadline;
      ) {
        await Bun.sleep(30);
        serverRenamedDoc = await readRenamed();
      }
      expect(serverRenamedDoc.dirty).toBe(true);
      expect(serverRenamedDoc.text).toContain("typedDuringAsyncRename = 9876");

      // Expand `scenes` in the file tree and open `scenes/main.scene` in CodeWorkspace.
      await view.evaluate(`(() => {
        const scenesDir = document.querySelector('[role="treeitem"][title="scenes"]');
        if (scenesDir && scenesDir.getAttribute("aria-expanded") !== "true") scenesDir.click();
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="treeitem"][title="scenes/main.scene"]'))`,
        "scenes/main.scene tree item",
      );
      await view.evaluate(`(() => {
        document.querySelector('[role="treeitem"][title="scenes/main.scene"]').click();
        return true;
      })()`);
      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          return m.editor.getModels().some((mod) => mod.uri.path === "/scenes/main.scene");
        })()`,
        "Monaco model for scenes/main.scene",
      );

      // Invalid JSON `managedSave` keeps `scenes/main.scene` dirty; valid `managedSave` clears dirty via server receipt.
      await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/scenes/main.scene");
        model.pushEditOperations([], [{ range: model.getFullModelRange(), text: "{ invalid json" }], () => null);
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="tab"][title="scenes/main.scene"] [aria-label="Unsaved"]'))`,
        "dirty dot on invalid scene edit",
      );
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="Save current file"]')?.click();
        return true;
      })()`);
      await Bun.sleep(150);
      expect(
        await view.evaluate(
          `Boolean(document.querySelector('[role="tab"][title="scenes/main.scene"] [aria-label="Unsaved"]'))`,
        ),
      ).toBe(true);

      // Fix JSON and save -> dirty dot clears, then hand off back to visual.
      await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/scenes/main.scene");
        model.pushEditOperations([], [{ range: model.getFullModelRange(), text: '{"entities":{"fromCode":{}}}\\n' }], () => null);
        return true;
      })()`);
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="Save current file"]')?.click();
        return true;
      })()`);
      await evalWait(
        `!document.querySelector('[role="tab"][title="scenes/main.scene"] [aria-label="Unsaved"]')`,
        "scene dirty dot cleared after valid managedSave",
      );

      // Switch Code -> Scene: clean `scenes/main.scene` model is disposed on unmount while dirty `src/main.ts` model is preserved!
      await view.evaluate(`(() => {
        const btn = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(t.app.viewScene)});
        btn.click();
        return true;
      })()`);
      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          const paths = m.editor.getModels().filter((mod) => mod.uri.scheme === "takten-code").map((mod) => mod.uri.path);
          return !paths.includes("/scenes/main.scene") && paths.includes("/src/main.ts");
        })()`,
        "clean scene model disposed and dirty TS model preserved in visual mode",
      );

      // Mutate and save `scenes/main.scene` in visual mode, then switch back to Code -> must show fresh `"freshFromVisual"` (no stale text)!
      await visualClient.run("entity.create", {
        file: "scenes/main.scene",
        entity: "freshFromVisual",
      });
      const review = await visualClient.request({ type: "list" });
      await visualClient.request({
        type: "save",
        files: ["scenes/main.scene"],
        expectedRevision: review.revision,
      });

      await view.evaluate(`(() => {
        const btn = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(t.app.viewCode)});
        btn.click();
        return true;
      })()`);
      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          const model = m.editor.getModels().find((mod) => mod.uri.path === "/scenes/main.scene");
          return Boolean(model && model.getValue().includes("freshFromVisual"));
        })()`,
        "fresh authoritative scene text after returning to Code mode",
      );

      // Clean tab close: closes immediately with zero `<Dialog>`.
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="Close scenes/main.scene"]').click();
        return true;
      })()`);
      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          const hasTab = Boolean(document.querySelector('[role="tab"][title="scenes/main.scene"]'));
          const hasModel = m.editor.getModels().some((mod) => mod.uri.path === "/scenes/main.scene");
          return !hasTab && !hasModel && !document.querySelector('[role="dialog"]');
        })()`,
        "clean scenes/main.scene tab closed synchronously without dialog",
      );

      // Dirty tab close cancelled via Escape key: preserves tab and unsaved Monaco draft.
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="Close src/main.ts"]').click();
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"]'))`,
        "discard dialog re-opened for Escape test",
      );
      await view.evaluate(`(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `!document.querySelector('[role="dialog"]')`,
        "discard dialog dismissed by Escape",
      );
      const draftPreservedAfterEsc = await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/main.ts");
        return (
          Boolean(document.querySelector('[role="tab"][title="src/main.ts"]')) &&
          Boolean(model && model.getValue().includes("reconnectedDraftSymbol"))
        );
      })()`);
      expect(draftPreservedAfterEsc).toBe(true);

      // Dirty tab confirm discard & close: removes tab, disposes Monaco model, and resets server dirty state.
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="Close src/main.ts"]').click();
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"]'))`,
        "discard dialog opened for confirm test",
      );
      await view.evaluate(`(() => {
        const confirmBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) =>
          b.textContent?.includes("Discard and close"),
        );
        confirmBtn?.click();
        return Boolean(confirmBtn);
      })()`);
      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          const hasDialog = Boolean(document.querySelector('[role="dialog"]'));
          const hasTab = Boolean(document.querySelector('[role="tab"][title="src/main.ts"]'));
          const hasModel = m.editor.getModels().some((mod) => mod.uri.path === "/src/main.ts");
          return !hasDialog && !hasTab && !hasModel;
        })()`,
        "dirty src/main.ts tab and model discarded after confirming dialog",
      );
      let serverCleanedAfterDiscard = false;
      for (let attempt = 0; attempt < 40 && !serverCleanedAfterDiscard; attempt++) {
        const docAfterDiscard = await verifierWs.send<{ dirty: boolean; text: string }>({
          type: "openDocument",
          file: "src/main.ts",
        });
        if (!docAfterDiscard.dirty && !docAfterDiscard.text.includes("reconnectedDraftSymbol")) {
          serverCleanedAfterDiscard = true;
          break;
        }
        await Bun.sleep(40);
      }
      expect(serverCleanedAfterDiscard).toBe(true);
      await verifierWs.send({ type: "closeDocument", file: "src/main.ts" });
      expect(await view.evaluate(`window.__nativeConfirmCalls`)).toBe(0);

      expect(
        await view.evaluate(`document.body.innerText.includes("Failed to load code editor")`),
      ).toBe(false);
      expect(await view.evaluate(`window.__cspViolations`)).toEqual([]);
    } finally {
      verifierWs.close();
      closeVisual();
      await stop?.();
      await env.dispose();
    }
  });

  test("R2 #1/#3/#5/#6: refuses native rename errors, serializes grace-window resume vs timeout with monotonic epoch, revalidates active drafts at commit swap, and deduplicates inode aliases", async () => {
    const project = join(tempRoot, "r2-coordinator-commit-and-inode");
    makeProject(project);
    mkdirSync(join(project, "prefabs"), { recursive: true });
    mkdirSync(join(project, "locales"), { recursive: true });
    writeFileSync(
      join(project, "takten.json"),
      JSON.stringify({
        name: "r2-coordinator-commit-and-inode",
        i18n: { source: "zh-CN", locales: [] },
      }),
    );
    writeFileSync(join(project, ".takten/tables.ts"), 'export type UnitsId = "hero" | "slime";\n');
    writeFileSync(join(project, ".takten/services.env"), "SECRET=1\n");
    writeFileSync(
      join(project, "src/authoring.ts"),
      [
        `import { ComponentRegistry } from "@takten/scene";`,
        `import { authoring as text } from "@takten/text/authoring";`,
        `import { authoring as transform } from "@takten/transform/authoring";`,
        `export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, text);`,
        ``,
      ].join("\n"),
    );
    writeFileSync(
      join(project, "locales/zh-CN.messages"),
      JSON.stringify({ "msg.keep": "保留", "msg.concurrent": "并发引用" }, null, 2) + "\n",
    );
    writeFileSync(
      join(project, "prefabs/hero.prefab"),
      JSON.stringify(
        {
          entities: {
            root: { Transform2D: { x: 0, y: 0 } },
            sword: { parent: "root", Transform2D: { x: 1, y: 2 } },
          },
          root: "root",
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(
      join(project, "scenes/main.scene"),
      JSON.stringify({ entities: { p1: { prefab: "prefabs/hero" } } }, null, 2) + "\n",
    );
    writeFileSync(join(project, "src/plainRename.ts"), "export const r = 1;\n");
    symlinkSync(join(project, "src/main.ts"), join(project, "src/sym-main.ts"));
    linkSync(join(project, "src/main.ts"), join(project, "src/hard-main.ts"));

    const env = await createEditorTestHost(project);
    const projectObj = await env.currentProject();
    const authoring = await loadAuthoring(projectObj);
    let lspCtrl: LspController | null = null;
    const live = await Effect.runPromise(
      serveSession(env.host, {
        port: 0,
        authoring,
        codeGuard: createLspCodeReferenceGuard({
          projectRoot: projectObj.root,
          getSnapshot: () => lspCtrl?.getCodeReferences() ?? null,
          getLiveOverlay: () => lspCtrl?.getLiveOverlayState() ?? null,
        }),
        prepareCodeGuard: async () => {
          await lspCtrl?.ensureLiveOverlayReferences();
        },
        getLiveManagedBuffers: () => lspCtrl?.activeManagedBuffers() ?? new Map(),
      }),
    );
    const { origin } = new URL(live.url);
    const routeScope = Effect.runSync(Scope.make());
    let forcedRenameResult:
      | { readonly status: "refused"; readonly errno: number; readonly path: string }
      | { readonly status: "unsupported"; readonly reason: string }
      | null = null;

    await Effect.runPromise(
      Effect.gen(function* () {
        lspCtrl = yield* mountLspRoutes({
          token: live.token,
          origin,
          session: live,
          disconnectGraceMs: 450,
        });
        yield* mountCodeRoutes({
          session: live,
          getLsp: () => lspCtrl,
          saveReceipts: lspCtrl.saveReceipts,
          renameAtomicImpl: (fromAbs, toAbs, mode) => {
            if (forcedRenameResult !== null) return forcedRenameResult;
            return renameAtomic(fromAbs, toAbs, mode);
          },
        });
      }).pipe(
        Scope.provide(routeScope),
        Effect.provideService(ProjectServiceKey, env.host.project),
        Effect.provideService(ServerServiceKey, env.host.server),
      ),
    );

    const post = (path: string, body: unknown) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${live.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    const ws1 = new TestLspWsClient(origin, live.token);
    const ws2 = new TestLspWsClient(origin, live.token);

    try {
      await Promise.all([ws1.ready, ws2.ready]);
      await waitUntil(() => ws1.lspGeneration >= 1);

      // --- 1. R2 #1: Native `renameAtomic` returning `refused` or `unsupported` MUST NOT return 200! ---
      forcedRenameResult = {
        status: "refused",
        errno: 13,
        path: join(project, "src/plainRename.ts"),
      };
      const refusedRes = await post("/_editor/code/rename", {
        from: "src/plainRename.ts",
        to: "src/plainRefused.ts",
      });
      expect(refusedRes.status).toBe(409);

      forcedRenameResult = { status: "unsupported", reason: "simulated-filesystem-gap" };
      const unsupportedRes = await post("/_editor/code/rename", {
        from: "src/plainRename.ts",
        to: "src/plainUnsupported.ts",
      });
      expect(unsupportedRes.status).toBe(501);
      forcedRenameResult = null;

      // --- 2. R2 #6: Canonical `(dev, ino)` single write-owner across case variants, symlinks, and hardlinks! ---
      const openedCanon = await ws1.send<{
        file: string;
        docId: string;
        access: "rw" | "ro";
        ownerSessionId: string;
      }>({ type: "openDocument", file: "src/main.ts" });
      expect(openedCanon.access).toBe("rw");
      expect(openedCanon.file).toBe("src/main.ts");

      const openedHard = await ws2.send<{
        file: string;
        docId: string;
        access: "rw" | "ro";
        ownerSessionId: string;
      }>({ type: "openDocument", file: "src/hard-main.ts" });
      expect(openedHard.access).toBe("ro");
      expect(openedHard.file).toBe("src/main.ts");
      expect(openedHard.docId).toBe(openedCanon.docId);
      expect(openedHard.ownerSessionId).toBe(ws1.sessionId);

      const openedSym = await ws2.send<{
        file: string;
        docId: string;
        access: "rw" | "ro";
        ownerSessionId: string;
      }>({ type: "openDocument", file: "src/sym-main.ts" });
      expect(openedSym.access).toBe("ro");
      expect(openedSym.file).toBe("src/main.ts");
      expect(openedSym.docId).toBe(openedCanon.docId);

      if (isCaseInsensitiveRoot(project)) {
        const openedCase = await ws2.send<{
          file: string;
          docId: string;
          access: "rw" | "ro";
          ownerSessionId: string;
        }>({ type: "openDocument", file: "src/MAIN.TS" });
        expect(openedCase.access).toBe("ro");
        expect(openedCase.file).toBe("src/main.ts");
        expect(openedCase.docId).toBe(openedCanon.docId);

        const caseWriteReject = await ws2.send<{ ok: boolean; reason?: string }>({
          type: "changeDocument",
          file: "src/MAIN.TS",
          version: 99,
          changes: [{ text: "// hijack\n" }],
        });
        expect(caseWriteReject.ok).toBe(false);
        expect(caseWriteReject.reason).toBe("read-only");
      }

      // --- 3. R2 #5: Commit-critical-section (`beforeSwap`) re-validates all active source drafts! ---
      // Open `prefabs/hero.prefab` (File A) and `scenes/main.scene` (File B) on `ws1`.
      const openPrefab = await ws1.send<{ serverVersion: number; baseHash: string }>({
        type: "openDocument",
        file: "prefabs/hero.prefab",
      });
      const openSceneB = await ws1.send<{ serverVersion: number; baseHash: string }>({
        type: "openDocument",
        file: "scenes/main.scene",
      });

      // Acquire `source` lock on `scenes/main.scene` (currently NOT overriding child `sword`).
      const sceneBv2 = openSceneB.serverVersion + 1;
      await ws1.send({
        type: "changeDocument",
        file: "scenes/main.scene",
        version: sceneBv2,
        changes: [
          {
            text: JSON.stringify({ entities: { p1: { prefab: "prefabs/hero" } } }, null, 2) + "\n",
          },
        ],
      });

      // Edit `prefabs/hero.prefab` to delete child `"sword"` AND mark `src/main.ts` dirty so `prepareCodeGuard` yields!
      const prefabV2 = openPrefab.serverVersion + 1;
      await ws1.send({
        type: "changeDocument",
        file: "prefabs/hero.prefab",
        version: prefabV2,
        changes: [
          {
            text:
              JSON.stringify(
                { entities: { root: { Transform2D: { x: 0, y: 0 } } }, root: "root" },
                null,
                2,
              ) + "\n",
          },
        ],
      });
      await ws1.send({
        type: "changeDocument",
        file: "src/main.ts",
        version: 2,
        changes: [{ text: readFileSync(join(project, "src/main.ts"), "utf8") + "// overlay\n" }],
      });

      // Pipeline `managedSave(prefabs/hero.prefab)` AND an immediate concurrent edit to `scenes/main.scene`
      // adding override `"p1/sword"` while `managedSave` is in its async `prepareCodeGuard` window!
      const savePrefabPromise = ws1.send({
        type: "managedSave",
        file: "prefabs/hero.prefab",
        docVersion: prefabV2,
        expectedDiskHash: openPrefab.baseHash,
      });
      const concurrentSceneEditPromise = ws1.send<{ ok: boolean }>({
        type: "changeDocument",
        file: "scenes/main.scene",
        version: sceneBv2 + 1,
        changes: [
          {
            text:
              JSON.stringify(
                {
                  entities: {
                    p1: { prefab: "prefabs/hero" },
                    "p1/sword": { Transform2D: { x: 9, y: 9 } },
                  },
                },
                null,
                2,
              ) + "\n",
          },
        ],
      });
      const [, savePrefabSettled] = await Promise.allSettled([
        concurrentSceneEditPromise,
        savePrefabPromise,
      ]);
      expect(savePrefabSettled.status).toBe("rejected");
      expect(readFileSync(join(project, "prefabs/hero.prefab"), "utf8")).toContain('"sword"');

      // Revert `prefabs/hero.prefab` & `scenes/main.scene` back to clean disk state before testing R2 #3.
      await ws1.send({ type: "revertDocument", file: "prefabs/hero.prefab" });
      await ws1.send({ type: "handoff", file: "prefabs/hero.prefab" });
      await ws1.send({ type: "revertDocument", file: "scenes/main.scene" });
      await ws1.send({ type: "handoff", file: "scenes/main.scene" });

      // --- 4. R2 #3: Unified serial coordinator + monotonic `epoch` across grace-window `resumeSession` & `releaseSession`! ---
      const wsGraceOld = new TestLspWsClient(origin, live.token);
      await wsGraceOld.ready;
      const openedOther = await wsGraceOld.send<{ serverVersion: number }>({
        type: "openDocument",
        file: "scenes/other.scene",
      });
      await wsGraceOld.send({
        type: "changeDocument",
        file: "scenes/other.scene",
        version: openedOther.serverVersion + 1,
        changes: [{ text: JSON.stringify({ entities: { migratedHero: {} } }, null, 2) + "\n" }],
      });
      expect(live.documents.getManagedOwner("scenes/other.scene")).toMatchObject({
        mode: "source",
        ownerSessionId: wsGraceOld.sessionId,
      });

      const oldSid = wsGraceOld.sessionId;
      const oldSecret = wsGraceOld.resumeSecret;
      wsGraceOld.close();

      // Resume within the 60ms grace window and then sleep PAST 60ms (`130ms`):
      // the grace timeout firing MUST be a strict no-op (epoch superseded) and MUST NOT release `wsResumed`'s migrated lock!
      const wsResumed = new TestLspWsClient(origin, live.token);
      await wsResumed.ready;
      const resumed = await wsResumed.send<{
        resumed: boolean;
        migratedFiles: readonly string[];
      }>({
        type: "resumeSession",
        previousSessionId: oldSid,
        resumeSecret: oldSecret,
      });
      expect(resumed.resumed).toBe(true);
      expect(resumed.migratedFiles).toContain("scenes/other.scene");
      await Bun.sleep(520);
      expect(live.documents.getManagedOwner("scenes/other.scene")).toMatchObject({
        mode: "source",
        ownerSessionId: wsResumed.sessionId,
      });

      // Now disconnect `wsResumed` WITHOUT resuming and wait past the 60ms grace window (`130ms`):
      // `releaseSession` MUST deterministically release `scenes/other.scene` back to `clean`,
      // and a late `resumeSession` attempt MUST return `resumed: false` without half-migrating!
      const expiredSid = wsResumed.sessionId;
      const expiredSecret = wsResumed.resumeSecret;
      wsResumed.close();
      await waitUntil(
        () => live.documents.getManagedOwner("scenes/other.scene").mode === "clean",
        3_000,
      );
      const wsLate = new TestLspWsClient(origin, live.token);
      await wsLate.ready;
      const lateResume = await wsLate.send<{
        resumed: boolean;
        migratedFiles: readonly string[];
      }>({
        type: "resumeSession",
        previousSessionId: expiredSid,
        resumeSecret: expiredSecret,
      });
      expect(lateResume).toMatchObject({ resumed: false, migratedFiles: [] });
      wsLate.close();
    } finally {
      ws1.close();
      ws2.close();
      await Effect.runPromise(Scope.close(routeScope, Exit.void));
      await Effect.runPromise(live.stop());
      await env.dispose();
    }
  });

  test("R3 regressions: failed rename parent-dir rollback, pre-write WS version + BOM SHA-256, consecutive-disconnect & broken-anchor release, read-only rename draft retention, and live beforeSwap disk/self-draft/fd-pinning", async () => {
    const project = join(tempRoot, "r3-hardening");
    makeProject(project);
    mkdirSync(join(project, "prefabs"), { recursive: true });
    mkdirSync(join(project, "src/existingSub"), { recursive: true });
    writeFileSync(join(project, ".takten/tables.ts"), 'export type UnitsId = "hero" | "slime";\n');
    writeFileSync(join(project, ".takten/services.env"), "SECRET=1\n");
    writeFileSync(
      join(project, "src/authoring.ts"),
      [
        `import { ComponentRegistry } from "@takten/scene";`,
        `import { authoring as transform } from "@takten/transform/authoring";`,
        `export const registry = new ComponentRegistry().use(transform);`,
        ``,
      ].join("\n"),
    );
    writeFileSync(join(project, "src/existingSub/keep.ts"), "export const keep = 1;\n");
    writeFileSync(join(project, "src/plainRename.ts"), "export const plain = 1;\n");
    writeFileSync(join(project, "src/roRenameSrc.ts"), "export const roSrc = 1;\n");
    writeFileSync(
      join(project, "src/withBom.ts"),
      Buffer.from("\uFEFFexport const bomVal = 1;\n", "utf8"),
    );
    writeFileSync(
      join(project, "prefabs/hero.prefab"),
      JSON.stringify(
        {
          entities: {
            root: { Transform2D: { x: 0, y: 0 } },
            sword: { parent: "root", Transform2D: { x: 1, y: 2 } },
          },
          root: "root",
        },
        null,
        2,
      ) + "\n",
    );

    const env = await createEditorTestHost(project);
    const projectObj = await env.currentProject();
    const authoring = await loadAuthoring(projectObj);
    let lspCtrl: LspController | null = null;
    const syntheticLiveBuffers = new Map<string, string>();

    const live = await Effect.runPromise(
      serveSession(env.host, {
        port: 0,
        authoring,
        codeGuard: createLspCodeReferenceGuard({
          projectRoot: projectObj.root,
          getSnapshot: () => lspCtrl?.getCodeReferences() ?? null,
          getLiveOverlay: () => lspCtrl?.getLiveOverlayState() ?? null,
        }),
        prepareCodeGuard: async () => {
          await lspCtrl?.ensureLiveOverlayReferences();
        },
        getLiveManagedBuffers: () => {
          const merged = new Map(lspCtrl?.activeManagedBuffers());
          for (const [file, text] of syntheticLiveBuffers) {
            merged.set(file, {
              text,
              dirty: true,
              docId: "draft",
              ownerSessionId: "editor",
              version: 1,
            });
          }
          return merged;
        },
      }),
    );
    const { origin } = new URL(live.url);
    const routeScope = Effect.runSync(Scope.make());
    let forcedRenameResult: {
      readonly status: "refused";
      readonly errno: number;
      readonly path: string;
    } | null = null;

    await Effect.runPromise(
      Effect.gen(function* () {
        lspCtrl = yield* mountLspRoutes({
          token: live.token,
          origin,
          session: live,
          disconnectGraceMs: 450,
        });
        yield* mountCodeRoutes({
          session: live,
          getLsp: () => lspCtrl,
          saveReceipts: lspCtrl.saveReceipts,
          renameAtomicImpl: (fromAbs, toAbs, mode) => {
            if (forcedRenameResult !== null) return forcedRenameResult;
            return renameAtomic(fromAbs, toAbs, mode);
          },
        });
      }).pipe(
        Scope.provide(routeScope),
        Effect.provideService(ProjectServiceKey, env.host.project),
        Effect.provideService(ServerServiceKey, env.host.server),
      ),
    );

    const post = (path: string, body: unknown, extraHeaders?: Record<string, string>) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${live.token}`,
          "Content-Type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      });

    const ws1 = new TestLspWsClient(origin, live.token);
    const ws2 = new TestLspWsClient(origin, live.token);

    try {
      await Promise.all([ws1.ready, ws2.ready]);
      await waitUntil(() => ws1.lspGeneration >= 1);

      // --- 1. R3 #1: Failed `/_editor/code/rename` leaves ZERO newly created target parent directories, while keeping pre-existing ones! ---
      const illegalPolicyRename = await post("/_editor/code/rename", {
        from: "takten.json",
        to: "src/existingSub/neverCreatedDir/takten.json",
      });
      expect(illegalPolicyRename.status).toBe(409);
      expect(existsSync(join(project, "src/existingSub/neverCreatedDir"))).toBe(false);

      forcedRenameResult = {
        status: "refused",
        errno: 13,
        path: join(project, "src/plainRename.ts"),
      };
      const refusedNestedRename = await post("/_editor/code/rename", {
        from: "src/plainRename.ts",
        to: "src/existingSub/newLevel1/newLevel2/refused.ts",
      });
      forcedRenameResult = null;
      expect(refusedNestedRename.status).toBe(409);
      // Newly created `newLevel1` and `newLevel2` MUST be rolled back completely!
      expect(existsSync(join(project, "src/existingSub/newLevel1"))).toBe(false);
      // Pre-existing `src/existingSub` and `keep.ts` MUST remain untouched!
      expect(existsSync(join(project, "src/existingSub"))).toBe(true);
      expect(existsSync(join(project, "src/existingSub/keep.ts"))).toBe(true);
      expect(existsSync(join(project, "src/plainRename.ts"))).toBe(true);

      // --- 2. R3 #2: Confirm WS version BEFORE touching disk + raw-byte UTF-8 BOM SHA-256 preservation! ---
      const mainBeforeSave = readFileSync(join(project, "src/main.ts"), "utf8");
      const openedMain = await ws1.send<{
        docId: string;
        baseHash: string;
        serverVersion: number;
        access: "rw" | "ro";
      }>({ type: "openDocument", file: "src/main.ts" });
      expect(openedMain.access).toBe("rw");

      // Attempt `POST /_editor/code/save` with valid owner `sessionProof` & valid `baseHash`,
      // but text NEVER confirmed via WS `changeDocument` -> MUST return 409 with ZERO disk write!
      const unconfirmedSaveRes = await post(
        "/_editor/code/save",
        {
          file: "src/main.ts",
          text: "// unconfirmed over WS — must NOT touch disk!\n",
          baseHash: openedMain.baseHash,
        },
        { [LSP_SESSION_HEADER]: ws1.sessionProof },
      );
      expect(unconfirmedSaveRes.status).toBe(409);
      const unconfirmedBody = (await unconfirmedSaveRes.json()) as { code?: string };
      expect(unconfirmedBody.code).toBe("UNCONFIRMED_WS_VERSION");
      expect(readFileSync(join(project, "src/main.ts"), "utf8")).toBe(mainBeforeSave);

      // UTF-8 BOM file: `/_editor/code/read`, `openDocument`, `changeDocument`, `/_editor/code/save`, and `markSaved`!
      const readBomRes = await post("/_editor/code/read", { file: "src/withBom.ts" });
      expect(readBomRes.status).toBe(200);
      const readBom = (await readBomRes.json()) as CodeReadResponse;
      expect(readBom.hasBom).toBe(true);
      expect(readBom.text).toBe("export const bomVal = 1;\n");

      const openedBom = await ws1.send<{
        baseHash: string;
        hasBom: boolean;
        text: string;
        serverVersion: number;
        access: "rw" | "ro";
      }>({ type: "openDocument", file: "src/withBom.ts" });
      expect(openedBom.access).toBe("rw");
      expect(openedBom.hasBom).toBe(true);
      expect(openedBom.text).toBe("export const bomVal = 1;\n");
      expect(openedBom.baseHash).toBe(readBom.baseHash);

      const nextBomText = "export const bomVal = 2;\n";
      await ws1.send({
        type: "changeDocument",
        file: "src/withBom.ts",
        version: openedBom.serverVersion + 1,
        changes: [{ text: nextBomText }],
      });
      const saveBomRes = await post(
        "/_editor/code/save",
        {
          file: "src/withBom.ts",
          text: nextBomText,
          baseHash: openedBom.baseHash,
          hasBom: true,
        },
        { [LSP_SESSION_HEADER]: ws1.sessionProof },
      );
      expect(saveBomRes.status).toBe(200);
      const savedBomJson = (await saveBomRes.json()) as {
        baseHash: string;
        hasBom?: boolean;
        saveReceipt?: { receipt: string; version: number };
      };
      expect(savedBomJson.hasBom).toBe(true);
      expect(savedBomJson.saveReceipt?.version).toBe(openedBom.serverVersion + 1);

      const markedBom = await ws1.send<{ dirty: boolean; superseded: boolean; baseHash: string }>({
        type: "markSaved",
        file: "src/withBom.ts",
        receipt: savedBomJson.saveReceipt!.receipt,
      });
      expect(markedBom.dirty).toBe(false);
      expect(markedBom.superseded).toBe(false);
      const rawDiskBomBytes = readFileSync(join(project, "src/withBom.ts"));
      expect([...rawDiskBomBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(rawDiskBomBytes.subarray(3).toString("utf8")).toBe("export const bomVal = 2;\n");
      await ws1.send({ type: "closeDocument", file: "src/main.ts" });
      await ws1.send({ type: "closeDocument", file: "src/withBom.ts" });

      // --- 3A. R3 #3A: `CodeLspBridge` recovers ownership across TWO consecutive disconnects (where 1st reconnect drops after `welcome` BEFORE `resumeSession` completes)! ---
      const bridgeNotices: Array<{ title: string; description?: string }> = [];
      let renameAfterHook: (() => Promise<void>) | null = null;
      const stubEditor = {
        connection: {},
        service: {
          get: async <T>(p: string): Promise<T> => {
            const r = await fetch(`${origin}${p}`, {
              headers: { Origin: origin, Authorization: `Bearer ${live.token}` },
            });
            if (!r.ok) throw new Error(await r.text());
            return (await r.json()) as T;
          },
          post: async <T>(p: string, b: unknown): Promise<T> => {
            const r = await post(p, b);
            if (!r.ok) throw new Error(await r.text());
            const json = (await r.json()) as T;
            if (p === "/_editor/code/rename" && renameAfterHook !== null) {
              const hook = renameAfterHook;
              renameAfterHook = null;
              await hook();
            }
            return json;
          },
        },
        notices: {
          add: (n: { title: string; description?: string }) => {
            bridgeNotices.push(n);
          },
        },
      } as unknown as EditorService;

      const bridgeStore = new CodeWorkspaceStore();
      const createdSockets: WebSocket[] = [];
      let dropNextWelcomeBeforeResume = false;
      const wsEndpoint = `${origin.replace(/^http/, "ws")}/_editor/lsp`;
      const bridge = new CodeLspBridge(live.token, stubEditor, bridgeStore, {
        wsUrl: wsEndpoint,
        baseOrigin: origin,
        reconnectInitialDelayMs: 30,
        createWebSocket: (url, protocols) => {
          const rawWs = new WebSocket(url, {
            headers: { Origin: origin },
            protocols: [...protocols],
          } as never);
          const origSend = rawWs.send.bind(rawWs);
          rawWs.send = ((data: Parameters<WebSocket["send"]>[0]) => {
            if (
              dropNextWelcomeBeforeResume &&
              typeof data === "string" &&
              data.includes('"resumeSession"')
            ) {
              dropNextWelcomeBeforeResume = false;
              // Simulate connection #2 dropping AFTER `welcome` BEFORE `resumeSession` reaches server!
              rawWs.close();
              return;
            }
            origSend(data);
          }) as WebSocket["send"];
          createdSockets.push(rawWs);
          return rawWs;
        },
      });
      bridge.start();
      try {
        await waitUntil(
          () => bridgeStore.state.wsStatus === "open" && bridgeStore.state.sessionId !== "",
        );
        const s1Id = bridgeStore.state.sessionId;
        await bridge.openFile("src/main.ts");
        expect(bridgeStore.tabOf("src/main.ts")?.access).toBe("rw");

        // Trigger disconnect #1, arm `dropNextWelcomeBeforeResume` so reconnect #1 (`S2`) drops right after `welcome`,
        // and verify reconnect #2 (`S3`) STILL recovers `S1`'s `rw` ownership!
        dropNextWelcomeBeforeResume = true;
        createdSockets[0]!.close();
        await waitUntil(
          () =>
            createdSockets.length >= 3 &&
            bridgeStore.state.wsStatus === "open" &&
            bridgeStore.state.sessionId !== "" &&
            bridgeStore.state.sessionId !== s1Id,
          5_000,
        );
        await waitUntil(async () => {
          const st = await lspCtrl!.documentState("src/main.ts");
          return st.kind === "editor-open" && st.ownerSessionId === bridgeStore.state.sessionId;
        }, 5_000);
        expect(bridgeStore.tabOf("src/main.ts")?.access).toBe("rw");
        expect(bridgeStore.tabOf("src/main.ts")?.readOnly).toBe(false);

        // --- 4. R3 #4: `CodeLspBridge.renameEntry` NEVER closes the old tab or drops draft when target opens read-only! ---
        await bridge.openFile("src/roRenameSrc.ts");
        expect(bridgeStore.tabOf("src/roRenameSrc.ts")?.access).toBe("rw");

        renameAfterHook = async () => {
          // User types an in-flight draft into `src/roRenameSrc.ts` during the rename roundtrip:
          bridge.applyLocalEdits(
            "src/roRenameSrc.ts",
            [{ text: "export const preciousDraft = 42;\n" }],
            "export const preciousDraft = 42;\n",
          );
          // Meanwhile `ws2` claims `rw` ownership of `src/roRenameDst.ts` before `bridge.openFile("src/roRenameDst.ts")` runs!
          const hijacked = await ws2.send<{ access: "rw" | "ro" }>({
            type: "openDocument",
            file: "src/roRenameDst.ts",
          });
          expect(hijacked.access).toBe("rw");
        };

        bridgeNotices.length = 0;
        await bridge.renameEntry("src/roRenameSrc.ts", "src/roRenameDst.ts");

        // Old tab `src/roRenameSrc.ts` MUST remain open, active, and dirty with the exact draft text!
        const preservedTab = bridgeStore.tabOf("src/roRenameSrc.ts");
        expect(preservedTab).toBeDefined();
        expect(preservedTab?.dirty).toBe(true);
        expect(preservedTab?.text).toBe("export const preciousDraft = 42;\n");
        expect(bridgeStore.state.activeFile).toBe("src/roRenameSrc.ts");
        expect(bridgeStore.tabOf("src/roRenameDst.ts")?.readOnly).toBe(true);
        expect(bridgeNotices.some((n) => n.title.includes("Draft not migrated"))).toBe(true);

        await ws2.send({ type: "closeDocument", file: "src/roRenameDst.ts" });
      } finally {
        bridge.dispose();
      }

      // --- 3B. R3 #3B: Unreadable TS anchor during `closeSession` NEVER aborts cleanup of remaining session files! ---
      const wsAnchor = new TestLspWsClient(origin, live.token);
      await wsAnchor.ready;
      const openAnchorTs = await wsAnchor.send<{ access: "rw" | "ro" }>({
        type: "openDocument",
        file: "src/authoring.ts",
      });
      expect(openAnchorTs.access).toBe("rw");
      const openManagedOther = await wsAnchor.send<{ serverVersion: number; access: "rw" | "ro" }>({
        type: "openDocument",
        file: "scenes/other.scene",
      });
      expect(openManagedOther.access).toBe("rw");
      await wsAnchor.send({
        type: "changeDocument",
        file: "scenes/other.scene",
        version: openManagedOther.serverVersion + 1,
        changes: [{ text: JSON.stringify({ entities: { lockedByAnchorWs: {} } }, null, 2) + "\n" }],
      });
      expect(live.documents.getManagedOwner("scenes/other.scene")).toMatchObject({
        mode: "source",
        ownerSessionId: wsAnchor.sessionId,
      });

      const authoringAbs = join(project, "src/authoring.ts");
      chmodSync(authoringAbs, 0o000);
      try {
        wsAnchor.close();
        // Wait past `disconnectGraceMs` (450ms): despite `src/authoring.ts` failing `readSource` (0o000),
        // BOTH `src/authoring.ts` ownership AND `scenes/other.scene` source lock MUST be released!
        await waitUntil(
          () => live.documents.getManagedOwner("scenes/other.scene").mode === "clean",
          3_000,
        );
        const anchorStateAfterClose = await lspCtrl!.documentState("src/authoring.ts");
        expect(anchorStateAfterClose.kind).toBe("closed");
      } finally {
        chmodSync(authoringAbs, 0o644);
      }

      // --- 5A. R3 #5A: `beforeSwap` re-reads LIVE disk `(dev, ino)` & content (catching external disk tampering right before swap)! ---
      const openHero = await ws1.send<{ serverVersion: number; baseHash: string }>({
        type: "openDocument",
        file: "prefabs/hero.prefab",
      });
      const heroNoSword =
        JSON.stringify(
          { entities: { root: { Transform2D: { x: 0, y: 0 } } }, root: "root" },
          null,
          2,
        ) + "\n";
      await ws1.send({
        type: "changeDocument",
        file: "prefabs/hero.prefab",
        version: openHero.serverVersion + 1,
        changes: [{ text: heroNoSword }],
      });

      const externalSceneAbs = join(project, "scenes/externalTamper.scene");
      const origPfWrite = ProjectFiles.prototype.write;
      const writeSpy = spyOn(ProjectFiles.prototype, "write").mockImplementation(async function (
        this: ProjectFiles,
        file,
        text,
        expected,
        opts,
      ) {
        return origPfWrite.call(this, file, text, expected, {
          ...opts,
          beforeSwap: async () => {
            // External process writes `scenes/externalTamper.scene` AFTER preflight passed, at the exact entry of `beforeSwap`!
            writeFileSync(
              externalSceneAbs,
              JSON.stringify(
                {
                  entities: {
                    inst: {
                      prefab: "prefabs/hero",
                      overrides: { sword: { Transform2D: { x: 99, y: 99 } } },
                    },
                  },
                },
                null,
                2,
              ) + "\n",
            );
            if (opts?.beforeSwap) await opts.beforeSwap();
          },
        });
      });
      try {
        let externalTamperErr: unknown;
        try {
          await ws1.send({
            type: "managedSave",
            file: "prefabs/hero.prefab",
            docVersion: openHero.serverVersion + 1,
            expectedDiskHash: openHero.baseHash,
          });
        } catch (err) {
          externalTamperErr = err;
        }
        expect(externalTamperErr).toBeDefined();
        expect(readFileSync(join(project, "prefabs/hero.prefab"), "utf8")).toContain('"sword"');
      } finally {
        writeSpy.mockRestore();
        rmSync(externalSceneAbs, { force: true });
        await ws1.send({ type: "revertDocument", file: "prefabs/hero.prefab" });
        await ws1.send({ type: "handoff", file: "prefabs/hero.prefab" });
      }

      // --- 5B. R3 #5B: `beforeSwap` validates ALL active source drafts, INCLUDING a divergent draft on the committing file itself! ---
      const otherBeforeSelfCheck = readFileSync(join(project, "scenes/other.scene"), "utf8");
      syntheticLiveBuffers.set(
        "scenes/other.scene",
        JSON.stringify({ entities: { divergentSelfDraft: {} } }, null, 2) + "\n",
      );
      try {
        let selfDraftErr: unknown;
        try {
          await live.documents.saveManagedSource(
            "scenes/other.scene",
            JSON.stringify({ entities: { committedPayload: {} } }, null, 2) + "\n",
            new Bun.CryptoHasher("sha256").update(otherBeforeSelfCheck).digest("hex"),
          );
        } catch (err) {
          selfDraftErr = err;
        }
        expect(selfDraftErr).toBeDefined();
        expect(String(selfDraftErr)).toContain("active source draft has diverged");
        expect(readFileSync(join(project, "scenes/other.scene"), "utf8")).toBe(
          otherBeforeSelfCheck,
        );
      } finally {
        syntheticLiveBuffers.clear();
      }

      // --- 6D. R3 #6D: `ProjectFiles.write` routes managed commits through root-pinned `dirfd` + `(dev, ino)` verification! ---
      const outsideMoved = mkdtempSync(join(tempRoot, "r3-outside-moved-"));
      const subSceneDir = join(project, "scenes/pinnedSub");
      mkdirSync(subSceneDir, { recursive: true });
      const origPinnedScene = '{"entities":{}}\n';
      writeFileSync(join(subSceneDir, "level.scene"), origPinnedScene);
      try {
        const pf = await ProjectFiles.open(project);
        let pinnedErr: unknown;
        try {
          await pf.write(
            "scenes/pinnedSub/level.scene",
            '{"entities":{"escaped":{}}}\n',
            origPinnedScene,
            {
              beforeSwap: () => {
                renameSync(subSceneDir, join(outsideMoved, "detachedSub"));
              },
            },
          );
        } catch (err) {
          pinnedErr = err;
        }
        expect(pinnedErr).toBeInstanceOf(Error);
        expect(readFileSync(join(outsideMoved, "detachedSub/level.scene"), "utf8")).toBe(
          origPinnedScene,
        );
      } finally {
        rmSync(subSceneDir, { recursive: true, force: true });
        rmSync(outsideMoved, { recursive: true, force: true });
      }
    } finally {
      ws1.close();
      ws2.close();
      await Effect.runPromise(Scope.close(routeScope, Exit.void));
      await Effect.runPromise(live.stop());
      await env.dispose();
    }
  });

  test("R4 regressions: real Monaco BOM UTF-16 coordinate alignment + roundtrip, rapid typing + saveFile serialization, offline closeTab non-migration + retryable release, and renameEntry live keystroke forwarding during hanging close RPC", async () => {
    // --- Part A (R4 #1): Real Monaco (`openWebView`) + `CodeWorkspace` + `lsp/documents.ts` + `ProjectLsp` on a UTF-8 BOM file ---
    const bomProject = join(tempRoot, "r4-bom-monaco");
    makeProject(bomProject);
    const bomInitialLogical = [
      "export const bomAlpha = { count: 10, label: 'ok' };",
      "export const bomBeta: number = bomAlpha.count + 1;",
      "",
    ].join("\n");
    writeFileSync(
      join(bomProject, "src/bomCoords.ts"),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(bomInitialLogical, "utf8")]),
    );

    const bomEnv = await createEditorTestHost(bomProject);
    const bomEditor = await openEditor(bomEnv.host, 0);
    const bomOrigin = new URL(bomEditor.url).origin;
    const { close: closeBomVisual } = await bomEnv.openSession();
    const verifierWs = new TestLspWsClient(bomOrigin, bomEditor.token);

    try {
      await using view = await openWebView({ width: 1280, height: 800 });
      await verifierWs.ready;
      await waitUntil(() => verifierWs.lspGeneration >= 1);

      await view.navigate(`${bomEditor.url}#${bomEditor.token}`);
      const evalWait = async (expr: string, label: string, timeoutMs = 15_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await view.evaluate(expr)) return;
          await Bun.sleep(25);
        }
        throw new Error(`Timed out waiting in browser for: ${label}`);
      };

      await evalWait(
        `(() => {
          const codeTab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(t.app.viewCode)});
          if (!codeTab) return false;
          if (codeTab.getAttribute("aria-selected") !== "true") {
            codeTab.click();
            return false;
          }
          const filesTab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === "Files");
          if (!filesTab) return false;
          if (filesTab.getAttribute("aria-selected") !== "true") {
            filesTab.click();
            return false;
          }
          return true;
        })()`,
        "switch to Code mode and Files tree",
      );
      await evalWait(
        `Boolean(document.querySelector('[role="treeitem"][title="src/bomCoords.ts"]'))`,
        "src/bomCoords.ts tree item",
      );
      await view.evaluate(`(() => {
        document.querySelector('[role="treeitem"][title="src/bomCoords.ts"]').click();
        return true;
      })()`);
      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          return m.editor.getModels().some((mod) => mod.uri.path === "/src/bomCoords.ts");
        })()`,
        "Monaco model for src/bomCoords.ts",
      );

      const initialModelVal = (await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/bomCoords.ts");
        return model.getValue();
      })()`)) as string;
      expect(initialModelVal).toBe(bomInitialLogical);
      expect(initialModelVal.charCodeAt(0)).toBe("e".charCodeAt(0));

      // Apply 3 real Monaco incremental edits:
      //  1) Line 1 Column 1 (`(1, 1)..(1, 7)` replacing `"export"` with `"/*B*/ export"`)
      //  2) Mid-line edit on Line 1 (replacing `"10"` with `"42"`)
      //  3) Multi-line append adding a deliberate type error on Line 3 (`bomTypeErr: string = bomAlpha.count`)
      const editedModelVal = (await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/bomCoords.ts");
        model.applyEdits([{ range: new m.Range(1, 1, 1, 7), text: "/*B*/ export" }]);
        const tenMatch = model.findMatches("10", false, false, true, null, false)[0];
        model.applyEdits([{ range: tenMatch.range, text: "42" }]);
        const line2End = model.getLineMaxColumn(2);
        model.applyEdits([{
          range: new m.Range(2, line2End, 2, line2End),
          text: "\\nexport const bomTypeErr: string = bomAlpha.count;",
        }]);
        return model.getValue();
      })()`)) as string;

      expect(editedModelVal).toBe(
        [
          "/*B*/ export const bomAlpha = { count: 42, label: 'ok' };",
          "export const bomBeta: number = bomAlpha.count + 1;",
          "export const bomTypeErr: string = bomAlpha.count;",
          "",
        ].join("\n"),
      );

      // Wait for server `LspDocState` to receive all 3 incremental edits and verify exact 1-for-1 text alignment!
      let syncedDoc: {
        text: string;
        serverVersion: number;
        hasBom?: boolean;
        dirty: boolean;
      } | null = null;
      await waitUntil(async () => {
        const openedRo = await verifierWs.send<{
          text: string;
          serverVersion: number;
          hasBom?: boolean;
          dirty: boolean;
        }>({
          type: "openDocument",
          file: "src/bomCoords.ts",
          forceReadOnly: true,
        });
        if (openedRo.text === editedModelVal) {
          syncedDoc = openedRo;
          return true;
        }
        return false;
      }, 5_000);
      expect(syncedDoc!.hasBom).toBe(true);
      expect(syncedDoc!.dirty).toBe(true);
      expect(syncedDoc!.text).toBe(editedModelVal);

      // Verify TypeScript LSP hover, completion, and diagnostics align with exact Monaco 1-based UTF-16 columns!
      // Line 1: "/*B*/ export const bomAlpha = ..." -> "/*B*/ export const " is 19 chars -> `bomAlpha` is columns 20..28!
      const hoverRes = await verifierWs.send<{
        status: string;
        result?: {
          contents: string;
          range?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
        } | null;
      }>({
        type: "lspRequest",
        method: "hover",
        file: "src/bomCoords.ts",
        line: 1,
        column: 21,
        docVersion: syncedDoc!.serverVersion,
        lspGeneration: verifierWs.lspGeneration,
      });
      expect(hoverRes.status).toBe("ok");
      expect(hoverRes.result?.contents ?? "").toContain("bomAlpha");
      expect(hoverRes.result?.range).toEqual({
        startLine: 1,
        startColumn: 20,
        endLine: 1,
        endColumn: 28,
      });

      // Line 2: "export const bomBeta: number = bomAlpha.count + 1;" -> right after "bomAlpha." is column 41!
      const compRes = await verifierWs.send<{
        status: string;
        result?: { items: ReadonlyArray<{ label: string }> };
      }>({
        type: "lspRequest",
        method: "completion",
        file: "src/bomCoords.ts",
        line: 2,
        column: 41,
        docVersion: syncedDoc!.serverVersion,
        lspGeneration: verifierWs.lspGeneration,
        context: { triggerKind: 2, triggerCharacter: "." },
      });
      expect(compRes.status).toBe("ok");
      const compLabels = (compRes.result?.items ?? []).map((i) => i.label);
      expect(compLabels).toContain("count");
      expect(compLabels).toContain("label");

      // Diagnostics on Line 3: "export const bomTypeErr: string = bomAlpha.count;" -> `bomTypeErr` is columns 14..24!
      await waitUntil(() => {
        for (let i = verifierWs.events.length - 1; i >= 0; i--) {
          const ev = verifierWs.events[i] as {
            diagnostics?: ReadonlyArray<{
              file: string;
              line: number;
              column: number;
              endLine: number;
              endColumn: number;
              message: string;
            }>;
          };
          const hit = ev.diagnostics?.find((d) => d.file === "src/bomCoords.ts" && d.line === 3);
          if (hit) {
            expect(hit.column).toBe(14);
            expect(hit.endColumn).toBe(24);
            return true;
          }
        }
        return false;
      }, 8_000);

      // Also verify real Monaco markers in browser align on `(3, 14)..(3, 24)`!
      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/bomCoords.ts");
          const markers = m.editor.getModelMarkers({ resource: model.uri });
          return markers.some((mk) => mk.startLineNumber === 3 && mk.startColumn === 14 && mk.endColumn === 24);
        })()`,
        "Monaco marker at (3, 14..24) on src/bomCoords.ts",
      );

      // Fix Line 3 type error in Monaco and save via CodeWorkspace UI -> verify raw UTF-8 BOM (`EF BB BF`) + logical text on disk!
      const fixedModelVal = (await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/bomCoords.ts");
        const matches = model.findMatches("bomAlpha.count", false, false, true, null, false);
        model.applyEdits([{ range: matches.at(-1).range, text: "bomAlpha.label" }]);
        return model.getValue();
      })()`)) as string;
      await evalWait(
        `(() => {
          const saveBtn = document.querySelector('button[aria-label="Save current file"]');
          if (!saveBtn || saveBtn.disabled) return false;
          saveBtn.click();
          return true;
        })()`,
        "click Save current file button",
      );

      await waitUntil(() => {
        const rawBytes = readFileSync(join(bomProject, "src/bomCoords.ts"));
        return (
          rawBytes[0] === 0xef &&
          rawBytes[1] === 0xbb &&
          rawBytes[2] === 0xbf &&
          rawBytes.subarray(3).toString("utf8") === fixedModelVal
        );
      }, 5_000);
      await waitUntil(async () => {
        const afterSaveRo = await verifierWs.send<{ dirty: boolean; hasBom?: boolean }>({
          type: "openDocument",
          file: "src/bomCoords.ts",
          forceReadOnly: true,
        });
        return afterSaveRo.dirty === false && afterSaveRo.hasBom === true;
      }, 5_000);
    } finally {
      verifierWs.close();
      closeBomVisual();
      await bomEditor.stop?.();
      await bomEnv.dispose();
    }

    // --- Part B (R4 #2, #3, #4): `CodeLspBridge` + `mountLspRoutes` + `mountCodeRoutes` ---
    const project = join(tempRoot, "r4-bridge-hardening");
    makeProject(project);
    writeFileSync(join(project, "scenes/other.scene"), '{"entities":{}}\n');
    writeFileSync(join(project, "src/renameLiveSrc.ts"), "export const liveRename = 1;\n");

    const env = await createEditorTestHost(project);
    const projectObj = await env.currentProject();
    const authoring = await loadAuthoring(projectObj);
    let lspCtrl: LspController | null = null;

    const live = await Effect.runPromise(
      serveSession(env.host, {
        port: 0,
        authoring,
        codeGuard: createLspCodeReferenceGuard({
          projectRoot: projectObj.root,
          getSnapshot: () => lspCtrl?.getCodeReferences() ?? null,
          getLiveOverlay: () => lspCtrl?.getLiveOverlayState() ?? null,
        }),
        prepareCodeGuard: async () => {
          await lspCtrl?.ensureLiveOverlayReferences();
        },
        getLiveManagedBuffers: () => lspCtrl?.activeManagedBuffers() ?? new Map(),
      }),
    );

    const { origin } = new URL(live.url);
    const routeScope = Effect.runSync(Scope.make());

    await Effect.runPromise(
      Effect.gen(function* () {
        lspCtrl = yield* mountLspRoutes({
          token: live.token,
          origin,
          session: live,
          disconnectGraceMs: 800,
        });
        yield* mountCodeRoutes({
          session: live,
          getLsp: () => lspCtrl,
          saveReceipts: lspCtrl.saveReceipts,
        });
      }).pipe(
        Scope.provide(routeScope),
        Effect.provideService(ProjectServiceKey, env.host.project),
        Effect.provideService(ServerServiceKey, env.host.server),
      ),
    );
    const post = (p: string, b: unknown, extraHeaders?: Record<string, string>) =>
      fetch(`${origin}${p}`, {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${live.token}`,
          "Content-Type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify(b),
      });

    const recordedWireFrames: Array<Record<string, unknown>> = [];
    let delayChangeDocumentMs = 0;
    const capturedResumeClosedFiles: string[] = [];
    let failFirstDstChange = false;
    let interceptSrcClose: {
      onReached: () => void;
      releasePromise: Promise<"fail-transient" | "pass">;
    } | null = null;
    let onAfterRenameHttp: (() => void) | null = null;

    const stubEditor = {
      connection: {},
      service: {
        get: async <T>(p: string): Promise<T> => {
          const r = await fetch(`${origin}${p}`, {
            headers: { Origin: origin, Authorization: `Bearer ${live.token}` },
          });
          if (!r.ok) throw new Error(await r.text());
          return (await r.json()) as T;
        },
        post: async <T>(p: string, b: unknown): Promise<T> => {
          const r = await post(p, b);
          if (!r.ok) throw new Error(await r.text());
          const json = (await r.json()) as T;
          if (p === "/_editor/code/rename" && onAfterRenameHttp !== null) {
            const cb = onAfterRenameHttp;
            onAfterRenameHttp = null;
            cb();
          }
          return json;
        },
      },
      notices: { add: () => {} },
    } as unknown as EditorService;

    const bridgeStore = new CodeWorkspaceStore();
    const createdSockets: WebSocket[] = [];
    const wsEndpoint = `${origin.replace(/^http/, "ws")}/_editor/lsp`;

    const bridge = new CodeLspBridge(live.token, stubEditor, bridgeStore, {
      wsUrl: wsEndpoint,
      baseOrigin: origin,
      reconnectInitialDelayMs: 25,
      retrySyncDelayMs: 25,
      createWebSocket: (wsUrl, protocols) => {
        const rawWs = new WebSocket(wsUrl, {
          headers: { Origin: origin },
          protocols: [...protocols],
        } as never);
        const origSend = rawWs.send.bind(rawWs);
        rawWs.send = ((data: Parameters<WebSocket["send"]>[0]) => {
          if (typeof data === "string") {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            recordedWireFrames.push(parsed);
            if (parsed["type"] === "resumeSession" && Array.isArray(parsed["closedFiles"])) {
              capturedResumeClosedFiles.push(...(parsed["closedFiles"] as string[]));
            }
            if (
              failFirstDstChange &&
              parsed["type"] === "changeDocument" &&
              parsed["file"] === "src/renameLiveDst.ts"
            ) {
              failFirstDstChange = false;
              setTimeout(() => {
                rawWs.onmessage?.(
                  new MessageEvent("message", {
                    data: JSON.stringify({
                      type: "response",
                      reqId: parsed["reqId"],
                      ok: false,
                      error: {
                        code: "TRANSIENT_DRAFT_SYNC",
                        message: "simulated transient draft sync error",
                      },
                    }),
                  }),
                );
              }, 5);
              return;
            }
            if (
              interceptSrcClose !== null &&
              parsed["type"] === "closeDocument" &&
              parsed["file"] === "src/renameLiveSrc.ts"
            ) {
              const activeHook = interceptSrcClose;
              interceptSrcClose = null;
              activeHook.onReached();
              void activeHook.releasePromise.then((mode) => {
                if (mode === "fail-transient") {
                  rawWs.onmessage?.(
                    new MessageEvent("message", {
                      data: JSON.stringify({
                        type: "response",
                        reqId: parsed["reqId"],
                        ok: false,
                        error: {
                          code: "TRANSIENT_CLOSE_ERR",
                          message: "simulated transient close error",
                        },
                      }),
                    }),
                  );
                } else {
                  origSend(data);
                }
              });
              return;
            }
            if (delayChangeDocumentMs > 0 && parsed["type"] === "changeDocument") {
              const waitMs = delayChangeDocumentMs;
              setTimeout(() => origSend(data), waitMs);
              return;
            }
          }
          origSend(data);
        }) as WebSocket["send"];
        createdSockets.push(rawWs);
        return rawWs;
      },
    });

    bridge.start();
    try {
      await waitUntil(
        () => bridgeStore.state.wsStatus === "open" && bridgeStore.state.sessionId !== "",
      );

      // --- R4 #2A: Rapid consecutive typing on managed `scenes/main.scene` immediately followed by `bridge.saveFile` ---
      await bridge.openFile("scenes/main.scene");
      recordedWireFrames.length = 0;
      delayChangeDocumentMs = 25;
      for (let step = 1; step <= 4; step++) {
        const nextSceneText =
          JSON.stringify({ entities: { [`rapid_${step}`]: {} } }, null, 2) + "\n";
        bridge.applyLocalEdits("scenes/main.scene", [{ text: nextSceneText }], nextSceneText);
      }
      const savedManaged = await bridge.saveFile("scenes/main.scene");
      delayChangeDocumentMs = 0;
      expect(savedManaged).toBe(true);

      const mainSceneFrames = recordedWireFrames.filter((f) => f["file"] === "scenes/main.scene");
      const managedSaveIdx = mainSceneFrames.findIndex((f) => f["type"] === "managedSave");
      expect(managedSaveIdx).toBe(4);
      expect(mainSceneFrames.slice(0, 4).every((f) => f["type"] === "changeDocument")).toBe(true);
      expect(mainSceneFrames[managedSaveIdx]!["docVersion"]).toBe(mainSceneFrames[3]!["version"]);
      expect(readFileSync(join(project, "scenes/main.scene"), "utf8")).toContain('"rapid_4"');
      expect(bridgeStore.tabOf("scenes/main.scene")?.dirty).toBe(false);

      // --- R4 #2B: Rapid consecutive typing on unmanaged `src/main.ts` immediately followed by `bridge.saveFile` ---
      await bridge.openFile("src/main.ts");
      const origMainTs = bridgeStore.tabOf("src/main.ts")!.text;
      recordedWireFrames.length = 0;
      delayChangeDocumentMs = 25;
      for (let step = 1; step <= 4; step++) {
        const nextTs = `${origMainTs}// rapidCode_${step}\n`;
        bridge.applyLocalEdits("src/main.ts", [{ text: nextTs }], nextTs);
      }
      const savedUnmanaged = await bridge.saveFile("src/main.ts");
      delayChangeDocumentMs = 0;
      expect(savedUnmanaged).toBe(true);
      expect(readFileSync(join(project, "src/main.ts"), "utf8")).toContain("// rapidCode_4");
      expect(bridgeStore.tabOf("src/main.ts")?.dirty).toBe(false);

      // --- R4 #3: Offline `closeTab` NEVER re-opens or migrates locks on reconnect, and retries transient release failure ---
      await bridge.openFile("scenes/other.scene");
      const dirtyOtherText = JSON.stringify({ entities: { lockedOffline: {} } }, null, 2) + "\n";
      bridge.applyLocalEdits("scenes/other.scene", [{ text: dirtyOtherText }], dirtyOtherText);
      await waitUntil(() => live.documents.getManagedOwner("scenes/other.scene").mode === "source");
      const sessionBeforeOffline = bridgeStore.state.sessionId;
      expect(live.documents.getManagedOwner("scenes/other.scene")).toMatchObject({
        mode: "source",
        ownerSessionId: sessionBeforeOffline,
      });

      // Inject one transient server release failure on the first `handoffSourceEdit` during `resumeSession`!
      const origHandoff = live.documents.handoffSourceEdit.bind(live.documents);
      let failedOnce = false;
      const handoffSpy = spyOn(live.documents, "handoffSourceEdit").mockImplementation(
        async (file, sid) => {
          if (!failedOnce && file === "scenes/other.scene") {
            failedOnce = true;
            throw new Error("simulated transient handoffSourceEdit failure");
          }
          return origHandoff(file, sid);
        },
      );

      let reopenedClosedTab = false;
      let unsubStore: (() => void) | null = null;

      try {
        // Go offline and close `scenes/other.scene` while offline!
        createdSockets.at(-1)!.close();
        await waitUntil(() => bridgeStore.state.wsStatus === "offline");
        await bridge.closeTab("scenes/other.scene", { force: true });
        expect(bridgeStore.tabOf("scenes/other.scene")).toBeUndefined();

        unsubStore = bridgeStore.subscribe(() => {
          if (bridgeStore.tabOf("scenes/other.scene") !== undefined) {
            reopenedClosedTab = true;
          }
        });

        // Wait for reconnect + retry release to settle:
        await waitUntil(
          () =>
            bridgeStore.state.wsStatus === "open" &&
            bridgeStore.state.sessionId !== "" &&
            bridgeStore.state.sessionId !== sessionBeforeOffline,
          5_000,
        );
        const reconnectedSession = bridgeStore.state.sessionId;

        // `scenes/other.scene` MUST NEVER have its lock migrated to `reconnectedSession`!
        const ownerMidOrAfter = live.documents.getManagedOwner("scenes/other.scene");
        if (ownerMidOrAfter.mode === "source") {
          expect(ownerMidOrAfter.ownerSessionId).not.toBe(reconnectedSession);
        }

        await waitUntil(
          () => live.documents.getManagedOwner("scenes/other.scene").mode === "clean",
          5_000,
        );
        const docStateAfterRelease = await lspCtrl!.documentState("scenes/other.scene");
        expect(docStateAfterRelease.kind).toBe("closed");
        expect(capturedResumeClosedFiles).toContain("scenes/other.scene");
        expect(reopenedClosedTab).toBe(false);
        expect(bridgeStore.tabOf("scenes/other.scene")).toBeUndefined();
      } finally {
        unsubStore?.();
        handoffSpy.mockRestore();
      }

      // --- R4 #4: `renameEntry` forwards live keystrokes typed during hanging `closeDocument` RPC + retries transient failures ---
      // Attach a lightweight spec-accurate Monaco harness to `bridge` so `liveOldModel.onDidChangeContent` is exercised directly!
      class MiniTextModel {
        private text: string;
        private disposed = false;
        private readonly listeners = new Set<
          (ev: {
            changes: ReadonlyArray<{
              range: {
                startLineNumber: number;
                startColumn: number;
                endLineNumber: number;
                endColumn: number;
              };
              text: string;
            }>;
          }) => void
        >();
        constructor(
          readonly uri: { readonly scheme: string; readonly path: string; toString(): string },
          initial: string,
        ) {
          this.text = initial;
        }
        getValue(): string {
          return this.text;
        }
        setValue(next: string): void {
          this.text = next;
        }
        pushAppendLine(lineText: string): void {
          const lines = this.text.split("\n");
          const endLine = lines.length;
          const endCol = (lines.at(-1)?.length ?? 0) + 1;
          this.text += lineText;
          const ev = {
            changes: [
              {
                range: {
                  startLineNumber: endLine,
                  startColumn: endCol,
                  endLineNumber: endLine,
                  endColumn: endCol,
                },
                text: lineText,
              },
            ],
          };
          for (const l of this.listeners) l(ev);
        }
        onDidChangeContent(
          cb: (ev: {
            changes: ReadonlyArray<{
              range: {
                startLineNumber: number;
                startColumn: number;
                endLineNumber: number;
                endColumn: number;
              };
              text: string;
            }>;
          }) => void,
        ) {
          this.listeners.add(cb);
          return { dispose: () => this.listeners.delete(cb) };
        }
        isDisposed(): boolean {
          return this.disposed;
        }
        dispose(): void {
          this.disposed = true;
          this.listeners.clear();
        }
      }
      const miniModels = new Map<string, MiniTextModel>();
      const makeUri = (scheme: string, path: string) => ({
        scheme,
        path,
        toString: () => `${scheme}:${path}`,
      });
      bridge.attachMonaco({
        Uri: {
          from: ({ scheme, path }: { scheme: string; path: string }) => makeUri(scheme, path),
        },
        MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
        languages: {
          CompletionItemKind: {},
          CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
          SymbolKind: {},
          registerCompletionItemProvider: () => ({ dispose: () => {} }),
          registerHoverProvider: () => ({ dispose: () => {} }),
          registerSignatureHelpProvider: () => ({ dispose: () => {} }),
          registerDefinitionProvider: () => ({ dispose: () => {} }),
          registerTypeDefinitionProvider: () => ({ dispose: () => {} }),
          registerImplementationProvider: () => ({ dispose: () => {} }),
          registerReferenceProvider: () => ({ dispose: () => {} }),
          registerDocumentHighlightProvider: () => ({ dispose: () => {} }),
          registerDocumentSymbolProvider: () => ({ dispose: () => {} }),
          registerRenameProvider: () => ({ dispose: () => {} }),
          registerCodeActionProvider: () => ({ dispose: () => {} }),
        },
        editor: {
          getModel: (uri: { toString(): string }) => miniModels.get(uri.toString()) ?? null,
          getModels: () => [...miniModels.values()],
          setModelMarkers: () => {},
          registerEditorOpener: () => ({ dispose: () => {} }),
        },
      } as never);

      await bridge.openFile("src/renameLiveSrc.ts");
      const srcUri = makeUri("takten-code", "/src/renameLiveSrc.ts");
      const srcModel = new MiniTextModel(srcUri, "export const liveRename = 1;\n");
      miniModels.set(srcUri.toString(), srcModel);

      // Type an initial in-flight edit right after `/_editor/code/rename` commits on disk (before `openFile(nextFile)`),
      // AND type two more incremental edits while `closeDocument("src/renameLiveSrc.ts")` RPC is hanging!
      onAfterRenameHttp = () => {
        srcModel.setValue("export const liveRename = 2;\n");
        bridge.applyLocalEdits(
          "src/renameLiveSrc.ts",
          [{ text: "export const liveRename = 2;\n" }],
          "export const liveRename = 2;\n",
        );
      };

      let resolveCloseReached!: () => void;
      const closeReachedPromise = new Promise<void>((res) => {
        resolveCloseReached = res;
      });
      let releaseCloseRpc!: (mode: "fail-transient" | "pass") => void;
      const releaseClosePromise = new Promise<"fail-transient" | "pass">((res) => {
        releaseCloseRpc = res;
      });

      failFirstDstChange = true;
      interceptSrcClose = {
        onReached: () => resolveCloseReached(),
        releasePromise: releaseClosePromise,
      };

      const renamePromise = bridge.renameEntry("src/renameLiveSrc.ts", "src/renameLiveDst.ts");

      // Wait until `renameEntry` is blocked awaiting `closeDocument("src/renameLiveSrc.ts")`!
      await closeReachedPromise;

      // Type incremental keystrokes into `srcModel` DURING the hanging `closeDocument` wait window!
      srcModel.pushAppendLine("// typed-during-close-1\n");
      srcModel.pushAppendLine("// typed-during-close-2\n");

      // Reject `closeDocument("src/renameLiveSrc.ts")` attempt #1 transiently (and `changeDocument("src/renameLiveDst.ts")` attempt #1 also failed transiently)!
      releaseCloseRpc("fail-transient");
      await renamePromise;

      const expectedFinalRenamedText =
        "export const liveRename = 2;\n// typed-during-close-1\n// typed-during-close-2\n";
      expect(bridgeStore.tabOf("src/renameLiveSrc.ts")).toBeUndefined();
      expect(bridgeStore.tabOf("src/renameLiveDst.ts")?.dirty).toBe(true);
      expect(bridgeStore.tabOf("src/renameLiveDst.ts")?.text).toBe(expectedFinalRenamedText);

      // Verify automatic background retry converges BOTH `src/renameLiveDst.ts` server draft AND `src/renameLiveSrc.ts` lock release!
      await waitUntil(async () => {
        const dstDoc = await lspCtrl!.documentState("src/renameLiveDst.ts");
        const srcDoc = await lspCtrl!.documentState("src/renameLiveSrc.ts");
        return (
          dstDoc.kind === "editor-open" &&
          dstDoc.dirty === true &&
          dstDoc.text === expectedFinalRenamedText &&
          srcDoc.kind === "closed"
        );
      }, 5_000);
    } finally {
      bridge.dispose();
      await Effect.runPromise(Scope.close(routeScope, Exit.void));
      await Effect.runPromise(live.stop());
      await env.dispose();
    }
  });

  test("R5 regressions: double U+FEFF preserves logical U+FEFF in Monaco & disk, renameEntry preserves source tab & all keystrokes if target turns ro/closed, and formatting preemption never loops on stale version", async () => {
    // --- Part A (R5 #5): Double UTF-8 BOM (`EF BB BF EF BB BF`) end-to-end in real Monaco WebView + ProjectLsp + save ---
    const dblProject = join(tempRoot, "r5-double-bom-webview");
    makeProject(dblProject);
    const dblLogicalInitial = [
      "\uFEFFexport const dbl = { val: 7 };",
      "export const useDbl: number = dbl.val + 1;",
      "",
    ].join("\n");
    // Raw disk bytes: 3-byte file BOM (`EF BB BF`) + UTF-8 encoding of `dblLogicalInitial` (which starts with `EF BB BF`) = 6 leading BOM bytes!
    const rawInitialBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(dblLogicalInitial, "utf8"),
    ]);
    writeFileSync(join(dblProject, "src/doubleBom.ts"), rawInitialBytes);

    const dblEnv = await createEditorTestHost(dblProject);
    const dblEditor = await openEditor(dblEnv.host, 0);
    const dblOrigin = new URL(dblEditor.url).origin;
    const { close: closeDblVisual } = await dblEnv.openSession();
    const verifierWs = new TestLspWsClient(dblOrigin, dblEditor.token);

    try {
      await using view = await openWebView({ width: 1280, height: 800 });
      await verifierWs.ready;
      await waitUntil(() => verifierWs.lspGeneration >= 1);

      await view.navigate(`${dblEditor.url}#${dblEditor.token}`);
      const evalWait = async (expr: string, label: string, timeoutMs = 15_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await view.evaluate(expr)) return;
          await Bun.sleep(25);
        }
        throw new Error(`Timed out waiting in browser for: ${label}`);
      };

      await evalWait(
        `(() => {
          const codeTab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(t.app.viewCode)});
          if (!codeTab) return false;
          if (codeTab.getAttribute("aria-selected") !== "true") {
            codeTab.click();
            return false;
          }
          const filesTab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === "Files");
          if (!filesTab) return false;
          if (filesTab.getAttribute("aria-selected") !== "true") {
            filesTab.click();
            return false;
          }
          return true;
        })()`,
        "switch to Code mode and Files tree",
      );
      await evalWait(
        `Boolean(document.querySelector('[role="treeitem"][title="src/doubleBom.ts"]'))`,
        "src/doubleBom.ts tree item",
      );
      await view.evaluate(`(() => {
        document.querySelector('[role="treeitem"][title="src/doubleBom.ts"]').click();
        return true;
      })()`);
      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          return m.editor.getModels().some((mod) => mod.uri.path === "/src/doubleBom.ts");
        })()`,
        "Monaco model for src/doubleBom.ts",
      );

      const openedMonacoText = (await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/doubleBom.ts");
        return model.getValue();
      })()`)) as string;
      // Exactly 1 BOM stripped at byte decode boundary -> logical leading `\uFEFF` is preserved in Monaco!
      expect(openedMonacoText).toBe(dblLogicalInitial);
      expect(openedMonacoText.charCodeAt(0)).toBe(0xfeff);
      expect(openedMonacoText.charCodeAt(1)).toBe("e".charCodeAt(0));

      const editedMonacoText = (await view.evaluate(`(async () => {
        const m = await import("/code/monaco/monaco.js");
        const model = m.editor.getModels().find((mod) => mod.uri.path === "/src/doubleBom.ts");
        const sevenMatch = model.findMatches("7", false, false, true, null, false)[0];
        model.applyEdits([{ range: sevenMatch.range, text: "99" }]);
        return model.getValue();
      })()`)) as string;
      expect(editedMonacoText).toBe(
        [
          "\uFEFFexport const dbl = { val: 99 };",
          "export const useDbl: number = dbl.val + 1;",
          "",
        ].join("\n"),
      );

      let syncedDblDoc: {
        text: string;
        serverVersion: number;
        hasBom?: boolean;
        dirty: boolean;
      } | null = null;
      await waitUntil(async () => {
        const openedRo = await verifierWs.send<{
          text: string;
          serverVersion: number;
          hasBom?: boolean;
          dirty: boolean;
        }>({
          type: "openDocument",
          file: "src/doubleBom.ts",
          forceReadOnly: true,
        });
        if (openedRo.text === editedMonacoText) {
          syncedDblDoc = openedRo;
          return true;
        }
        return false;
      }, 5_000);
      expect(syncedDblDoc!.hasBom).toBe(true);
      expect(syncedDblDoc!.dirty).toBe(true);

      // Line 1: "\uFEFFexport const dbl = { val: 99 };" -> col 1 is `\uFEFF`, "export const " is cols 2..14, `dbl` is cols 15..18!
      const dblHover = await verifierWs.send<{
        status: string;
        result?: {
          contents: string;
          range?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
        } | null;
      }>({
        type: "lspRequest",
        method: "hover",
        file: "src/doubleBom.ts",
        line: 1,
        column: 16,
        docVersion: syncedDblDoc!.serverVersion,
        lspGeneration: verifierWs.lspGeneration,
      });
      expect(dblHover.status).toBe("ok");
      expect(dblHover.result?.contents ?? "").toContain("dbl");
      expect(dblHover.result?.range).toEqual({
        startLine: 1,
        startColumn: 15,
        endLine: 1,
        endColumn: 18,
      });

      // Save from CodeWorkspace UI -> disk file MUST retain BOTH `EF BB BF` prefixes (`6` BOM bytes)!
      await evalWait(
        `(() => {
          const saveBtn = document.querySelector('button[aria-label="Save current file"]');
          if (!saveBtn || saveBtn.disabled) return false;
          saveBtn.click();
          return true;
        })()`,
        "click Save current file on doubleBom.ts",
      );
      await waitUntil(() => {
        const savedRaw = readFileSync(join(dblProject, "src/doubleBom.ts"));
        return (
          savedRaw.byteLength > 6 &&
          savedRaw[0] === 0xef &&
          savedRaw[1] === 0xbb &&
          savedRaw[2] === 0xbf &&
          savedRaw[3] === 0xef &&
          savedRaw[4] === 0xbb &&
          savedRaw[5] === 0xbf &&
          savedRaw.subarray(3).toString("utf8") === editedMonacoText
        );
      }, 5_000);
    } finally {
      verifierWs.close();
      closeDblVisual();
      await dblEditor.stop?.();
      await dblEnv.dispose();
    }

    // --- Part B (R5 #1 & #2): `renameEntry` ro/close mid-wait preservation + `managedSave` formatting preemption resync ---
    const project = join(tempRoot, "r5-bridge-regressions");
    makeProject(project);
    writeFileSync(join(project, "src/renRoSrc.ts"), "export const renRo = 1;\n");
    writeFileSync(join(project, "src/renCloseSrc.ts"), "export const renClose = 1;\n");

    const env = await createEditorTestHost(project);
    const projectObj = await env.currentProject();
    const authoring = await loadAuthoring(projectObj);
    let lspCtrl: LspController | null = null;

    const live = await Effect.runPromise(
      serveSession(env.host, {
        port: 0,
        authoring,
        codeGuard: createLspCodeReferenceGuard({
          projectRoot: projectObj.root,
          getSnapshot: () => lspCtrl?.getCodeReferences() ?? null,
          getLiveOverlay: () => lspCtrl?.getLiveOverlayState() ?? null,
        }),
        prepareCodeGuard: async () => {
          await lspCtrl?.ensureLiveOverlayReferences();
        },
        getLiveManagedBuffers: () => lspCtrl?.activeManagedBuffers() ?? new Map(),
      }),
    );

    const { origin } = new URL(live.url);
    const routeScope = Effect.runSync(Scope.make());

    await Effect.runPromise(
      Effect.gen(function* () {
        lspCtrl = yield* mountLspRoutes({
          token: live.token,
          origin,
          session: live,
          disconnectGraceMs: 800,
        });
        yield* mountCodeRoutes({
          session: live,
          getLsp: () => lspCtrl,
          saveReceipts: lspCtrl.saveReceipts,
        });
      }).pipe(
        Scope.provide(routeScope),
        Effect.provideService(ProjectServiceKey, env.host.project),
        Effect.provideService(ServerServiceKey, env.host.server),
      ),
    );

    const post = (p: string, b: unknown) =>
      fetch(`${origin}${p}`, {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${live.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(b),
      });

    let interceptReadPost: ((file: string) => Promise<void>) | null = null;
    const stubEditor = {
      connection: {},
      service: {
        get: async <T>(p: string): Promise<T> => {
          const r = await fetch(`${origin}${p}`, {
            headers: { Origin: origin, Authorization: `Bearer ${live.token}` },
          });
          if (!r.ok) throw new Error(await r.text());
          return (await r.json()) as T;
        },
        post: async <T>(p: string, b: unknown): Promise<T> => {
          if (
            p === "/_editor/code/read" &&
            interceptReadPost !== null &&
            typeof b === "object" &&
            b !== null &&
            "file" in b
          ) {
            await interceptReadPost(String((b as { file: unknown }).file));
          }
          const r = await post(p, b);
          if (!r.ok) throw new Error(await r.text());
          return (await r.json()) as T;
        },
      },
      notices: { add: () => {} },
    } as unknown as EditorService;

    const outboundFrames: Array<Record<string, unknown>> = [];
    let holdCloseForFile: {
      readonly file: string;
      readonly onReached: () => void;
      readonly release: Promise<void>;
    } | null = null;
    let onManagedSaveReqId: string | null = null;
    let onManagedSaveReplyIntercept: ((deliver: () => void) => void) | null = null;

    const bridgeStore = new CodeWorkspaceStore();
    const wsEndpoint = `${origin.replace(/^http/, "ws")}/_editor/lsp`;
    const bridge = new CodeLspBridge(live.token, stubEditor, bridgeStore, {
      wsUrl: wsEndpoint,
      baseOrigin: origin,
      reconnectInitialDelayMs: 25,
      retrySyncDelayMs: 25,
      createWebSocket: (wsUrl, protocols) => {
        const rawWs = new WebSocket(wsUrl, {
          protocols: [...protocols],
          headers: { origin },
        } as never);
        const origSend = rawWs.send.bind(rawWs);
        rawWs.send = ((data: Parameters<WebSocket["send"]>[0]) => {
          if (typeof data === "string") {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            outboundFrames.push(parsed);
            if (
              holdCloseForFile !== null &&
              parsed["type"] === "closeDocument" &&
              parsed["file"] === holdCloseForFile.file
            ) {
              const hook = holdCloseForFile;
              holdCloseForFile = null;
              hook.onReached();
              void hook.release.then(() => origSend(data));
              return;
            }
            if (
              onManagedSaveReplyIntercept !== null &&
              parsed["type"] === "managedSave" &&
              parsed["file"] === "scenes/main.scene"
            ) {
              onManagedSaveReqId = parsed["reqId"] as string;
            }
          }
          origSend(data);
        }) as WebSocket["send"];

        let assignedOnMessage: ((ev: MessageEvent) => void) | null = null;
        Object.defineProperty(rawWs, "onmessage", {
          configurable: true,
          get: () => assignedOnMessage,
          set: (fn: ((ev: MessageEvent) => void) | null) => {
            assignedOnMessage = fn;
            rawWs.addEventListener("message", (ev) => {
              if (
                onManagedSaveReqId !== null &&
                onManagedSaveReplyIntercept !== null &&
                typeof ev.data === "string"
              ) {
                const msg = JSON.parse(ev.data) as Record<string, unknown>;
                if (msg["type"] === "response" && msg["reqId"] === onManagedSaveReqId) {
                  const intercept = onManagedSaveReplyIntercept;
                  onManagedSaveReqId = null;
                  onManagedSaveReplyIntercept = null;
                  intercept(() => fn?.(ev));
                  return;
                }
              }
              fn?.(ev);
            });
          },
        });
        return rawWs;
      },
    });

    class MiniModel {
      private text: string;
      private disposed = false;
      private readonly listeners = new Set<
        (ev: {
          changes: ReadonlyArray<{
            range: {
              startLineNumber: number;
              startColumn: number;
              endLineNumber: number;
              endColumn: number;
            };
            text: string;
          }>;
        }) => void
      >();
      constructor(
        readonly uri: { readonly scheme: string; readonly path: string; toString(): string },
        initial: string,
      ) {
        this.text = initial;
      }
      getValue(): string {
        return this.text;
      }
      setValue(next: string): void {
        this.text = next;
      }
      pushAppendLine(lineText: string): void {
        const lines = this.text.split("\n");
        const endLine = lines.length;
        const endCol = (lines.at(-1)?.length ?? 0) + 1;
        this.text += lineText;
        const ev = {
          changes: [
            {
              range: {
                startLineNumber: endLine,
                startColumn: endCol,
                endLineNumber: endLine,
                endColumn: endCol,
              },
              text: lineText,
            },
          ],
        };
        for (const l of this.listeners) l(ev);
      }
      onDidChangeContent(
        cb: (ev: {
          changes: ReadonlyArray<{
            range: {
              startLineNumber: number;
              startColumn: number;
              endLineNumber: number;
              endColumn: number;
            };
            text: string;
          }>;
        }) => void,
      ) {
        this.listeners.add(cb);
        return { dispose: () => this.listeners.delete(cb) };
      }
      isDisposed(): boolean {
        return this.disposed;
      }
      dispose(): void {
        this.disposed = true;
        this.listeners.clear();
      }
    }

    const miniModels = new Map<string, MiniModel>();
    const makeUri = (scheme: string, path: string) => ({
      scheme,
      path,
      toString: () => `${scheme}:${path}`,
    });
    bridge.attachMonaco({
      Uri: {
        from: ({ scheme, path }: { scheme: string; path: string }) => makeUri(scheme, path),
      },
      MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
      languages: {
        CompletionItemKind: {},
        CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
        SymbolKind: {},
        registerCompletionItemProvider: () => ({ dispose: () => {} }),
        registerHoverProvider: () => ({ dispose: () => {} }),
        registerSignatureHelpProvider: () => ({ dispose: () => {} }),
        registerDefinitionProvider: () => ({ dispose: () => {} }),
        registerTypeDefinitionProvider: () => ({ dispose: () => {} }),
        registerImplementationProvider: () => ({ dispose: () => {} }),
        registerReferenceProvider: () => ({ dispose: () => {} }),
        registerDocumentHighlightProvider: () => ({ dispose: () => {} }),
        registerDocumentSymbolProvider: () => ({ dispose: () => {} }),
        registerRenameProvider: () => ({ dispose: () => {} }),
        registerCodeActionProvider: () => ({ dispose: () => {} }),
      },
      editor: {
        getModel: (uri: { toString(): string }) => miniModels.get(uri.toString()) ?? null,
        getModels: () => [...miniModels.values()],
        setModelMarkers: () => {},
        registerEditorOpener: () => ({ dispose: () => {} }),
      },
    } as never);

    const wsPeer = new TestLspWsClient(origin, live.token);
    bridge.start();
    try {
      await Promise.all([
        wsPeer.ready,
        waitUntil(
          () => bridgeStore.state.wsStatus === "open" && bridgeStore.state.sessionId !== "",
        ),
      ]);

      // --- R5 #1a: Target turns read-only (`takeOver` by peer) during `renameEntry` wait window + user keeps typing ---
      await bridge.openFile("src/renRoSrc.ts");
      const roSrcUri = makeUri("takten-code", "/src/renRoSrc.ts");
      const roSrcModel = new MiniModel(roSrcUri, "export const renRo = 1;\n");
      miniModels.set(roSrcUri.toString(), roSrcModel);

      let markRoCloseReached!: () => void;
      const roCloseReached = new Promise<void>((r) => {
        markRoCloseReached = r;
      });
      let releaseRoClose!: () => void;
      const roCloseRelease = new Promise<void>((r) => {
        releaseRoClose = r;
      });
      holdCloseForFile = {
        file: "src/renRoSrc.ts",
        onReached: () => markRoCloseReached(),
        release: roCloseRelease,
      };

      const renameRoPromise = bridge.renameEntry("src/renRoSrc.ts", "src/renRoDst.ts");
      await roCloseReached;

      // 1) Type while `renRoDst.ts` is writable:
      roSrcModel.pushAppendLine("// before-ro\n");

      // 2) `wsPeer` takes over `src/renRoDst.ts`, turning `bridge`'s target tab read-only mid-wait!
      await wsPeer.send({ type: "openDocument", file: "src/renRoDst.ts" });
      await wsPeer.send({ type: "takeOver", file: "src/renRoDst.ts" });
      await waitUntil(() => bridgeStore.tabOf("src/renRoDst.ts")?.readOnly === true);

      // 3) User keeps typing on `roSrcModel` while target is read-only:
      roSrcModel.pushAppendLine("// during-ro-wait\n");

      // 4) Release `closeDocument` wait and let `renameEntry` complete:
      releaseRoClose();
      await renameRoPromise;

      // 5) Source tab & Monaco model MUST enter explicit `pending_migration` (`fromPath -> toPath`),
      //    capturing subsequent keystrokes locally with ZERO outbound traffic to defunct `fromPath`!
      expect(roSrcModel.isDisposed()).toBe(false);
      outboundFrames.length = 0;
      roSrcModel.pushAppendLine("// after-ro-settled\n");
      bridge.applyLocalEdits(
        "src/renRoSrc.ts",
        [{ text: roSrcModel.getValue() }],
        roSrcModel.getValue(),
      );
      expect(outboundFrames.some((f) => f["file"] === "src/renRoSrc.ts")).toBe(false);

      const expectedRoPreserved =
        "export const renRo = 1;\n// before-ro\n// during-ro-wait\n// after-ro-settled\n";
      const preservedRoTab = bridgeStore.tabOf("src/renRoSrc.ts");
      expect(preservedRoTab).toBeDefined();
      expect(preservedRoTab?.migration).toMatchObject({
        status: "pending_migration",
        fromPath: "src/renRoSrc.ts",
        toPath: "src/renRoDst.ts",
      });
      expect(preservedRoTab?.readOnly).toBe(false);
      expect(preservedRoTab?.dirty).toBe(true);
      expect(preservedRoTab?.text).toBe(expectedRoPreserved);
      expect(bridgeStore.state.activeFile).toBe("src/renRoSrc.ts");

      // Saving while `src/renRoDst.ts` is still read-only (`other-tab`) MUST refuse (false) and NEVER recreate `src/renRoSrc.ts`!
      const blockedSaveOnDeadFrom = await bridge.saveFile("src/renRoSrc.ts");
      expect(blockedSaveOnDeadFrom).toBe(false);
      expect(existsSync(join(project, "src/renRoSrc.ts"))).toBe(false);
      expect(bridgeStore.tabOf("src/renRoSrc.ts")?.migration.status).toBe("pending_migration");

      // Explicit recovery (`takeOverTarget: true, save: true`) takes over `src/renRoDst.ts`, migrates 100% of draft,
      // retires `src/renRoSrc.ts`, and persists straight to `src/renRoDst.ts`!
      const recoveredRo = await bridge.retryPendingMigration("src/renRoSrc.ts", {
        takeOverTarget: true,
        save: true,
      });
      expect(recoveredRo).toBe(true);
      expect(roSrcModel.isDisposed()).toBe(true);
      expect(bridgeStore.tabOf("src/renRoSrc.ts")).toBeUndefined();
      expect(existsSync(join(project, "src/renRoSrc.ts"))).toBe(false);
      expect(readFileSync(join(project, "src/renRoDst.ts"), "utf8")).toBe(expectedRoPreserved);
      expect(bridgeStore.tabOf("src/renRoDst.ts")?.migration).toEqual({ status: "none" });
      expect(bridgeStore.tabOf("src/renRoDst.ts")?.dirty).toBe(false);
      await wsPeer.send({ type: "closeDocument", file: "src/renRoDst.ts" });

      // --- R5 #1b + R6 Fix 1: Target closes during `renameEntry` wait window + user keeps typing + recovers to `toPath` ---
      await bridge.openFile("src/renCloseSrc.ts");
      const closeSrcUri = makeUri("takten-code", "/src/renCloseSrc.ts");
      const closeSrcModel = new MiniModel(closeSrcUri, "export const renClose = 1;\n");
      miniModels.set(closeSrcUri.toString(), closeSrcModel);

      let markCloseWaitReached!: () => void;
      const closeWaitReached = new Promise<void>((r) => {
        markCloseWaitReached = r;
      });
      let releaseCloseWait!: () => void;
      const closeWaitRelease = new Promise<void>((r) => {
        releaseCloseWait = r;
      });
      holdCloseForFile = {
        file: "src/renCloseSrc.ts",
        onReached: () => markCloseWaitReached(),
        release: closeWaitRelease,
      };

      const renameClosePromise = bridge.renameEntry("src/renCloseSrc.ts", "src/renCloseDst.ts");
      await closeWaitReached;

      // 1) Type before target closes:
      closeSrcModel.pushAppendLine("// before-close\n");

      // 2) Close target tab `src/renCloseDst.ts` during the rename wait window!
      await bridge.closeTab("src/renCloseDst.ts", { force: true });
      expect(bridgeStore.tabOf("src/renCloseDst.ts")).toBeUndefined();

      // 3) User keeps typing on `closeSrcModel` after target closed:
      closeSrcModel.pushAppendLine("// during-close-wait\n");

      // 4) Complete `renameEntry`:
      releaseCloseWait();
      await renameClosePromise;

      // 5) Source tab & Monaco model MUST be in `pending_migration`, preserving 100% of characters locally!
      expect(closeSrcModel.isDisposed()).toBe(false);
      outboundFrames.length = 0;
      closeSrcModel.pushAppendLine("// after-close-settled\n");
      bridge.applyLocalEdits(
        "src/renCloseSrc.ts",
        [{ text: closeSrcModel.getValue() }],
        closeSrcModel.getValue(),
      );
      expect(outboundFrames.some((f) => f["file"] === "src/renCloseSrc.ts")).toBe(false);

      const expectedClosePreserved =
        "export const renClose = 1;\n// before-close\n// during-close-wait\n// after-close-settled\n";
      const preservedCloseTab = bridgeStore.tabOf("src/renCloseSrc.ts");
      expect(preservedCloseTab).toBeDefined();
      expect(preservedCloseTab?.migration).toMatchObject({
        status: "pending_migration",
        fromPath: "src/renCloseSrc.ts",
        toPath: "src/renCloseDst.ts",
      });
      expect(preservedCloseTab?.readOnly).toBe(false);
      expect(preservedCloseTab?.dirty).toBe(true);
      expect(preservedCloseTab?.text).toBe(expectedClosePreserved);
      expect(bridgeStore.state.activeFile).toBe("src/renCloseSrc.ts");

      // Saving a `pending_migration` tab re-opens `src/renCloseDst.ts`, migrates the draft, and writes ONLY to `src/renCloseDst.ts`!
      const savedRecoveredClose = await bridge.saveFile("src/renCloseSrc.ts");
      expect(savedRecoveredClose).toBe(true);
      expect(closeSrcModel.isDisposed()).toBe(true);
      expect(bridgeStore.tabOf("src/renCloseSrc.ts")).toBeUndefined();
      expect(existsSync(join(project, "src/renCloseSrc.ts"))).toBe(false);
      expect(readFileSync(join(project, "src/renCloseDst.ts"), "utf8")).toBe(
        expectedClosePreserved,
      );
      expect(bridgeStore.tabOf("src/renCloseDst.ts")?.migration).toEqual({ status: "none" });
      expect(bridgeStore.tabOf("src/renCloseDst.ts")?.dirty).toBe(false);

      // --- R7 #1a + #1b: Live draft freshness across `flushPendingCloseReleases` / `retryPendingMigration` `openFile` failure
      //     AND refusal to overwrite an independent dirty draft on `toPath`! ---
      writeFileSync(join(project, "src/renFreshSrc.ts"), "export const freshWait = 1;\n");
      await bridge.openFile("src/renFreshSrc.ts");
      const freshSrcUri = makeUri("takten-code", "/src/renFreshSrc.ts");
      const freshSrcModel = new MiniModel(freshSrcUri, "export const freshWait = 1;\n");
      miniModels.set(freshSrcUri.toString(), freshSrcModel);

      // Right after `/_editor/code/rename` commits on disk (while `openFile("src/renFreshDst.ts")` is in flight),
      // user types `"// v1-before-rename\n"` on `src/renFreshSrc.ts` AND `wsPeer` locks `src/renFreshDst.ts` so
      // `transferDraftToRenamedTab` at `:2293` hits `blocked_readonly` and awaits `flushPendingCloseReleases()` on `:2297`:
      interceptReadPost = async (targetFile) => {
        if (targetFile === "src/renFreshDst.ts") {
          interceptReadPost = null;
          freshSrcModel.pushAppendLine("// v1-before-rename\n");
          bridge.applyLocalEdits(
            "src/renFreshSrc.ts",
            [{ text: freshSrcModel.getValue() }],
            freshSrcModel.getValue(),
          );
          await wsPeer.send({ type: "openDocument", file: "src/renFreshDst.ts" });
        }
      };

      let markFreshCloseReached!: () => void;
      const freshCloseReached = new Promise<void>((r) => {
        markFreshCloseReached = r;
      });
      let releaseFreshClose!: () => void;
      const freshCloseRelease = new Promise<void>((r) => {
        releaseFreshClose = r;
      });
      holdCloseForFile = {
        file: "src/renFreshSrc.ts",
        onReached: () => markFreshCloseReached(),
        release: freshCloseRelease,
      };

      const renFreshPromise = bridge.renameEntry("src/renFreshSrc.ts", "src/renFreshDst.ts");
      await freshCloseReached;

      // User types during `flushPendingCloseReleases()` before `enterPendingMigrationTab`:
      outboundFrames.length = 0;
      freshSrcModel.pushAppendLine("// v2-during-prewait-close\n");
      bridge.applyLocalEdits(
        "src/renFreshSrc.ts",
        [{ text: freshSrcModel.getValue() }],
        freshSrcModel.getValue(),
      );
      expect(outboundFrames.some((f) => f["file"] === "src/renFreshSrc.ts")).toBe(false);

      releaseFreshClose();
      await renFreshPromise;

      expect(bridgeStore.tabOf("src/renFreshSrc.ts")?.migration.status).toBe("pending_migration");
      expect(bridgeStore.tabOf("src/renFreshSrc.ts")?.text).toBe(
        "export const freshWait = 1;\n// v1-before-rename\n// v2-during-prewait-close\n",
      );

      // Close `src/renFreshDst.ts` locally and make `retryPendingMigration`'s `openFile(toPath)` hang then fail
      // while user types `"// v3-during-retry-open-fail\n"` on `src/renFreshSrc.ts`:
      await bridge.closeTab("src/renFreshDst.ts", { force: true });
      let markRetryReadReached!: () => void;
      const retryReadReached = new Promise<void>((r) => {
        markRetryReadReached = r;
      });
      let rejectRetryRead!: () => void;
      const retryReadGate = new Promise<void>((_, rej) => {
        rejectRetryRead = () => rej(new Error("simulated target read failure"));
      });
      interceptReadPost = async (targetFile) => {
        if (targetFile === "src/renFreshDst.ts") {
          interceptReadPost = null;
          markRetryReadReached();
          await retryReadGate;
        }
      };

      const retryOpenFailPromise = bridge.retryPendingMigration("src/renFreshSrc.ts");
      await retryReadReached;
      freshSrcModel.pushAppendLine("// v3-during-retry-open-fail\n");
      rejectRetryRead();
      expect(await retryOpenFailPromise).toBe(false);

      const expectedFreshDraft =
        "export const freshWait = 1;\n// v1-before-rename\n// v2-during-prewait-close\n// v3-during-retry-open-fail\n";
      expect(bridgeStore.tabOf("src/renFreshSrc.ts")?.text).toBe(expectedFreshDraft);
      expect(freshSrcModel.getValue()).toBe(expectedFreshDraft);

      // Also cover clean source tab + `openFile(nextFile)` failure + edit during `flushPendingCloseReleases()` (`:2311`):
      writeFileSync(join(project, "src/renCleanErrSrc.ts"), "export const cleanErr = 1;\n");
      await bridge.openFile("src/renCleanErrSrc.ts");
      const cleanErrUri = makeUri("takten-code", "/src/renCleanErrSrc.ts");
      const cleanErrModel = new MiniModel(cleanErrUri, "export const cleanErr = 1;\n");
      miniModels.set(cleanErrUri.toString(), cleanErrModel);
      interceptReadPost = async (targetFile) => {
        if (targetFile === "src/renCleanErrDst.ts") {
          interceptReadPost = null;
          throw new Error("simulated clean rename open failure");
        }
      };
      let markCleanErrCloseReached!: () => void;
      const cleanErrCloseReached = new Promise<void>((r) => {
        markCleanErrCloseReached = r;
      });
      let releaseCleanErrClose!: () => void;
      const cleanErrCloseRelease = new Promise<void>((r) => {
        releaseCleanErrClose = r;
      });
      holdCloseForFile = {
        file: "src/renCleanErrSrc.ts",
        onReached: () => markCleanErrCloseReached(),
        release: cleanErrCloseRelease,
      };
      const renCleanErrPromise = bridge.renameEntry(
        "src/renCleanErrSrc.ts",
        "src/renCleanErrDst.ts",
      );
      await cleanErrCloseReached;
      cleanErrModel.pushAppendLine("// typed-during-clean-open-err-flush\n");
      releaseCleanErrClose();
      await renCleanErrPromise;
      expect(bridgeStore.tabOf("src/renCleanErrSrc.ts")?.text).toBe(
        "export const cleanErr = 1;\n// typed-during-clean-open-err-flush\n",
      );
      await bridge.closeTab("src/renCleanErrSrc.ts", { force: true });

      // R7 #1b: Unlock `src/renFreshDst.ts`, open it in `bridge`, and create an INDEPENDENT dirty draft on `src/renFreshDst.ts`:
      // `retryPendingMigration` and `saveFile` MUST refuse to overwrite `src/renFreshDst.ts` and preserve BOTH drafts!
      await wsPeer.send({ type: "closeDocument", file: "src/renFreshDst.ts" });
      await bridge.openFile("src/renFreshDst.ts");
      const independentTargetText = "export const targetIndependentDraft = 999;\n";
      bridge.applyLocalEdits(
        "src/renFreshDst.ts",
        [{ text: independentTargetText }],
        independentTargetText,
      );
      expect(bridgeStore.tabOf("src/renFreshDst.ts")?.dirty).toBe(true);

      expect(await bridge.retryPendingMigration("src/renFreshSrc.ts")).toBe(false);
      expect(await bridge.saveFile("src/renFreshSrc.ts")).toBe(false);
      expect(
        await bridge.retryPendingMigration("src/renFreshSrc.ts", {
          takeOverTarget: true,
          save: true,
        }),
      ).toBe(false);
      expect(bridgeStore.tabOf("src/renFreshDst.ts")?.text).toBe(independentTargetText);
      expect(bridgeStore.tabOf("src/renFreshDst.ts")?.dirty).toBe(true);
      const freshMigration = bridgeStore.tabOf("src/renFreshSrc.ts")?.migration;
      expect(freshMigration).toMatchObject({
        status: "pending_migration",
        fromPath: "src/renFreshSrc.ts",
        toPath: "src/renFreshDst.ts",
      });
      expect(freshMigration?.status === "pending_migration" ? freshMigration.reason : "").toContain(
        "independent unsaved draft",
      );
      expect(bridgeStore.tabOf("src/renFreshSrc.ts")?.text).toBe(expectedFreshDraft);

      // Once user saves or closes the independent target draft, `retryPendingMigration` succeeds cleanly:
      await bridge.closeTab("src/renFreshDst.ts", { force: true });
      expect(await bridge.retryPendingMigration("src/renFreshSrc.ts", { save: true })).toBe(true);
      expect(readFileSync(join(project, "src/renFreshDst.ts"), "utf8")).toBe(expectedFreshDraft);
      expect(bridgeStore.tabOf("src/renFreshSrc.ts")).toBeUndefined();

      // Also cover `renameEntry` directly when `nextFile` tab ALREADY holds an independent dirty draft:
      writeFileSync(join(project, "src/renPreDirtyDst.ts"), "export const oldDst = 0;\n");
      writeFileSync(join(project, "src/renPreDirtySrc.ts"), "export const preDirtySrc = 1;\n");
      await bridge.openFile("src/renPreDirtyDst.ts");
      const preExistingDstDraft = "export const independentPreRenameDraft = 77;\n";
      bridge.applyLocalEdits(
        "src/renPreDirtyDst.ts",
        [{ text: preExistingDstDraft }],
        preExistingDstDraft,
      );
      rmSync(join(project, "src/renPreDirtyDst.ts"));
      await bridge.openFile("src/renPreDirtySrc.ts");
      let markPreDirtyClose!: () => void;
      const preDirtyCloseReached = new Promise<void>((r) => {
        markPreDirtyClose = r;
      });
      let releasePreDirtyClose!: () => void;
      const preDirtyCloseRelease = new Promise<void>((r) => {
        releasePreDirtyClose = r;
      });
      holdCloseForFile = {
        file: "src/renPreDirtySrc.ts",
        onReached: () => markPreDirtyClose(),
        release: preDirtyCloseRelease,
      };
      const renPreDirtyPromise = bridge.renameEntry(
        "src/renPreDirtySrc.ts",
        "src/renPreDirtyDst.ts",
      );
      await preDirtyCloseReached;
      bridge.applyLocalEdits(
        "src/renPreDirtySrc.ts",
        [{ text: "export const preDirtySrc = 1;\n// src-edit\n" }],
        "export const preDirtySrc = 1;\n// src-edit\n",
      );
      releasePreDirtyClose();
      await renPreDirtyPromise;
      expect(bridgeStore.tabOf("src/renPreDirtyDst.ts")?.text).toBe(preExistingDstDraft);
      expect(bridgeStore.tabOf("src/renPreDirtyDst.ts")?.dirty).toBe(true);
      expect(bridgeStore.tabOf("src/renPreDirtySrc.ts")?.migration.status).toBe(
        "pending_migration",
      );
      expect(bridgeStore.tabOf("src/renPreDirtySrc.ts")?.text).toBe(
        "export const preDirtySrc = 1;\n// src-edit\n",
      );
      await bridge.closeTab("src/renPreDirtySrc.ts", { force: true });
      await bridge.closeTab("src/renPreDirtyDst.ts", { force: true });

      // --- R5 #2: `managedSave` formatting bumps server version (`v2` -> `v3`), preempting concurrent local `v3` ---
      //     MUST stop stale-version retries immediately and resync `confirmedServerVersion` & `conflict` to server v3!
      await bridge.openFile("scenes/main.scene");
      const unformattedV2 = '{"entities":{"fmtPreempt":{}}}';
      bridge.applyLocalEdits("scenes/main.scene", [{ text: unformattedV2 }], unformattedV2);
      await waitUntil(() => bridgeStore.tabOf("scenes/main.scene")?.confirmedServerVersion === 2);

      const localConcurrentV3 = '{"entities":{"fmtPreempt":{},"afterFmt":{}}}';
      let deliverManagedSaveReply!: () => void;
      const managedSaveCommittedOnServer = new Promise<void>((resolve) => {
        onManagedSaveReplyIntercept = (deliver) => {
          deliverManagedSaveReply = deliver;
          resolve();
        };
      });

      const saveFmtPromise = bridge.saveFile("scenes/main.scene");
      await managedSaveCommittedOnServer;

      // Server has now formatted `v2` -> pretty multi-line JSON at `serverVersion: 3`!
      // Clear recorded frames and type a local edit bumping client `tab.version` from `2` to `3` (colliding with server `v3`):
      outboundFrames.length = 0;
      bridge.applyLocalEdits("scenes/main.scene", [{ text: localConcurrentV3 }], localConcurrentV3);

      // Wait for `reconcilePreemptedChange` to observe `non-monotonic-version` and resync via `openDocument`:
      await waitUntil(
        () =>
          bridgeStore.tabOf("scenes/main.scene")?.confirmedServerVersion === 3 &&
          bridgeStore.tabOf("scenes/main.scene")?.conflict !== undefined,
        5_000,
      );
      deliverManagedSaveReply();
      await saveFmtPromise;

      // Sleep across >6 `retrySyncDelayMs` (25ms) intervals to prove ZERO stale-version retry loop occurs!
      const countAfterResync = outboundFrames.filter(
        (f) => f["type"] === "changeDocument" && f["file"] === "scenes/main.scene",
      ).length;
      await Bun.sleep(180);
      const v3Attempts = outboundFrames.filter(
        (f) =>
          f["type"] === "changeDocument" && f["file"] === "scenes/main.scene" && f["version"] === 3,
      );
      const countAfterSleep = outboundFrames.filter(
        (f) => f["type"] === "changeDocument" && f["file"] === "scenes/main.scene",
      ).length;

      expect(v3Attempts.length).toBe(1);
      expect(countAfterSleep).toBe(countAfterResync);

      const preemptedTab = bridgeStore.tabOf("scenes/main.scene");
      const expectedFormattedDisk =
        JSON.stringify({ entities: { fmtPreempt: {} } }, null, 2) + "\n";
      expect(preemptedTab?.confirmedServerVersion).toBe(3);
      expect(preemptedTab?.conflict?.diskText).toBe(expectedFormattedDisk);

      // Resolving via `keepLocalConflict` advances strictly above server v3 and saves cleanly!
      await bridge.keepLocalConflict("scenes/main.scene");
      expect(bridgeStore.tabOf("scenes/main.scene")?.dirty).toBe(false);
      expect(bridgeStore.tabOf("scenes/main.scene")?.conflict).toBeUndefined();
      expect(readFileSync(join(project, "scenes/main.scene"), "utf8")).toContain('"afterFmt"');

      // --- R6 Fix 4b: Standard `WebSocket` client protocol verification against `/_editor/lsp` ---
      //     (subprotocol echo, text JSON framing, pipelined FIFO response order, burst backpressure, clean close)
      writeFileSync(join(project, "src/stdWsProto.ts"), "export const stdBase = 1;\n");
      const stdFrames: Array<Record<string, unknown>> = [];
      let stdWelcome: Record<string, unknown> | null = null;
      let stdSnapshot: Record<string, unknown> | null = null;
      const stdResOrder: string[] = [];
      const stdResById = new Map<string, Record<string, unknown>>();
      let stdCloseInfo: { code: number; reason: string; wasClean: boolean } | null = null;

      const stdWs = new WebSocket(`${origin.replace(/^http/, "ws")}/_editor/lsp`, {
        protocols: [...lspWsProtocols(live.token)],
        headers: { Origin: origin },
      } as never);
      stdWs.addEventListener("message", (ev) => {
        expect(typeof ev.data).toBe("string");
        const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
        stdFrames.push(parsed);
        if (parsed["type"] === "welcome") {
          stdWelcome = parsed;
        } else if ("diagnostics" in parsed && "status" in parsed && stdSnapshot === null) {
          stdSnapshot = parsed;
        } else if (parsed["type"] === "response") {
          const rid = String(parsed["reqId"]);
          stdResOrder.push(rid);
          stdResById.set(rid, parsed);
        }
      });
      stdWs.addEventListener("close", (ev) => {
        stdCloseInfo = { code: ev.code, reason: ev.reason, wasClean: ev.wasClean };
      });

      await waitUntil(
        () => stdWs.readyState === WebSocket.OPEN && stdWelcome !== null && stdSnapshot !== null,
      );
      expect(stdWs.protocol).toBe("engine-lsp");
      expect(typeof stdWelcome!["sessionId"]).toBe("string");
      expect(typeof stdWelcome!["resumeSecret"]).toBe("string");
      const stdGen = Number(stdWelcome!["lspGeneration"]);
      expect(stdGen).toBeGreaterThanOrEqual(1);

      // Pipeline ordered `openDocument` -> burst of 8 sequential `changeDocument` edits -> `lspRequest(hover)`
      // in a single synchronous tick without awaiting intermediate replies!
      const expectedReqOrder: string[] = ["std-open"];
      stdWs.send(
        JSON.stringify({ reqId: "std-open", type: "openDocument", file: "src/stdWsProto.ts" }),
      );
      let latestBurstText = "export const stdBase = 1;\n";
      for (let i = 1; i <= 8; i++) {
        const rid = `std-chg-${i}`;
        expectedReqOrder.push(rid);
        latestBurstText = `export const stdBase = ${i};\nexport const stdProbeVal = stdBase + ${i};\n`;
        stdWs.send(
          JSON.stringify({
            reqId: rid,
            type: "changeDocument",
            file: "src/stdWsProto.ts",
            version: 1 + i,
            changes: [{ text: latestBurstText }],
          }),
        );
      }
      expectedReqOrder.push("std-hover");
      stdWs.send(
        JSON.stringify({
          reqId: "std-hover",
          type: "lspRequest",
          method: "hover",
          file: "src/stdWsProto.ts",
          line: 2,
          column: 15,
          docVersion: 9,
          lspGeneration: stdGen,
        }),
      );

      await waitUntil(() => stdResOrder.length === expectedReqOrder.length, 8_000);
      expect(stdResOrder).toEqual(expectedReqOrder);
      for (const rid of expectedReqOrder) {
        expect(stdResById.get(rid)?.["ok"]).toBe(true);
      }
      const hoverOutcome = stdResById.get("std-hover")?.["result"] as {
        readonly status?: string;
        readonly docVersion?: number;
        readonly result?: { readonly contents?: string } | null;
      };
      expect(hoverOutcome.status).toBe("ok");
      expect(hoverOutcome.docVersion).toBe(9);
      expect(hoverOutcome.result?.contents ?? "").toContain("stdProbeVal");

      stdWs.send(
        JSON.stringify({ reqId: "std-close", type: "closeDocument", file: "src/stdWsProto.ts" }),
      );
      await waitUntil(() => stdResById.has("std-close"), 3_000);
      expect(stdResById.get("std-close")?.["ok"]).toBe(true);

      stdWs.close(1000, "done");
      await waitUntil(() => stdCloseInfo !== null, 3_000);
      expect(stdCloseInfo!).toEqual({ code: 1000, reason: "done", wasClean: true });
    } finally {
      wsPeer.close();
      bridge.dispose();
      await Effect.runPromise(Scope.close(routeScope, Exit.void));
      await Effect.runPromise(live.stop());
      await env.dispose();
    }
  });

  test("reverse Go-To-Definition jumps from Code to Visual across all 4 extensions, supports Alt source fallback, and rejects symlink/missing/race targets", async () => {
    const project = join(tempRoot, "reverse-go-to-visual");
    mkdirSync(join(project, "src"), { recursive: true });
    mkdirSync(join(project, "tables"), { recursive: true });
    mkdirSync(join(project, "locales"), { recursive: true });
    mkdirSync(join(project, "scenes"), { recursive: true });
    mkdirSync(join(project, "prefabs"), { recursive: true });
    mkdirSync(join(project, ".takten"), { recursive: true });

    const outsideSecret = join(tempRoot, "outside-secret.csv");
    writeFileSync(outsideSecret, "id,secret\nx,42\n");

    writeFileSync(
      join(project, "takten.json"),
      JSON.stringify({
        name: "reverse-nav",
        i18n: { dir: "locales", source: "zh-CN", locales: [] },
      }) + "\n",
    );
    writeFileSync(
      join(project, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*"],
      }) + "\n",
    );
    writeFileSync(join(project, "tables/units.csv"), "id,hp,atk\nhero,120,15\nslime,20,3\n");
    symlinkSync(outsideSecret, join(project, "tables/escape.csv"));
    writeFileSync(
      join(project, "locales/zh-CN.messages"),
      JSON.stringify({ "ui.play": "开始" }, null, 2) + "\n",
    );
    writeFileSync(
      join(project, "scenes/main.scene"),
      JSON.stringify({ entities: { root: { name: "Root" }, spawn: { name: "Spawn" } } }, null, 2) +
        "\n",
    );
    writeFileSync(
      join(project, "prefabs/enemy.prefab"),
      JSON.stringify({ entities: { turret: { name: "Turret" } } }, null, 2) + "\n",
    );
    writeFileSync(join(project, ".takten/tables.ts"), 'export type UnitsId = "hero" | "slime";\n');
    writeFileSync(join(project, ".takten/services.env"), "SECRET=1\n");
    writeFileSync(
      join(project, "src/authoring.ts"),
      `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
    );
    writeFileSync(
      join(project, "src/main.ts"),
      `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (options: Parameters<typeof createApp>[0]) => Effect.succeed(createApp(options));\n`,
    );
    writeFileSync(join(project, "src/slow.ts"), "export const slowTarget = 1;\n");

    const env = await createEditorTestHost(project);
    const projectObj = await env.currentProject();
    const authoring = await loadAuthoring(projectObj);
    const live = await Effect.runPromise(serveSession(env.host, { port: 0, authoring }));
    const { origin } = new URL(live.url);

    const routeScope = await Effect.runPromise(Scope.make());
    let lspCtrl: LspController | null = null;
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          lspCtrl = yield* mountLspRoutes({
            token: live.token,
            origin,
            session: live,
          });
          yield* mountCodeRoutes({
            session: live,
            getLsp: () => lspCtrl,
            saveReceipts: lspCtrl.saveReceipts,
          });
        }).pipe(
          Scope.provide(routeScope),
          Effect.provideService(ProjectServiceKey, env.host.project),
          Effect.provideService(ServerServiceKey, env.host.server),
        ),
      );

      const navCalls: string[] = [];
      const notices: Array<{ readonly title: string; readonly description: string }> = [];
      const store = new CodeWorkspaceStore();
      let holdReadResolve: (() => void) | null = null;
      let holdReadStarted!: () => void;
      const slowReadPromise = new Promise<void>((res) => {
        holdReadStarted = res;
      });

      writeFileSync(join(project, "scenes/malformed.scene"), "{ not valid json\n");

      const docSet = new Set(["scenes/main.scene", "prefabs/enemy.prefab"]);
      const dataSet = new Set(["tables/units.csv", "locales/zh-CN.messages"]);

      const mockEditor = {
        connection: {
          state: {
            documents: new Map([...docSet].map((f) => [f, {}])),
            data: new Map([...dataSet].map((f) => [f, {}])),
          },
        },
        canOpen: (file: string) => docSet.has(file) || dataSet.has(file),
        goTo: (file: string, entities: readonly string[]) =>
          navCalls.push(`goTo:${file}:${entities.join(",")}`),
        focusCell: (file: string, rowId?: string, column?: string) =>
          navCalls.push(`focusCell:${file}:${rowId ?? ""}:${column ?? ""}`),
        focusAsset: (file: string) => navCalls.push(`focusAsset:${file}`),
        notices: {
          add: (n: { readonly title: string; readonly description: string }) => notices.push(n),
        },
        service: {
          get: async <T>(p: string): Promise<T> => {
            const r = await fetch(`${origin}${p}`, {
              headers: { Origin: origin, Authorization: `Bearer ${live.token}` },
            });
            if (!r.ok) throw new Error(await r.text());
            return (await r.json()) as T;
          },
          post: async <T>(p: string, b: unknown, signal?: AbortSignal): Promise<T> => {
            if (
              p === "/_editor/code/read" &&
              typeof b === "object" &&
              b !== null &&
              (b as { file?: string }).file === "tables/units.csv" &&
              holdReadResolve === null
            ) {
              holdReadStarted();
              await new Promise<void>((resolveHold) => {
                holdReadResolve = resolveHold;
                signal?.addEventListener("abort", () => resolveHold(), { once: true });
              });
            }
            const r = await fetch(`${origin}${p}`, {
              method: "POST",
              signal,
              headers: {
                Origin: origin,
                Authorization: `Bearer ${live.token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(b),
            });
            if (!r.ok) throw new Error(await r.text());
            return (await r.json()) as T;
          },
        },
      } as unknown as EditorService;

      let slowOpenSentResolve!: () => void;
      const slowOpenSent = new Promise<void>((res) => {
        slowOpenSentResolve = res;
      });
      let releaseSlowOpen!: () => void;
      const slowOpenGate = new Promise<void>((res) => {
        releaseSlowOpen = res;
      });
      let heldOpenReqId: string | null = null;

      const bridge = new CodeLspBridge(live.token, mockEditor, store, {
        wsUrl: `${origin.replace(/^http/, "ws")}/_editor/lsp`,
        baseOrigin: origin,
        createWebSocket: (wsUrl, protocols) => {
          const realWs = new WebSocket(wsUrl, {
            protocols: [...protocols],
            headers: { origin },
          } as never);
          const origSend = realWs.send.bind(realWs);
          let userOnMessage: ((ev: MessageEvent) => void) | null = null;
          realWs.onmessage = (ev) => {
            try {
              const parsed = JSON.parse(String(ev.data)) as { type?: string; reqId?: string };
              if (
                parsed.type === "response" &&
                heldOpenReqId !== null &&
                parsed.reqId === heldOpenReqId
              ) {
                heldOpenReqId = null;
                void slowOpenGate.then(() => userOnMessage?.(ev));
                return;
              }
            } catch {
              // Forward non-JSON frames unchanged.
            }
            userOnMessage?.(ev);
          };
          return {
            get readyState() {
              return realWs.readyState;
            },
            set onopen(fn: ((ev: Event) => void) | null) {
              realWs.onopen = fn;
            },
            set onmessage(fn: ((ev: MessageEvent) => void) | null) {
              userOnMessage = fn;
            },
            set onclose(fn: ((ev: CloseEvent) => void) | null) {
              realWs.onclose = fn;
            },
            set onerror(fn: ((ev: Event) => void) | null) {
              realWs.onerror = fn;
            },
            send(data: string) {
              try {
                const parsed = JSON.parse(data) as {
                  type?: string;
                  file?: string;
                  reqId?: string;
                };
                if (parsed.type === "openDocument" && parsed.file === "src/slow.ts") {
                  heldOpenReqId = parsed.reqId ?? null;
                  slowOpenSentResolve();
                }
              } catch {
                // Ignore malformed test sends.
              }
              origSend(data);
            },
            close(code?: number, reason?: string) {
              realWs.close(code, reason);
            },
          } as unknown as WebSocket;
        },
      });
      bridge.start();

      try {
        await (async () => {
          const deadline = Date.now() + 15_000;
          while (store.state.wsStatus !== "open") {
            if (Date.now() > deadline) throw new Error("Timed out connecting CodeLspBridge WS");
            await Bun.sleep(20);
          }
        })();

        // 1. Concurrent jump race: first read on tables/units.csv is aborted by subsequent jump to locales/zh-CN.messages
        store.setMode("code");
        const firstJump = bridge.jumpToDefinitionTarget({
          file: "tables/units.csv",
          line: 2,
          column: 1,
        });
        await slowReadPromise;
        const secondJump = await bridge.jumpToDefinitionTarget({
          file: "locales/zh-CN.messages",
          line: 2,
          column: 5,
        });
        expect(secondJump).toMatchObject({ status: "navigated", mode: "visual" });
        expect(await firstJump).toEqual({ status: "cancelled" });
        expect(store.state.mode).toBe("visual");
        expect(navCalls).toEqual(["focusCell:locales/zh-CN.messages:ui.play:"]);

        // 2. Remaining 3 extensions in visual mode (.csv, .scene, .prefab)
        navCalls.length = 0;
        const csvJump = await bridge.jumpToDefinitionTarget({
          file: "tables/units.csv",
          line: 2,
          column: 6,
        });
        expect(csvJump).toMatchObject({
          status: "navigated",
          mode: "visual",
          target: { kind: "table-row", file: "tables/units.csv", rowId: "hero", column: "hp" },
        });
        const sceneText = readFileSync(join(project, "scenes/main.scene"), "utf8");
        const spawnLine = sceneText.split("\n").findIndex((l) => l.includes('"spawn"')) + 1;
        const prefabText = readFileSync(join(project, "prefabs/enemy.prefab"), "utf8");
        const turretLine = prefabText.split("\n").findIndex((l) => l.includes('"turret"')) + 1;
        expect(
          await bridge.jumpToDefinitionTarget({
            file: "scenes/main.scene",
            line: spawnLine,
            column: 6,
          }),
        ).toMatchObject({
          status: "navigated",
          target: { kind: "document", file: "scenes/main.scene", entityId: "spawn" },
        });
        expect(
          await bridge.jumpToDefinitionTarget({
            file: "prefabs/enemy.prefab",
            line: turretLine,
            column: 6,
          }),
        ).toMatchObject({
          status: "navigated",
          target: { kind: "document", file: "prefabs/enemy.prefab", entityId: "turret" },
        });
        expect(navCalls).toEqual([
          "focusCell:tables/units.csv:hero:hp",
          "goTo:scenes/main.scene:spawn",
          "goTo:prefabs/enemy.prefab:turret",
        ]);

        // 3. Alt source-mode opens the content file in Monaco instead of jumping visually,
        //    and non-content source jumps allow allowlisted `.takten/*.ts` via server pathPolicy
        store.setMode("visual");
        const altJump = await bridge.jumpToDefinitionTarget({
          file: "tables/units.csv",
          line: 3,
          column: 1,
          mode: "source",
        });
        expect(altJump).toEqual({ status: "navigated", mode: "source" });
        expect(store.state.mode).toBe("code");
        expect(store.state.activeFile).toBe("tables/units.csv");

        const generatedSourceJump = await bridge.jumpToDefinitionTarget({
          file: ".takten/tables.ts",
          line: 1,
          column: 1,
          mode: "source",
        });
        expect(generatedSourceJump).toEqual({ status: "navigated", mode: "source" });
        expect(store.state.activeFile).toBe(".takten/tables.ts");

        // 4. Server pathPolicy symlink-escape, missing, and malformed content targets are explicitly rejected with notices
        const prevMode = store.state.mode;
        const escapeRes = await bridge.jumpToDefinitionTarget({
          file: "tables/escape.csv",
          line: 1,
          column: 1,
        });
        expect(escapeRes).toMatchObject({ status: "error" });
        const missingRes = await bridge.jumpToDefinitionTarget({
          file: "scenes/missing.scene",
          line: 1,
          column: 1,
        });
        expect(missingRes).toMatchObject({ status: "error" });
        const malformedRes = await bridge.jumpToDefinitionTarget({
          file: "scenes/malformed.scene",
          line: 1,
          column: 5,
        });
        expect(malformedRes).toMatchObject({ status: "error" });
        const secretRes = await bridge.jumpToDefinitionTarget({
          file: ".takten/services.env",
          line: 1,
          column: 1,
          mode: "source",
        });
        expect(secretRes).toMatchObject({ status: "error" });
        expect(store.state.mode).toBe(prevMode);
        expect(notices.length).toBeGreaterThanOrEqual(4);

        // 5. Post-openDocument cancellation must NOT mutate store or re-enter code mode
        const slowSourceJump = bridge.jumpToDefinitionTarget({
          file: "src/slow.ts",
          line: 1,
          column: 1,
          mode: "source",
        });
        await slowOpenSent;
        const winningVisual = await bridge.jumpToDefinitionTarget({
          file: "scenes/main.scene",
          line: spawnLine,
          column: 6,
        });
        expect(winningVisual).toMatchObject({ status: "navigated", mode: "visual" });
        releaseSlowOpen();
        expect(await slowSourceJump).toEqual({ status: "cancelled" });
        expect(store.state.mode).toBe("visual");
        expect(store.tabOf("src/slow.ts")).toBeUndefined();
      } finally {
        bridge.dispose();
      }
    } finally {
      await Effect.runPromise(Scope.close(routeScope, Exit.void));
      await Effect.runPromise(live.stop());
      await env.dispose();
    }
  });

  test("closeTab during in-flight saveFile or applyLocalEdits openDocument aborts without changeDocument, managedSave, or disk write", async () => {
    const project = join(tempRoot, "discard-vs-save-race");
    makeProject(project);
    const origCode = "export const originalDiscardRace = 1;\n";
    const origEditCode = "export const originalEditRace = 1;\n";
    const origScene = '{\n  "entities": {}\n}\n';
    writeFileSync(join(project, "src/discardSaveRace.ts"), origCode);
    writeFileSync(join(project, "src/discardEditRace.ts"), origEditCode);
    writeFileSync(join(project, "scenes/discardSaveRace.scene"), origScene);

    const env = await createEditorTestHost(project);
    const projectObj = await env.currentProject();
    const authoring = await loadAuthoring(projectObj);
    const live = await Effect.runPromise(serveSession(env.host, { port: 0, authoring }));
    const { origin } = new URL(live.url);

    const routeScope = await Effect.runPromise(Scope.make());
    let lspCtrl: LspController | null = null;
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          lspCtrl = yield* mountLspRoutes({
            token: live.token,
            origin,
            session: live,
          });
          yield* mountCodeRoutes({
            session: live,
            getLsp: () => lspCtrl,
            saveReceipts: lspCtrl.saveReceipts,
          });
        }).pipe(
          Scope.provide(routeScope),
          Effect.provideService(ProjectServiceKey, env.host.project),
          Effect.provideService(ServerServiceKey, env.host.server),
        ),
      );

      const sentFrames: Array<{ readonly type: string; readonly file?: string }> = [];
      let holdFile: string | null = null;
      let onHeldOpenSent: (() => void) | null = null;
      let releaseHeldOpen: (() => void) | null = null;
      const armHeldOpen = (file: string): Promise<void> => {
        holdFile = file;
        return new Promise<void>((res) => {
          onHeldOpenSent = res;
        });
      };
      const releaseOpen = (): void => {
        const fn = releaseHeldOpen;
        releaseHeldOpen = null;
        fn?.();
      };

      const origFetch = globalThis.fetch;
      let savePostCount = 0;
      globalThis.fetch = (async (input, init) => {
        const u =
          typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
        if (u.includes("/_editor/code/save")) {
          savePostCount += 1;
        }
        return origFetch(input, init);
      }) as typeof fetch;

      const store = new CodeWorkspaceStore();
      const notices: Array<{ readonly title: string; readonly description: string }> = [];
      const mockEditor = {
        connection: { state: { documents: new Map([["scenes/discardSaveRace.scene", {}]]) } },
        canOpen: () => false,
        goTo: () => {},
        focusCell: () => {},
        focusAsset: () => {},
        notices: {
          add: (n: { readonly title: string; readonly description: string }) => notices.push(n),
        },
        service: {
          get: async <T>(p: string): Promise<T> => {
            const r = await origFetch(`${origin}${p}`, {
              headers: { Origin: origin, Authorization: `Bearer ${live.token}` },
            });
            if (!r.ok) throw new Error(await r.text());
            return (await r.json()) as T;
          },
          post: async <T>(p: string, b: unknown, signal?: AbortSignal): Promise<T> => {
            const r = await origFetch(`${origin}${p}`, {
              method: "POST",
              signal,
              headers: {
                Origin: origin,
                Authorization: `Bearer ${live.token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(b),
            });
            if (!r.ok) throw new Error(await r.text());
            return (await r.json()) as T;
          },
        },
      } as unknown as EditorService;

      const bridge = new CodeLspBridge(live.token, mockEditor, store, {
        baseOrigin: origin,
        wsUrl: `${origin.replace("http", "ws")}/_editor/lsp`,
        createWebSocket: (wsUrl, protocols) => {
          const ws = new WebSocket(wsUrl, {
            protocols: [...protocols],
            headers: { origin },
          } as never);
          const origSend = ws.send.bind(ws);
          ws.send = ((data: string) => {
            try {
              const parsed = JSON.parse(data) as {
                readonly reqId?: string;
                readonly type?: string;
                readonly file?: string;
              };
              if (parsed.type) {
                sentFrames.push({ type: parsed.type, file: parsed.file });
              }
              if (parsed.type === "openDocument" && holdFile !== null && parsed.file === holdFile) {
                const targetFile = holdFile;
                holdFile = null;
                const notify = onHeldOpenSent;
                onHeldOpenSent = null;
                void new Promise<void>((res) => {
                  releaseHeldOpen = res;
                  notify?.();
                }).then(() => {
                  if (ws.readyState === WebSocket.OPEN) {
                    origSend(data);
                  }
                });
                void targetFile;
                return;
              }
            } catch {
              // ignore non-JSON frames
            }
            return origSend(data);
          }) as typeof ws.send;
          return ws;
        },
      });

      const stopBridge = bridge.start();
      const verifierWs = new TestLspWsClient(origin, live.token);
      try {
        await verifierWs.ready;
        await waitUntil(() => store.state.wsStatus === "open");

        // 1. Unmanaged code file: saveFile() while confirmedServerVersion is undefined opens openDocument;
        //    closing the tab mid-openDocument MUST abort saveFile without changeDocument or POST /_editor/code/save.
        await bridge.openFile("src/discardSaveRace.ts");
        store.patchTab("src/discardSaveRace.ts", {
          confirmedServerVersion: undefined,
          dirty: true,
          text: "export const discardedSaveDraft = 999;\n",
          version: 2,
        });
        sentFrames.length = 0;
        const heldCodeOpen = armHeldOpen("src/discardSaveRace.ts");
        const saveCodePromise = bridge.saveFile("src/discardSaveRace.ts");
        await heldCodeOpen;

        expect(await bridge.closeTab("src/discardSaveRace.ts", { force: true })).toBe(true);
        expect(store.tabOf("src/discardSaveRace.ts")).toBeUndefined();
        releaseOpen();

        expect(await saveCodePromise).toBe(false);
        expect(savePostCount).toBe(0);
        expect(readFileSync(join(project, "src/discardSaveRace.ts"), "utf8")).toBe(origCode);
        expect(
          sentFrames.filter((f) => f.file === "src/discardSaveRace.ts").map((f) => f.type),
        ).not.toContain("changeDocument");
        expect(notices.some((n) => n.title === "Save failed")).toBe(true);

        // 2. Managed scene file: closeTab mid-openDocument MUST abort before changeDocument or managedSave.
        await bridge.openFile("scenes/discardSaveRace.scene");
        store.patchTab("scenes/discardSaveRace.scene", {
          confirmedServerVersion: undefined,
          dirty: true,
          text: '{"entities":{"discarded":{}}}\n',
          version: 2,
        });
        sentFrames.length = 0;
        const heldSceneOpen = armHeldOpen("scenes/discardSaveRace.scene");
        const saveScenePromise = bridge.saveFile("scenes/discardSaveRace.scene");
        await heldSceneOpen;

        expect(await bridge.closeTab("scenes/discardSaveRace.scene", { force: true })).toBe(true);
        releaseOpen();

        expect(await saveScenePromise).toBe(false);
        expect(readFileSync(join(project, "scenes/discardSaveRace.scene"), "utf8")).toBe(origScene);
        const sceneSent = sentFrames
          .filter((f) => f.file === "scenes/discardSaveRace.scene")
          .map((f) => f.type);
        expect(sceneSent).not.toContain("changeDocument");
        expect(sceneSent).not.toContain("managedSave");

        // 3. Sibling applyLocalEdits guard: closing tab mid-openDocument MUST NOT send changeDocument.
        await bridge.openFile("src/discardEditRace.ts");
        store.patchTab("src/discardEditRace.ts", { confirmedServerVersion: undefined });
        sentFrames.length = 0;
        const heldEditOpen = armHeldOpen("src/discardEditRace.ts");
        bridge.applyLocalEdits(
          "src/discardEditRace.ts",
          [{ text: "export const staleKeystroke = 123;\n" }],
          "export const staleKeystroke = 123;\n",
        );
        await heldEditOpen;

        expect(await bridge.closeTab("src/discardEditRace.ts", { force: true })).toBe(true);
        releaseOpen();
        await Bun.sleep(50);

        expect(
          sentFrames.filter((f) => f.file === "src/discardEditRace.ts").map((f) => f.type),
        ).not.toContain("changeDocument");
        const serverAfterEditClose = await verifierWs.send<{ dirty: boolean; text: string }>({
          type: "openDocument",
          file: "src/discardEditRace.ts",
        });
        expect(serverAfterEditClose.dirty).toBe(false);
        expect(serverAfterEditClose.text).toBe(origEditCode);
        await verifierWs.send({ type: "closeDocument", file: "src/discardEditRace.ts" });
      } finally {
        verifierWs.close();
        stopBridge();
        globalThis.fetch = origFetch;
      }
    } finally {
      await Effect.runPromise(Scope.close(routeScope, Exit.void));
      await Effect.runPromise(live.stop());
      await env.dispose();
    }
  });

  test("lspBridge awaits in-flight changeDocument so dot and bare prefix completion succeed immediately", async () => {
    const project = join(tempRoot, "lsp-dot-completion-race");
    makeProject(project);
    writeFileSync(
      join(project, "src/complete.ts"),
      "export function mixHex(a: number, b: number): number {\n  return a + b;\n}\nconst val = Math;\n",
    );

    const env = await createEditorTestHost(project);
    const projectObj = await env.currentProject();
    const authoring = await loadAuthoring(projectObj);
    const live = await Effect.runPromise(serveSession(env.host, { port: 0, authoring }));
    const { origin } = new URL(live.url);

    const routeScope = await Effect.runPromise(Scope.make());
    let lspCtrl: LspController | null = null;
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          lspCtrl = yield* mountLspRoutes({
            token: live.token,
            origin,
            session: live,
          });
          yield* mountCodeRoutes({
            session: live,
            getLsp: () => lspCtrl,
            saveReceipts: lspCtrl.saveReceipts,
          });
        }).pipe(
          Scope.provide(routeScope),
          Effect.provideService(ProjectServiceKey, env.host.project),
          Effect.provideService(ServerServiceKey, env.host.server),
        ),
      );

      const store = new CodeWorkspaceStore();
      const mockEditor = {
        connection: { state: { documents: new Map() } },
        canOpen: () => false,
        goTo: () => {},
        focusCell: () => {},
        focusAsset: () => {},
        notices: { add: () => {} },
        service: {
          get: async <T>(p: string): Promise<T> => {
            const r = await fetch(`${origin}${p}`, {
              headers: { Origin: origin, Authorization: `Bearer ${live.token}` },
            });
            if (!r.ok) throw new Error(await r.text());
            return (await r.json()) as T;
          },
          post: async <T>(p: string, b: unknown, signal?: AbortSignal): Promise<T> => {
            const r = await fetch(`${origin}${p}`, {
              method: "POST",
              signal,
              headers: {
                Origin: origin,
                Authorization: `Bearer ${live.token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(b),
            });
            if (!r.ok) throw new Error(await r.text());
            return (await r.json()) as T;
          },
        },
      } as unknown as EditorService;

      const providers: Record<string, { provideCompletionItems: Function }> = {};
      const mockMonaco = {
        MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
        MarkerTag: { Unnecessary: 1, Deprecated: 2 },
        Uri: {
          parse: (s: string) => ({ path: new URL(s).pathname, toString: () => s }),
          from: ({ path, scheme }: { readonly path: string; readonly scheme: string }) => ({
            path,
            scheme,
            toString: () => `${scheme}://${path}`,
          }),
        },
        editor: {
          registerLinkOpener: () => ({ dispose: () => {} }),
          registerEditorOpener: () => ({ dispose: () => {} }),
          getModel: () => null,
          getModels: () => [],
          setModelMarkers: () => {},
        },
        languages: {
          CompletionItemKind: {
            Function: 1,
            Method: 0,
            Field: 3,
            Variable: 4,
            Property: 9,
            Keyword: 17,
            Snippet: 27,
          },
          CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
          CompletionItemTag: { Deprecated: 1 },
          SymbolKind: { Function: 11, Variable: 12 },
          registerCompletionItemProvider: (
            lang: string,
            p: { provideCompletionItems: Function },
          ) => {
            providers[lang] = p;
            return { dispose: () => {} };
          },
          registerHoverProvider: () => ({ dispose: () => {} }),
          registerDefinitionProvider: () => ({ dispose: () => {} }),
          registerTypeDefinitionProvider: () => ({ dispose: () => {} }),
          registerReferenceProvider: () => ({ dispose: () => {} }),
          registerDocumentHighlightProvider: () => ({ dispose: () => {} }),
          registerSignatureHelpProvider: () => ({ dispose: () => {} }),
          registerRenameProvider: () => ({ dispose: () => {} }),
          registerDocumentSymbolProvider: () => ({ dispose: () => {} }),
        },
      } as unknown as Parameters<CodeLspBridge["attachMonaco"]>[0];

      const bridge = new CodeLspBridge(live.token, mockEditor, store, {
        baseOrigin: origin,
        wsUrl: `${origin.replace("http", "ws")}/_editor/lsp`,
        createWebSocket: (wsUrl, protocols) =>
          new WebSocket(wsUrl, {
            protocols: [...protocols],
            headers: { origin },
          } as never),
      });
      bridge.attachMonaco(mockMonaco);
      const stopBridge = bridge.start();

      try {
        await waitUntil(
          () =>
            store.state.wsStatus === "open" &&
            store.state.sessionId !== "" &&
            store.state.lspGeneration > 0,
          10_000,
        );
        await bridge.openFile("src/complete.ts");
        await waitUntil(
          () => store.tabOf("src/complete.ts")?.confirmedServerVersion !== undefined,
          5_000,
        );

        const tsProvider = providers["typescript"]!;
        const modelStub = {
          uri: { path: "/src/complete.ts", toString: () => "takten-code:///src/complete.ts" },
          getWordUntilPosition: () => ({ word: "", startColumn: 18, endColumn: 18 }),
        };
        const tokenStub = {
          isCancellationRequested: false,
          onCancellationRequested: () => ({ dispose: () => {} }),
        };

        const dotText =
          "export function mixHex(a: number, b: number): number {\n  return a + b;\n}\nconst val = Math.;\n";
        bridge.applyLocalEdits("src/complete.ts", [{ text: dotText }], dotText);
        // Immediately ask for `.` completion in the same tick while changeDocument is queued!
        const dotResult = (await tsProvider.provideCompletionItems(
          modelStub,
          { lineNumber: 4, column: 18 },
          { triggerKind: 1, triggerCharacter: "." },
          tokenStub,
        )) as { suggestions: ReadonlyArray<{ label: string | { label: string } }> };
        const dotLabels = dotResult.suggestions.map((s) =>
          typeof s.label === "string" ? s.label : s.label.label,
        );
        expect(dotLabels).toContain("floor");
        expect(dotLabels).toContain("sin");

        const prefixText =
          "export function mixHex(a: number, b: number): number {\n  return a + b;\n}\nconst val = mix\n";
        const prefixModel = {
          uri: { path: "/src/complete.ts", toString: () => "takten-code:///src/complete.ts" },
          getWordUntilPosition: () => ({ word: "mix", startColumn: 13, endColumn: 16 }),
        };
        bridge.applyLocalEdits("src/complete.ts", [{ text: prefixText }], prefixText);
        const prefixResult = (await tsProvider.provideCompletionItems(
          prefixModel,
          { lineNumber: 4, column: 16 },
          { triggerKind: 0 },
          tokenStub,
        )) as { suggestions: ReadonlyArray<{ label: string | { label: string } }> };
        const prefixLabels = prefixResult.suggestions.map((s) =>
          typeof s.label === "string" ? s.label : s.label.label,
        );
        expect(prefixLabels).toContain("mixHex");
      } finally {
        stopBridge();
      }
    } finally {
      await Effect.runPromise(Scope.close(routeScope, Exit.void));
      await Effect.runPromise(live.stop());
      await env.dispose();
    }
  });

  test("GET /_editor/code/raw serves >2 MiB binary media outside public/assets/ with Range support and path/extension containment", async () => {
    const project = join(tempRoot, "raw-media-preview");
    makeProject(project);
    mkdirSync(join(project, "art/raw/audio/previews"), { recursive: true });
    const bigMp3 = new Uint8Array(MAX_CODE_FILE_BYTES + 128);
    bigMp3.fill(0x49, 0, 16);
    bigMp3[bigMp3.length - 1] = 0x7f;
    writeFileSync(join(project, "art/raw/audio/previews/large-track.mp3"), bigMp3);
    writeFileSync(join(project, "art/concept.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(project, ".secret.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    symlinkSync("../src/main.ts", join(project, "art/leak.png"));
    mkdirSync(join(project, ".hidden"), { recursive: true });
    symlinkSync("../art/concept.png", join(project, ".hidden/pic.png"));
    const outsideTarget = join(tempRoot, "outside-raw.png");
    writeFileSync(outsideTarget, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    symlinkSync(outsideTarget, join(project, "art/escape.png"));

    const env = await createEditorTestHost(project);
    const projectObj = await env.currentProject();
    const authoring = await loadAuthoring(projectObj);
    const live = await Effect.runPromise(serveSession(env.host, { port: 0, authoring }));
    const { origin } = new URL(live.url);
    const routeScope = await Effect.runPromise(Scope.make());
    try {
      await Effect.runPromise(
        mountCodeRoutes({ session: live }).pipe(
          Scope.provide(routeScope),
          Effect.provideService(ProjectServiceKey, env.host.project),
          Effect.provideService(ServerServiceKey, env.host.server),
        ),
      );

      // Control: /_editor/code/read rejects >2 MiB file with 413, whereas /_editor/code/raw serves it cleanly.
      const read413 = await fetch(`${origin}/_editor/code/read`, {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${live.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ file: "art/raw/audio/previews/large-track.mp3" }),
      });
      expect(read413.status).toBe(413);

      const rawAudioRes = await fetch(
        `${origin}/_editor/code/raw?file=${encodeURIComponent("art/raw/audio/previews/large-track.mp3")}`,
      );
      expect(rawAudioRes.status).toBe(200);
      expect(rawAudioRes.headers.get("content-type")).toBe("audio/mpeg");
      expect(rawAudioRes.headers.get("accept-ranges")).toBe("bytes");
      expect(new Uint8Array(await rawAudioRes.arrayBuffer()).byteLength).toBe(bigMp3.byteLength);

      const rangeRes = await fetch(
        `${origin}/_editor/code/raw?file=${encodeURIComponent("art/raw/audio/previews/large-track.mp3")}`,
        { headers: { Range: `bytes=0-15` } },
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-15/${bigMp3.byteLength}`);
      expect(new Uint8Array(await rangeRes.arrayBuffer())).toEqual(bigMp3.subarray(0, 16));

      // Non-media source files, dotfiles, path traversal, and escaping symlinks are forbidden (403).
      expect(
        (await fetch(`${origin}/_editor/code/raw?file=${encodeURIComponent("src/main.ts")}`))
          .status,
      ).toBe(403);
      expect(
        (await fetch(`${origin}/_editor/code/raw?file=${encodeURIComponent(".secret.png")}`))
          .status,
      ).toBe(403);
      expect(
        (await fetch(`${origin}/_editor/code/raw?file=${encodeURIComponent("../outside-raw.png")}`))
          .status,
      ).toBe(403);
      expect(
        (await fetch(`${origin}/_editor/code/raw?file=${encodeURIComponent("art/escape.png")}`))
          .status,
      ).toBe(403);
      expect(
        (await fetch(`${origin}/_editor/code/raw?file=${encodeURIComponent("art/leak.png")}`))
          .status,
      ).toBe(403);
      expect(
        (await fetch(`${origin}/_editor/code/raw?file=${encodeURIComponent(".hidden/pic.png")}`))
          .status,
      ).toBe(403);
      expect(
        (await fetch(`${origin}/_editor/code/raw?file=${encodeURIComponent("art/missing.mp3")}`))
          .status,
      ).toBe(404);
    } finally {
      await Effect.runPromise(Scope.close(routeScope, Exit.void));
      await Effect.runPromise(live.stop());
      await env.dispose();
    }
  });
});
