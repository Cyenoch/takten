import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  CodeComponentInfo,
  CodeDiagnostic,
  CodeLocation,
  CodeSymbol,
  ProjectLspOptions,
  TsCodeRefSnapshot,
} from "@takten/tools-host/lsp";
import { Effect } from "effect";

import { codeWsProtocols } from "./authGuard";
import { lspWebSocketProtocols, lspWebSocketUrl } from "./client/codeIntel";
import { LSP_WS_PROTOCOL, mountLspRoutes, lspWsProtocols, type LspMessage } from "./lspRoutes";
import { openEditor } from "./run";
import { createEditorTestHost } from "./testing";

setDefaultTimeout(90_000);

const EDITOR_FIXTURES = resolve(import.meta.dir, "../tests/fixtures");

function writeLampLspFixture(project: string): void {
  const write = (rel: string, text: string) => {
    const file = join(project, rel);
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, text);
  };
  write(
    "takten.json",
    JSON.stringify({ name: "lamp-lsp-fixture", startScene: "scenes/cellar.scene" }, null, 2) + "\n",
  );
  write("tsconfig.json", JSON.stringify({ extends: "./.takten/tsconfig.json" }, null, 2) + "\n");
  write("scenes/cellar.scene", JSON.stringify({ entities: {} }, null, 2) + "\n");
  mkdirSync(join(project, "assets"), { recursive: true });
  cpSync(join(EDITOR_FIXTURES, "lamp-lit.png"), join(project, "assets/lamp-lit.png"));
  write(
    "assets/idle.clip.json",
    JSON.stringify(
      {
        loop: "loop",
        length: 0.5,
        tracks: { "Transform2D.x": { keys: { "0": 0 } } },
      },
      null,
      2,
    ) + "\n",
  );
  write(
    "assets/hero.machine.json",
    JSON.stringify(
      {
        parameters: { speed: 0 },
        start: "idle",
        states: { idle: { clip: "idle.clip.json" } },
        transitions: {},
      },
      null,
      2,
    ) + "\n",
  );
  write(
    "src/components.ts",
    [
      'import { bool, defineComponent, f64, u32, u8 } from "@takten/ecs";', // 1
      ...Array.from({ length: 11 }, () => ""), // 2..12
      "export const StrikePhase = { none: 0, swing: 1, hits: 2, recover: 3 } as const;", // 13
      ...Array.from({ length: 12 }, () => ""), // 14..25
      "/** Whatever can be hit. */", // 26
      'export const Vital = defineComponent("Vital", {', // 27
      "  hp: u8(2),", // 28
      "  max: u8(2),", // 29
      "  light: f64(1),", // 30
      "  hitBy: u32(0),", // 31
      "});", // 32
      'export const Gate = defineComponent("Gate", { open: bool(false) });', // 33
      "",
    ].join("\n"),
  );
  write(
    "src/combat.ts",
    [
      'import type { World } from "@takten/ecs";',
      'import { Vital } from "./components";',
      "export function damage(world: World) { return world.query(Vital).count(); }",
      "",
    ].join("\n"),
  );
  write(
    "src/authoring.ts",
    [
      'import { animationKinds, authoring as animation } from "@takten/animation/authoring";',
      'import { DEFAULT_LAYERS } from "@takten/render";',
      'import { ComponentRegistry, defineAuthoring } from "@takten/scene";',
      'import { authoring as sprite } from "@takten/sprite/authoring";',
      'import { authoring as transform } from "@takten/transform/authoring";',
      'import { Gate, Vital } from "./components";',
      "export const registry = new ComponentRegistry({",
      "  names: { layer: DEFAULT_LAYERS.defs.map((l) => l.name) },",
      "}).use(",
      "  transform,",
      "  sprite,",
      "  animation,",
      "  defineAuthoring({ components: [[Vital], [Gate]] }),",
      ");",
      "export const dataKinds = animationKinds({ registry, events: [] });",
      "",
    ].join("\n"),
  );
  write(
    "src/main.ts",
    [
      'import { assetsPlugin } from "@takten/assets";',
      'import { createApp } from "@takten/core";',
      'import { Platform } from "@takten/platform";',
      'import { headlessRender } from "@takten/render";',
      'import { pixiRender } from "@takten/render-pixi";',
      'import { scenesPlugin } from "@takten/scene/runtime";',
      'import { spritePlugin } from "@takten/sprite";',
      'import { transformPlugin } from "@takten/transform";',
      'import { Effect } from "effect";',
      'import { damage } from "./combat";',
      "export const useDamage = damage;",
      "export const inputs = [];",
      'export const configure = Effect.fn("LspFixture.configure")(function* () {',
      "  const platform = yield* Platform;",
      "  return createApp()",
      "    .use(assetsPlugin)",
      "    .use(scenesPlugin)",
      "    .use(transformPlugin)",
      "    .use(spritePlugin)",
      '    .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender());',
      "});",
      "",
    ].join("\n"),
  );
}

function writeWfcLspFixture(project: string): void {
  mkdirSync(join(project, "assets"), { recursive: true });
  mkdirSync(join(project, "scenes"), { recursive: true });
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(
    join(project, "takten.json"),
    JSON.stringify({ name: "wfc-lsp-fixture", startScene: "scenes/crypt.scene" }, null, 2) + "\n",
  );
  writeFileSync(
    join(project, "tsconfig.json"),
    JSON.stringify({ extends: "./.takten/tsconfig.json" }, null, 2) + "\n",
  );
  for (const file of ["crypt.png", "crypt.tileset.json", "crypt.wfc.json", "crypt.tilemap.json"]) {
    cpSync(join(EDITOR_FIXTURES, "mapmaker", file), join(project, "assets", file));
  }
  cpSync(join(EDITOR_FIXTURES, "mapmaker/crypt.scene"), join(project, "scenes/crypt.scene"));
  writeFileSync(
    join(project, "src/authoring.ts"),
    `import { authoring as camera } from "@takten/camera/authoring";
import { wfcKind } from "@takten/procgen/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { authoring as render } from "@takten/render/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as tilemap, tilemapKind, tilesetKind } from "@takten/tilemap/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map((l) => l.name) },
}).use(transform, render, camera, tilemap);
export const dataKinds = [tilesetKind, tilemapKind, wfcKind];
`,
  );
  writeFileSync(
    join(project, "src/main.ts"),
    `import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { wfcPlugin } from "@takten/procgen/tilemap";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { tilemapPlugin } from "@takten/tilemap";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = Effect.fn("WfcLspFixture.configure")(function* () {
  const platform = yield* Platform;
  return createApp()
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(cameraPlugin)
    .use(spritePlugin)
    .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender())
    .use(tilemapPlugin({ files: platform }))
    .use(wfcPlugin({ files: platform }));
});
`,
  );
}

let tempDir: string;
beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "takten-editor-lsp-"));
});
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function waitUntil(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(25);
  }
}

/** Bounds concurrent LSP + editor host tests in this file so `--parallel=3` stays responsive. */
const HOST_LIMIT = 3;
let activeHosts = 0;
const hostWaiters: (() => void)[] = [];
async function withEditorHostPermit<T>(fn: () => Promise<T>): Promise<T> {
  if (activeHosts >= HOST_LIMIT) {
    await new Promise<void>((resolve) => hostWaiters.push(resolve));
  }
  activeHosts++;
  try {
    return await fn();
  } finally {
    activeHosts--;
    hostWaiters.shift()?.();
  }
}

test("editor LSP pushes live diagnostics on file edits, resolves cross-tsconfig symbols, and opens external editor at file:line:col", async () => {
  const project = join(tempDir, "lampwright");
  writeLampLspFixture(project);
  await Bun.write(
    join(project, "plugins/customRule.ts"),
    `export const CustomPluginComponent = "from-plugins-tsconfig";\n`,
  );
  await Bun.write(
    join(project, "plugins/tsconfig.json"),
    JSON.stringify({ extends: "../.takten/tsconfig.plugins.json" }, null, 2) + "\n",
  );
  const targetFile = join(project, "src/liveCheck.ts");
  await Bun.write(targetFile, `export const score: number = 10;\n`);

  const env = await createEditorTestHost(project);
  const { url: editorUrl, token, stop } = await openEditor(env.host, 0);
  const url = new URL(editorUrl);
  const headers = {
    Origin: url.origin,
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  let latestDiagnostics: readonly CodeDiagnostic[] | undefined;
  const socket = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/lsp`, {
    protocols: [...lspWsProtocols(token)],
    headers: { origin: url.origin },
  } as never);
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data as string) as LspMessage;
    if (Array.isArray(msg.diagnostics)) latestDiagnostics = msg.diagnostics;
  };

  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await fetch(`${url.origin}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as T;
  };

  try {
    await waitUntil(() => latestDiagnostics !== undefined);
    expect(latestDiagnostics).toEqual([]);

    // 1. Cross-tsconfig workspace symbol lookup (plugins/tsconfig.json).
    const { symbols } = await post<{ readonly symbols: readonly CodeSymbol[] }>(
      "/_editor/lsp/symbols",
      { query: "CustomPluginComponent" },
    );
    expect(
      symbols.some((s) => s.name === "CustomPluginComponent" && s.file === "plugins/customRule.ts"),
    ).toBe(true);

    // 2. Component definition, field hover TS types, and references.
    const vital = await post<CodeComponentInfo>("/_editor/lsp/component", { component: "Vital" });
    expect(vital.definition).toMatchObject({ file: "src/components.ts", line: 27 });
    expect(vital.fieldTypes["hp"]?.type).toContain("hp");

    const { locations } = await post<{ readonly locations: readonly CodeLocation[] }>(
      "/_editor/lsp/references",
      { component: "Vital" },
    );
    expect(locations.some((loc) => loc.file === "src/combat.ts")).toBe(true);

    // 3. Introduce a TS type error -> arrives in live diagnostics cleanly.
    const tBreak = performance.now();
    await Bun.write(targetFile, `export const score: number = "broken";\n`);
    await waitUntil(() => latestDiagnostics?.some((d) => d.file === "src/liveCheck.ts") === true);
    const appearMs = performance.now() - tBreak;
    const diag = latestDiagnostics!.find((d) => d.file === "src/liveCheck.ts")!;
    expect(diag.line).toBe(1);
    expect(diag.severity).toBe("error");
    expect(appearMs).toBeLessThan(10_000);

    // 4. Opening the diagnostic passes file:line:column to the external editor.
    const opened = join(project, "opened-place.txt");
    const fakeEditor = join(project, "zed");
    await Bun.write(fakeEditor, `#!/bin/sh\nprintf %s "$1" > "${opened}"\n`);
    chmodSync(fakeEditor, 0o755);
    const prevEditor = process.env["LAUNCH_EDITOR"];
    process.env["LAUNCH_EDITOR"] = fakeEditor;
    try {
      const res = await fetch(`${url.origin}/_editor/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ file: diag.file, line: diag.line, column: diag.column }),
      });
      expect(res.status).toBe(204);
      await waitUntil(() => Bun.file(opened).size > 0);
      expect(await Bun.file(opened).text()).toEndWith(
        `src/liveCheck.ts:${diag.line}:${diag.column}`,
      );
    } finally {
      if (prevEditor === undefined) delete process.env["LAUNCH_EDITOR"];
      else process.env["LAUNCH_EDITOR"] = prevEditor;
    }

    // 5. Fix the error -> disappears from diagnostics.
    await Bun.write(targetFile, `export const score: number = 10;\n`);
    await waitUntil(() => latestDiagnostics?.every((d) => d.file !== "src/liveCheck.ts") === true);
    expect(latestDiagnostics).toEqual([]);
  } finally {
    socket.close();
    await stop?.();
    await env.dispose();
  }
});

test.concurrent(
  "/_editor/lsp requires token authentication and rejects out-of-root file paths",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "auth-and-bounds");
      writeLampLspFixture(project);
      const outsideFile = join(tempDir, "outside.ts");
      await Bun.write(outsideFile, "export const secret = 42;\n");
      symlinkSync(outsideFile, join(project, "src/escapeLink.ts"));

      const env = await createEditorTestHost(project);
      await Effect.runPromise((await env.build()).ensureTypes());
      const token = "lsp-secret-token";
      const listening = await env.listen(0, "127.0.0.1");
      const origin = new URL(listening.url).origin;
      await env.mount(mountLspRoutes({ token, origin }));

      const wsUrl = (query = "") => `${origin.replace("http", "ws")}/_editor/lsp${query}`;
      const connectWs = (
        options: {
          readonly query?: string;
          readonly protocols?: readonly string[];
          readonly origin?: string;
        } = {},
      ) =>
        new Promise<{ opened: boolean; code: number | null; protocol: string }>((resolveWs) => {
          let opened = false;
          const ws = new WebSocket(wsUrl(options.query ?? ""), {
            ...(options.protocols ? { protocols: [...options.protocols] } : {}),
            headers: { origin: options.origin ?? origin },
          } as never);
          ws.onopen = () => {
            opened = true;
            const protocol = ws.protocol;
            ws.close();
            resolveWs({ opened, code: 1000, protocol });
          };
          ws.onerror = () => resolveWs({ opened, code: null, protocol: "" });
          ws.onclose = (ev) => {
            if (!opened) resolveWs({ opened, code: ev.code, protocol: "" });
          };
        });

      const post = (path: string, body: unknown) =>
        fetch(`${origin}${path}`, {
          method: "POST",
          headers: {
            Origin: origin,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });

      try {
        // Client WebSocket URL must NEVER contain the token.
        const clientUrl = lspWebSocketUrl(`${origin}/#secret`);
        expect(clientUrl.pathname).toBe("/_editor/lsp");
        expect(clientUrl.search).toBe("");
        expect(clientUrl.href).not.toContain(token);
        expect(lspWebSocketProtocols(token)).toEqual([LSP_WS_PROTOCOL, `token.${token}`]);

        // Missing credential, URL-query-only token, wrong token, reversed subprotocol order, or wrong origin must be rejected.
        expect((await connectWs()).opened).toBe(false);
        expect((await connectWs({ query: `?token=${token}` })).opened).toBe(false);
        expect((await connectWs({ protocols: lspWsProtocols("wrong") })).opened).toBe(false);
        expect((await connectWs({ protocols: [`token.${token}`, LSP_WS_PROTOCOL] })).opened).toBe(
          false,
        );
        expect(
          (await connectWs({ protocols: lspWsProtocols(token), origin: "http://evil.example" }))
            .opened,
        ).toBe(false);

        // Raw HTTP upgrade with reversed subprotocol order must return 403 and NEVER echo the credential.
        const lspUrl = new URL("/_editor/lsp", listening.url);
        const reversedHead = await new Promise<string>((resolveHead, rejectHead) => {
          const sock = createConnection(
            { host: lspUrl.hostname, port: Number(lspUrl.port) },
            () => {
              sock.write(
                [
                  `GET ${lspUrl.pathname} HTTP/1.1`,
                  `Host: ${lspUrl.host}`,
                  `Origin: ${origin}`,
                  `Upgrade: websocket`,
                  `Connection: Upgrade`,
                  `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==`,
                  `Sec-WebSocket-Version: 13`,
                  `Sec-WebSocket-Protocol: token.${token}, ${LSP_WS_PROTOCOL}`,
                  ``,
                  ``,
                ].join("\r\n"),
              );
            },
          );
          let head = "";
          sock.on("data", (chunk) => {
            head += chunk.toString("utf8");
            if (head.includes("\r\n\r\n")) {
              sock.destroy();
              resolveHead(head.slice(0, head.indexOf("\r\n\r\n")));
            }
          });
          sock.on("error", rejectHead);
        });
        expect(reversedHead.split("\r\n")[0]).toContain("403");
        expect(reversedHead.toLowerCase()).not.toContain("sec-websocket-protocol");
        expect(reversedHead).not.toContain(token);

        // Valid Origin + subprotocol succeeds and echoes only the protocol name (never the token).
        const good = await connectWs({ protocols: lspWsProtocols(token) });
        expect(good.opened).toBe(true);
        expect(good.protocol).toBe(LSP_WS_PROTOCOL);

        // Out-of-root traversal and symlink escape must be rejected with 400.
        for (const route of [
          "/_editor/lsp/definition",
          "/_editor/lsp/references",
          "/_editor/lsp/hover",
        ]) {
          const traversal = await post(route, { file: "../outside.ts", line: 1, column: 1 });
          expect(traversal.status).toBe(400);
          const symlinkEscape = await post(route, {
            file: "src/escapeLink.ts",
            line: 1,
            column: 1,
          });
          expect(symlinkEscape.status).toBe(400);
        }
      } finally {
        await env.dispose();
      }
    }),
);

test.concurrent(
  "lspRoutes starts non-blockingly and broadcasts unavailable status when tsc hangs",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "lsp-unavailable-route");
      writeLampLspFixture(project);
      const hangTsc = join(project, "hang-tsc.sh");
      await Bun.write(hangTsc, "#!/bin/sh\nexec sleep 30\n");
      chmodSync(hangTsc, 0o755);

      const env = await createEditorTestHost(project);
      const token = "hang-token";
      const listening = await env.listen(0, "127.0.0.1");
      const origin = new URL(listening.url).origin;

      const t0 = performance.now();
      await env.mount(
        mountLspRoutes({
          token,
          origin,
          lspOptions: {
            executable: hangTsc,
            responseDeadlineMs: 120,
            maxRestarts: 0,
            restartBaseDelayMs: 20,
          },
        }),
      );
      const startupMs = performance.now() - t0;
      expect(startupMs).toBeLessThan(3_000);

      const statuses: string[] = [];
      const ws = new WebSocket(`${origin.replace("http", "ws")}/_editor/lsp`, {
        protocols: [...lspWsProtocols(token)],
        headers: { origin },
      } as never);
      ws.onmessage = ({ data }) => {
        const msg = JSON.parse(data as string) as LspMessage;
        statuses.push(msg.status);
      };

      try {
        await waitUntil(() => statuses.includes("unavailable"), 10_000);
        expect(statuses).toContain("unavailable");
      } finally {
        ws.close();
        await env.dispose();
      }
    }),
);

test.concurrent(
  "adding or removing an asset regenerates .takten/assets.d.ts and clears stale TS diagnostics without editing TS files",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "lampwright-asset-sync");
      writeLampLspFixture(project);
      await Bun.write(
        join(project, "src/assetCheck.ts"),
        `import type { AssetPath } from "@takten/assets";\nexport const newSprite: AssetPath<"texture"> = "brand_new_icon.png";\n`,
      );

      const env = await createEditorTestHost(project);
      const { url: editorUrl, token, stop } = await openEditor(env.host, 0);
      const url = new URL(editorUrl);

      let latestDiagnostics: readonly CodeDiagnostic[] | undefined;
      const socket = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/lsp`, {
        protocols: [...lspWsProtocols(token)],
        headers: { origin: url.origin },
      } as never);
      socket.onmessage = ({ data }) => {
        const msg = JSON.parse(data as string) as LspMessage;
        if (Array.isArray(msg.diagnostics)) latestDiagnostics = msg.diagnostics;
      };

      // Minimal 1x1 PNG bytes.
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const newAsset = join(project, "assets/brand_new_icon.png");

      try {
        // Initially missing asset produces a TS error on src/assetCheck.ts.
        await waitUntil(
          () => latestDiagnostics?.some((d) => d.file === "src/assetCheck.ts") === true,
        );

        // Adding the PNG (without touching any .ts file) must regenerate .takten/assets.d.ts and clear the error.
        await Bun.write(newAsset, pngBytes);
        await waitUntil(
          () => latestDiagnostics?.every((d) => d.file !== "src/assetCheck.ts") === true,
        );
        expect(latestDiagnostics?.some((d) => d.file === "src/assetCheck.ts")).toBe(false);

        // Deleting the PNG must regenerate .takten/assets.d.ts and bring the TS error back.
        rmSync(newAsset);
        await waitUntil(
          () => latestDiagnostics?.some((d) => d.file === "src/assetCheck.ts") === true,
        );
        expect(latestDiagnostics?.some((d) => d.file === "src/assetCheck.ts")).toBe(true);
      } finally {
        socket.close();
        await stop?.();
        await env.dispose();
      }
    }),
);

test.concurrent(
  "a new TS file created after editor startup sees generated types without false TS2339 diagnostics",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "lampwright-new-file");
      writeLampLspFixture(project);

      const env = await createEditorTestHost(project);
      const { url: editorUrl, token, stop } = await openEditor(env.host, 0);
      const url = new URL(editorUrl);
      const headers = {
        Origin: url.origin,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

      let latestDiagnostics: readonly CodeDiagnostic[] | undefined;
      let latestStatus: string | undefined;
      const socket = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/lsp`, {
        protocols: [...lspWsProtocols(token)],
        headers: { origin: url.origin },
      } as never);
      socket.onmessage = ({ data }) => {
        const msg = JSON.parse(data as string) as LspMessage;
        if (Array.isArray(msg.diagnostics)) latestDiagnostics = msg.diagnostics;
        if (msg.status) latestStatus = msg.status;
      };

      try {
        await waitUntil(() => latestStatus === "ready" && latestDiagnostics !== undefined, 10_000);
        expect(latestDiagnostics).toEqual([]);

        // Create a brand-new file AFTER editor & LSP startup that uses generated keys from `.takten/assets.d.ts`,
        // `.takten/animation.d.ts`, and `@project/documents`.
        const newFile = join(project, "src/postStartProbe.ts");
        await Bun.write(
          newFile,
          [
            `import type { AssetPath, AssetPathMap } from "@takten/assets";`,
            `import type { MachineParameterMap } from "@takten/animation";`,
            `import { documents } from "@project/documents";`,
            ``,
            `export const probeTex: AssetPath<"texture"> = "lamp-lit.png";`,
            `export const readTexKey = (m: AssetPathMap) => m.texture;`,
            `export const readMachine = (m: MachineParameterMap) => m["hero.machine.json"].speed;`,
            `export const cellarDoc = documents["scenes/cellar.scene"];`,
            ``,
          ].join("\n"),
        );

        // Wait until the LSP has indexed the newly created file (verified via workspace symbols), then assert zero diagnostics.
        const deadline = Date.now() + 15_000;
        let indexed = false;
        while (Date.now() < deadline) {
          const res = await fetch(`${url.origin}/_editor/lsp/symbols`, {
            method: "POST",
            headers,
            body: JSON.stringify({ query: "probeTex" }),
          });
          if (res.status === 200) {
            const body = (await res.json()) as { readonly symbols: readonly CodeSymbol[] };
            if (
              body.symbols.some((s) => s.name === "probeTex" && s.file === "src/postStartProbe.ts")
            ) {
              indexed = true;
              break;
            }
          }
          await Bun.sleep(50);
        }
        expect(indexed).toBe(true);
        // Wait for follow-up watcher/LSP diagnostics to converge to zero, then verify no false TS2339 rebounds.
        await waitUntil(() => latestDiagnostics !== undefined && latestDiagnostics.length === 0);
        await Bun.sleep(150);
        expect(latestDiagnostics).toEqual([]);

        // Confirm real diagnostics still fire on that newly created file if an invalid generated key is used.
        await Bun.write(
          newFile,
          `import type { AssetPath } from "@takten/assets";\nexport const badTex: AssetPath<"texture"> = "does-not-exist.png";\n`,
        );
        await waitUntil(
          () => latestDiagnostics?.some((d) => d.file === "src/postStartProbe.ts") === true,
        );
        expect(latestDiagnostics?.some((d) => d.file === "src/postStartProbe.ts")).toBe(true);
      } finally {
        socket.close();
        await stop?.();
        await env.dispose();
      }
    }),
);

test.concurrent(
  "deleting .takten/documents.ts regenerates it, updates LSP, and does not loop on its own writes",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "lampwright-engine-regen");
      writeLampLspFixture(project);
      await Bun.write(
        join(project, "src/docsConsumer.ts"),
        `import { documents } from "@project/documents";\nexport const cellar = documents["scenes/cellar.scene"];\n`,
      );

      const env = await createEditorTestHost(project);
      const { url: editorUrl, token, stop } = await openEditor(env.host, 0);
      const url = new URL(editorUrl);

      let latestDiagnostics: readonly CodeDiagnostic[] | undefined;
      let latestStatus: string | undefined;
      const socket = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/lsp`, {
        protocols: [...lspWsProtocols(token)],
        headers: { origin: url.origin },
      } as never);
      socket.onmessage = ({ data }) => {
        const msg = JSON.parse(data as string) as LspMessage;
        if (Array.isArray(msg.diagnostics)) latestDiagnostics = msg.diagnostics;
        if (msg.status) latestStatus = msg.status;
      };

      const docsFile = join(project, ".takten/documents.ts");

      try {
        await waitUntil(() => latestStatus === "ready" && latestDiagnostics !== undefined, 10_000);
        expect(latestDiagnostics).toEqual([]);
        expect(existsSync(docsFile)).toBe(true);
        const goodBytes = readFileSync(docsFile, "utf8");

        // Delete the generated file externally -> generator reconciles and restores it with clean diagnostics.
        rmSync(docsFile);
        await waitUntil(
          () =>
            existsSync(docsFile) &&
            readFileSync(docsFile, "utf8") === goodBytes &&
            latestDiagnostics?.length === 0,
        );
        expect(readFileSync(docsFile, "utf8")).toBe(goodBytes);
        expect(latestDiagnostics).toEqual([]);

        // Confirm the generator's own write is a no-op on the next watcher event (no rewrite loop).
        const settledStats = statSync(docsFile, { bigint: true });
        await Bun.sleep(500);
        const afterSettleStats = statSync(docsFile, { bigint: true });
        expect(afterSettleStats.ino).toBe(settledStats.ino);
        expect(afterSettleStats.mtimeNs).toBe(settledStats.mtimeNs);
        expect(latestDiagnostics).toEqual([]);

        // Deleting the entire `.takten` directory also regenerates it cleanly without looping.
        rmSync(join(project, ".takten"), { recursive: true, force: true });
        await waitUntil(
          () =>
            existsSync(docsFile) &&
            readFileSync(docsFile, "utf8") === goodBytes &&
            latestDiagnostics?.length === 0,
        );
        expect(readFileSync(docsFile, "utf8")).toBe(goodBytes);
        expect(latestDiagnostics).toEqual([]);
      } finally {
        socket.close();
        await stop?.();
        await env.dispose();
      }
    }),
);

test.concurrent(
  "replacing a TS file with a same-named directory in one batch reports TS2307 in live diagnostics",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "lampwright-file-dir-swap");
      writeLampLspFixture(project);
      const swapPath = join(project, "src/reviewSwap.ts");
      await Bun.write(swapPath, `export const reviewVal = 1;\n`);
      await Bun.write(
        join(project, "src/useSwap.ts"),
        `import { reviewVal } from "./reviewSwap";\nexport const usedReviewVal = reviewVal;\n`,
      );

      const env = await createEditorTestHost(project);
      const { url: editorUrl, token, stop } = await openEditor(env.host, 0);
      const url = new URL(editorUrl);

      let latestDiagnostics: readonly CodeDiagnostic[] | undefined;
      let latestStatus: string | undefined;
      const socket = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/lsp`, {
        protocols: [...lspWsProtocols(token)],
        headers: { origin: url.origin },
      } as never);
      socket.onmessage = ({ data }) => {
        const msg = JSON.parse(data as string) as LspMessage;
        if (Array.isArray(msg.diagnostics)) latestDiagnostics = msg.diagnostics;
        if (msg.status) latestStatus = msg.status;
      };

      try {
        await waitUntil(() => latestStatus === "ready" && latestDiagnostics !== undefined, 10_000);
        expect(latestDiagnostics).toEqual([]);

        // Replace `src/reviewSwap.ts` file with a same-named directory containing `index.ts` in one batch.
        rmSync(swapPath);
        mkdirSync(swapPath);
        await Bun.write(join(swapPath, "index.ts"), `export const reviewVal = 2;\n`);

        await waitUntil(
          () =>
            latestDiagnostics?.some((d) => d.file === "src/useSwap.ts" && d.code === "TS2307") ===
            true,
        );
        expect(
          latestDiagnostics?.some((d) => d.file === "src/useSwap.ts" && d.code === "TS2307"),
        ).toBe(true);

        // Reverse: replace directory back with file in one batch -> diagnostics clear.
        rmSync(swapPath, { recursive: true });
        await Bun.write(swapPath, `export const reviewVal = 3;\n`);
        await waitUntil(
          () => latestDiagnostics?.every((d) => d.file !== "src/useSwap.ts") === true,
        );
        expect(latestDiagnostics).toEqual([]);
      } finally {
        socket.close();
        await stop?.();
        await env.dispose();
      }
    }),
);

test.concurrent(
  ".takten generator repairs same-size preserved-mtime edits and swapped .takten directory missing documents.ts",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "lampwright-engine-repair");
      writeLampLspFixture(project);
      await Bun.write(
        join(project, "src/docsRepairConsumer.ts"),
        `import { documents } from "@project/documents";\nexport const cellar = documents["scenes/cellar.scene"];\n`,
      );

      const env = await createEditorTestHost(project);
      const { url: editorUrl, token, stop } = await openEditor(env.host, 0);
      const url = new URL(editorUrl);

      let latestDiagnostics: readonly CodeDiagnostic[] | undefined;
      let latestStatus: string | undefined;
      const socket = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/lsp`, {
        protocols: [...lspWsProtocols(token)],
        headers: { origin: url.origin },
      } as never);
      socket.onmessage = ({ data }) => {
        const msg = JSON.parse(data as string) as LspMessage;
        if (Array.isArray(msg.diagnostics)) latestDiagnostics = msg.diagnostics;
        if (msg.status) latestStatus = msg.status;
      };

      const engineDir = join(project, ".takten");
      const docsFile = join(engineDir, "documents.ts");

      try {
        await waitUntil(() => latestStatus === "ready" && latestDiagnostics !== undefined, 10_000);
        expect(latestDiagnostics).toEqual([]);
        const goodBytes = readFileSync(docsFile, "utf8");

        // 1. Same-size edit with preserved mtime: bytes differ, size and mtime match original!
        const origStats = statSync(docsFile);
        const corrupted = "x".repeat(Buffer.byteLength(goodBytes, "utf8"));
        writeFileSync(docsFile, corrupted);
        utimesSync(docsFile, origStats.atime, origStats.mtime);

        await waitUntil(
          () =>
            existsSync(docsFile) &&
            readFileSync(docsFile, "utf8") === goodBytes &&
            latestDiagnostics?.length === 0,
        );
        expect(readFileSync(docsFile, "utf8")).toBe(goodBytes);
        expect(latestDiagnostics).toEqual([]);

        // Confirm no rewrite loop after repair.
        const stableStats = statSync(docsFile, { bigint: true });
        await Bun.sleep(400);
        const afterStats = statSync(docsFile, { bigint: true });
        expect(afterStats.ino).toBe(stableStats.ino);
        expect(afterStats.mtimeNs).toBe(stableStats.mtimeNs);

        // 2. Swap `.takten` with a directory that is missing `documents.ts`.
        const replacement = join(tempDir, "replacement-engine-dir");
        cpSync(engineDir, replacement, { recursive: true });
        rmSync(join(replacement, "documents.ts"));
        const displaced = join(tempDir, "displaced-engine-dir");
        renameSync(engineDir, displaced);
        renameSync(replacement, engineDir);

        await waitUntil(
          () =>
            existsSync(docsFile) &&
            readFileSync(docsFile, "utf8") === goodBytes &&
            latestDiagnostics?.length === 0,
        );
        expect(readFileSync(docsFile, "utf8")).toBe(goodBytes);
        expect(latestDiagnostics).toEqual([]);

        // 3. Atomic rename-over of `.takten/documents.ts` with foreign bytes is also repaired immediately.
        const foreign = join(tempDir, "foreign-documents.ts");
        writeFileSync(foreign, "export const documents = { broken: true };\n");
        renameSync(foreign, docsFile);
        await waitUntil(
          () =>
            existsSync(docsFile) &&
            readFileSync(docsFile, "utf8") === goodBytes &&
            latestDiagnostics?.length === 0,
        );
        expect(readFileSync(docsFile, "utf8")).toBe(goodBytes);
        expect(latestDiagnostics).toEqual([]);
      } finally {
        socket.close();
        await stop?.();
        await env.dispose();
      }
    }),
);

test.concurrent(
  "a concurrent writer producing exact .takten/assets.d.ts bytes still notifies the LSP",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "lampwright-concurrent-engine-write");
      writeLampLspFixture(project);
      await Bun.write(
        join(project, "src/concurrentAssetCheck.ts"),
        `import type { AssetPath } from "@takten/assets";\nexport const concurrentSprite: AssetPath<"texture"> = "concurrent_icon.png";\n`,
      );

      const env = await createEditorTestHost(project);
      const { url: editorUrl, token, stop } = await openEditor(env.host, 0);
      const url = new URL(editorUrl);

      let latestDiagnostics: readonly CodeDiagnostic[] | undefined;
      let latestStatus: string | undefined;
      const socket = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/lsp`, {
        protocols: [...lspWsProtocols(token)],
        headers: { origin: url.origin },
      } as never);
      socket.onmessage = ({ data }) => {
        const msg = JSON.parse(data as string) as LspMessage;
        if (Array.isArray(msg.diagnostics)) latestDiagnostics = msg.diagnostics;
        if (msg.status) latestStatus = msg.status;
      };

      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );

      try {
        await waitUntil(
          () =>
            latestStatus === "ready" &&
            latestDiagnostics?.some((d) => d.file === "src/concurrentAssetCheck.ts") === true,
          10_000,
        );

        // Simulate another writer (e.g. `takten check`) adding the PNG AND writing the exact matching
        // `.takten/assets.d.ts` before the editor's watcher runs `ensureTypes()` (which then writes nothing).
        const assetsDtsPath = join(project, ".takten/assets.d.ts");
        const prevAssetsDts = readFileSync(assetsDtsPath, "utf8");
        await Bun.write(join(project, "assets/concurrent_icon.png"), pngBytes);
        // Insert `"concurrent_icon.png"` in sorted order matching `assetTypes()`.
        const textureEntries = [...prevAssetsDts.matchAll(/\| ("[^"]+\.png")/g)].map((m) => m[1]!);
        const nextEntries = [...textureEntries, '"concurrent_icon.png"'].sort();
        const prevBlock = textureEntries.map((entry) => `      | ${entry}`).join("\n");
        const nextBlock = nextEntries.map((entry) => `      | ${entry}`).join("\n");
        const exactNextDts = prevAssetsDts.replace(prevBlock, nextBlock);
        expect(exactNextDts).not.toBe(prevAssetsDts);
        writeFileSync(assetsDtsPath, exactNextDts);

        // Confirm `ensureTypes()` truly sees zero diff on disk (so only the observed `.takten` change exists).
        // Even so, the editor MUST forward the observed `.takten/assets.d.ts` change to the LSP so the error clears.
        await waitUntil(
          () => latestDiagnostics?.every((d) => d.file !== "src/concurrentAssetCheck.ts") === true,
        );
        expect(latestDiagnostics?.some((d) => d.file === "src/concurrentAssetCheck.ts")).toBe(
          false,
        );
      } finally {
        socket.close();
        await stop?.();
        await env.dispose();
      }
    }),
);

test.concurrent(
  "content-only asset edits publish updated bytes without rewriting .takten outputs, while asset additions/deletions update declarations only",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "lampwright-routed-typegen");
      writeLampLspFixture(project);

      const env = await createEditorTestHost(project);
      const { url: editorUrl, token, stop } = await openEditor(env.host, 0);
      const url = new URL(editorUrl);
      const { client, close: closeSession } = await env.openSession();

      let latestStatus: string | undefined;
      const socket = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/lsp`, {
        protocols: [...lspWsProtocols(token)],
        headers: { origin: url.origin },
      } as never);
      socket.onmessage = ({ data }) => {
        const msg = JSON.parse(data as string) as LspMessage;
        if (msg.status) latestStatus = msg.status;
      };

      let assetBroadcasts = 0;
      const stopSubscribe = client.subscribe(() => {
        assetBroadcasts++;
      });

      try {
        await waitUntil(() => latestStatus === "ready", 10_000);

        const snapshotEngineVersions = () => ({
          assetsDts: statSync(join(project, ".takten/assets.d.ts"), { bigint: true }),
          documentsTs: statSync(join(project, ".takten/documents.ts"), { bigint: true }),
          prefabsTs: statSync(join(project, ".takten/prefabs.ts"), { bigint: true }),
          tsconfigJson: statSync(join(project, ".takten/tsconfig.json"), { bigint: true }),
        });
        const beforeContentEdit = snapshotEngineVersions();
        assetBroadcasts = 0;

        // 1. Content-only change to an existing PNG asset: wait until the new bytes are published and served,
        // then verify that `.takten/` outputs were not rewritten.
        const existingPng = join(project, "assets/lamp-lit.png");
        const origBytes = readFileSync(existingPng);
        const modifiedBytes = Buffer.concat([origBytes, Buffer.from([0, 0, 0, 0])]);
        writeFileSync(existingPng, modifiedBytes);
        await waitUntil(() => assetBroadcasts > 0);
        const servedBytes = Buffer.from(
          await (await fetch(`${url.origin}/assets/lamp-lit.png`)).arrayBuffer(),
        );
        expect(servedBytes.equals(modifiedBytes)).toBe(true);

        const afterContentEdit = snapshotEngineVersions();
        expect(afterContentEdit.assetsDts.ino).toBe(beforeContentEdit.assetsDts.ino);
        expect(afterContentEdit.assetsDts.mtimeNs).toBe(beforeContentEdit.assetsDts.mtimeNs);
        expect(afterContentEdit.documentsTs.mtimeNs).toBe(beforeContentEdit.documentsTs.mtimeNs);
        expect(afterContentEdit.prefabsTs.mtimeNs).toBe(beforeContentEdit.prefabsTs.mtimeNs);
        expect(afterContentEdit.tsconfigJson.mtimeNs).toBe(beforeContentEdit.tsconfigJson.mtimeNs);

        // 2. Adding a new PNG asset updates `.takten/assets.d.ts` while unrelated `.takten/` outputs stay untouched.
        const addedPng = join(project, "assets/routed_new.png");
        writeFileSync(addedPng, origBytes);
        await waitUntil(() =>
          readFileSync(join(project, ".takten/assets.d.ts"), "utf8").includes("routed_new.png"),
        );
        const afterAdd = snapshotEngineVersions();
        expect(afterAdd.documentsTs.mtimeNs).toBe(beforeContentEdit.documentsTs.mtimeNs);
        expect(afterAdd.prefabsTs.mtimeNs).toBe(beforeContentEdit.prefabsTs.mtimeNs);
        expect(afterAdd.tsconfigJson.mtimeNs).toBe(beforeContentEdit.tsconfigJson.mtimeNs);

        // 3. Removing that PNG asset removes it from `.takten/assets.d.ts` while unrelated outputs stay untouched.
        rmSync(addedPng);
        await waitUntil(
          () =>
            !readFileSync(join(project, ".takten/assets.d.ts"), "utf8").includes("routed_new.png"),
        );
        const afterDelete = snapshotEngineVersions();
        expect(afterDelete.documentsTs.mtimeNs).toBe(beforeContentEdit.documentsTs.mtimeNs);
        expect(afterDelete.prefabsTs.mtimeNs).toBe(beforeContentEdit.prefabsTs.mtimeNs);
        expect(afterDelete.tsconfigJson.mtimeNs).toBe(beforeContentEdit.tsconfigJson.mtimeNs);
      } finally {
        stopSubscribe();
        closeSession();
        socket.close();
        await stop?.();
        await env.dispose();
      }
    }),
);

test.concurrent(
  "observed .takten disk changes still forward to the LSP when the same batch fails project refresh, while reporting the error",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "lampwright-observed-engine-on-refresh-failure");
      writeLampLspFixture(project);
      await Bun.write(
        join(project, "src/batchRefreshFailCheck.ts"),
        `import type { AssetPath } from "@takten/assets";\nexport const batchSprite: AssetPath<"texture"> = "batch_icon.png";\n`,
      );

      const env = await createEditorTestHost(project);
      const { url: editorUrl, token, stop } = await openEditor(env.host, 0);
      const url = new URL(editorUrl);

      let latestDiagnostics: readonly CodeDiagnostic[] | undefined;
      let latestStatus: string | undefined;
      const lspSocket = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/lsp`, {
        protocols: [...lspWsProtocols(token)],
        headers: { origin: url.origin },
      } as never);
      lspSocket.onmessage = ({ data }) => {
        const msg = JSON.parse(data as string) as LspMessage;
        if (Array.isArray(msg.diagnostics)) latestDiagnostics = msg.diagnostics;
        if (msg.status) latestStatus = msg.status;
      };

      const reportedBuildErrors: string[] = [];
      const codeSocket = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/code`, {
        protocols: [...codeWsProtocols(token)],
        headers: { origin: url.origin },
      } as never);
      codeSocket.onmessage = ({ data }) => {
        const msg = JSON.parse(data as string) as { readonly error?: string | null };
        if (typeof msg === "object" && msg !== null && typeof msg.error === "string") {
          reportedBuildErrors.push(msg.error);
        }
      };

      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );

      try {
        await waitUntil(
          () =>
            latestStatus === "ready" &&
            latestDiagnostics?.some((d) => d.file === "src/batchRefreshFailCheck.ts") === true,
          10_000,
        );

        // In one batch: externally update `.takten/assets.d.ts` (and add the PNG) AND write invalid JSON to `takten.json`
        // so `ctx.project.refresh()` throws before any generator can run.
        const assetsDtsPath = join(project, ".takten/assets.d.ts");
        const prevAssetsDts = readFileSync(assetsDtsPath, "utf8");
        const textureEntries = [...prevAssetsDts.matchAll(/\| ("[^"]+\.png")/g)].map((m) => m[1]!);
        const nextEntries = [...textureEntries, '"batch_icon.png"'].sort();
        const prevBlock = textureEntries.map((entry) => `      | ${entry}`).join("\n");
        const nextBlock = nextEntries.map((entry) => `      | ${entry}`).join("\n");
        const exactNextDts = prevAssetsDts.replace(prevBlock, nextBlock);
        expect(exactNextDts).not.toBe(prevAssetsDts);

        writeFileSync(join(project, "assets/batch_icon.png"), pngBytes);
        writeFileSync(assetsDtsPath, exactNextDts);
        writeFileSync(join(project, "takten.json"), `{"name": "lampwright", `);

        // Both contracts must hold: the refresh failure is reported explicitly, AND the observed `.takten/assets.d.ts`
        // change still reaches `tsc --lsp` so `src/batchRefreshFailCheck.ts`'s error clears!
        await waitUntil(
          () =>
            reportedBuildErrors.length > 0 &&
            latestDiagnostics?.every((d) => d.file !== "src/batchRefreshFailCheck.ts") === true,
        );
        expect(reportedBuildErrors[0]).toContain("takten.json");
        expect(latestDiagnostics?.some((d) => d.file === "src/batchRefreshFailCheck.ts")).toBe(
          false,
        );
      } finally {
        codeSocket.close();
        lspSocket.close();
        await stop?.();
        await env.dispose();
      }
    }),
);

test.concurrent(
  "in-place WAV replacement and Mapmaker WFC document edits both update their .takten outputs and live LSP diagnostics",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "mapmaker-audio-wfc-live");
      writeWfcLspFixture(project);

      const wavTone = (seconds: number): Uint8Array => {
        const rate = 8_000;
        const samples = Math.round(rate * seconds);
        const data = samples * 2;
        const buf = Buffer.alloc(44 + data);
        buf.write("RIFF", 0);
        buf.writeUInt32LE(36 + data, 4);
        buf.write("WAVEfmt ", 8);
        buf.writeUInt32LE(16, 16);
        buf.writeUInt16LE(1, 20);
        buf.writeUInt16LE(1, 22);
        buf.writeUInt32LE(rate, 24);
        buf.writeUInt32LE(rate * 2, 28);
        buf.writeUInt16LE(2, 32);
        buf.writeUInt16LE(16, 34);
        buf.write("data", 36);
        buf.writeUInt32LE(data, 40);
        for (let i = 0; i < samples; i++) {
          buf.writeInt16LE(
            Math.round(0.5 * Math.sin((2 * Math.PI * 440 * i) / rate) * 32_767),
            44 + i * 2,
          );
        }
        return new Uint8Array(buf);
      };

      const engineJson = JSON.parse(readFileSync(join(project, "takten.json"), "utf8")) as Record<
        string,
        unknown
      >;
      writeFileSync(
        join(project, "takten.json"),
        JSON.stringify({ ...engineJson, plugins: [{ use: "@takten/media/audio" }] }, null, 2) +
          "\n",
      );
      writeFileSync(join(project, "assets/hit.wav"), wavTone(0.5));
      writeFileSync(
        join(project, "src/wfcCheck.ts"),
        `import type { WfcNameMap } from "@takten/procgen/tilemap";\nexport const checkTile: WfcNameMap["crypt.wfc.json"] = "altar";\n`,
      );

      const env = await createEditorTestHost(project);
      const { url: editorUrl, token, stop } = await openEditor(env.host, 0);
      const url = new URL(editorUrl);

      let latestDiagnostics: readonly CodeDiagnostic[] | undefined;
      let latestStatus: string | undefined;
      const socket = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/lsp`, {
        protocols: [...lspWsProtocols(token)],
        headers: { origin: url.origin },
      } as never);
      socket.onmessage = ({ data }) => {
        const msg = JSON.parse(data as string) as LspMessage;
        if (Array.isArray(msg.diagnostics)) latestDiagnostics = msg.diagnostics;
        if (msg.status) latestStatus = msg.status;
      };

      try {
        await waitUntil(
          () =>
            latestStatus === "ready" &&
            latestDiagnostics?.some((d) => d.file === "src/wfcCheck.ts") === true,
          10_000,
        );
        expect(readFileSync(join(project, ".takten/sounds.ts"), "utf8")).toContain(
          '"duration": 0.5',
        );

        // 1. Overwrite `assets/hit.wav` in-place with a 1.0s WAV -> `.takten/sounds.ts` updates.
        writeFileSync(join(project, "assets/hit.wav"), wavTone(1));
        await waitUntil(() =>
          readFileSync(join(project, ".takten/sounds.ts"), "utf8").includes('"duration": 1'),
        );
        expect(readFileSync(join(project, ".takten/sounds.ts"), "utf8")).toContain('"duration": 1');

        // 2. Edit `assets/crypt.wfc.json` to add tile `"altar"` -> `.takten/wfc.d.ts` updates and `src/wfcCheck.ts` diagnostic clears.
        const wfcPath = join(project, "assets/crypt.wfc.json");
        const wfcJson = JSON.parse(readFileSync(wfcPath, "utf8")) as {
          names: Record<string, string>;
          rules?: unknown[];
        };
        const firstTile = Object.values(wfcJson.names)[0]!;
        wfcJson.names = { ...wfcJson.names, altar: firstTile };
        writeFileSync(wfcPath, JSON.stringify(wfcJson, null, 2) + "\n");

        await waitUntil(
          () =>
            readFileSync(join(project, ".takten/wfc.d.ts"), "utf8").includes('"altar"') &&
            latestDiagnostics?.every((d) => d.file !== "src/wfcCheck.ts") === true,
        );
        expect(readFileSync(join(project, ".takten/wfc.d.ts"), "utf8")).toContain('"altar"');
        expect(latestDiagnostics?.some((d) => d.file === "src/wfcCheck.ts")).toBe(false);
      } finally {
        socket.close();
        await stop?.();
        await env.dispose();
      }
    }),
);

test.concurrent(
  "a request that its client abandons cancels its lookup, and the compiler releases the snapshot",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "abandoned-request");
      writeLampLspFixture(project);

      let stall = true;
      const stalled = Promise.withResolvers<void>();
      const released = Promise.withResolvers<"released">();
      // Makes a lookup hang after it took its snapshot, while `stall` says so, and tells when that snapshot is released.
      const loadTsApi: NonNullable<ProjectLspOptions["loadTsApi"]> = async () => {
        const [realAsync, realAst] = await Promise.all([
          import("typescript/async"),
          import("typescript/ast"),
        ]);
        const API = {
          ...realAsync.API,
          fromLSPConnection: async (opts: { readonly pipe: string }) => {
            const api = await realAsync.API.fromLSPConnection(opts);
            const getSnapshot = api.getCurrentLanguageServerSnapshot.bind(api);
            api.getCurrentLanguageServerSnapshot = (async (
              ...args: Parameters<typeof getSnapshot>
            ) => {
              const snapshot = await getSnapshot(...args);
              if (!stall) return snapshot;
              const dispose = snapshot.dispose.bind(snapshot);
              snapshot.dispose = async () => {
                await dispose();
                released.resolve("released");
              };
              snapshot.getProjects = () => {
                stalled.resolve();
                // The lookup reads the projects synchronously, so it hangs on the first thing it awaits from them.
                return [
                  { program: { getSourceFileNames: () => new Promise<never>(() => {}) } },
                ] as never;
              };
              return snapshot;
            }) as typeof api.getCurrentLanguageServerSnapshot;
            return api;
          },
        };
        return { async: { ...realAsync, API } as typeof realAsync, ast: realAst };
      };

      const env = await createEditorTestHost(project);
      await Effect.runPromise((await env.build()).ensureTypes());
      const token = "abandoned-request-token";
      const listening = await env.listen(0, "127.0.0.1");
      const origin = new URL(listening.url).origin;
      await env.mount(mountLspRoutes({ token, origin, lspOptions: { loadTsApi } }));
      const lookup = (signal?: AbortSignal) =>
        fetch(`${origin}/_editor/lsp/component`, {
          method: "POST",
          headers: {
            Origin: origin,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ component: "Vital" }),
          ...(signal ? { signal } : {}),
        });

      try {
        const client = new AbortController();
        const abandoned = lookup(client.signal).then(
          () => "answered" as const,
          () => "abandoned" as const,
        );
        await stalled.promise;
        client.abort();
        expect(await abandoned).toBe("abandoned");
        expect(
          await Promise.race([released.promise, Bun.sleep(10_000).then(() => "kept" as const)]),
        ).toBe("released");

        // The service goes on to answer.
        stall = false;
        const next = await lookup();
        expect(next.status).toBe(200);
        expect(((await next.json()) as CodeComponentInfo).definition).toMatchObject({
          file: "src/components.ts",
          line: 27,
        });
      } finally {
        await env.dispose();
      }
    }),
);

test.concurrent(
  "POST /api/content/references/resync enforces auth, triggers idempotent rescan, and fails explicitly when LSP is unavailable",
  () =>
    withEditorHostPermit(async () => {
      const project = join(tempDir, "resync-route");
      writeLampLspFixture(project);

      const env = await createEditorTestHost(project);
      await Effect.runPromise((await env.build()).ensureTypes());
      const token = "resync-token";
      const listening = await env.listen(0, "127.0.0.1");
      const origin = new URL(listening.url).origin;
      await env.mount(mountLspRoutes({ token, origin }));

      try {
        // Rejects unauthenticated or wrong-method requests
        const badMethod = await fetch(`${origin}/api/content/references/resync`, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(badMethod.status).toBe(405);

        const noToken = await fetch(`${origin}/api/content/references/resync`, {
          method: "POST",
          headers: { Origin: origin, "Content-Type": "application/json" },
          body: "{}",
        });
        expect(noToken.status).toBe(403);
        expect(noToken.headers.get("cache-control")).toBe("no-store");

        const badOrigin = await fetch(`${origin}/api/content/references/resync`, {
          method: "POST",
          headers: {
            Origin: "http://evil.example",
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        expect(badOrigin.status).toBe(403);
        expect(badOrigin.headers.get("cache-control")).toBe("no-store");

        const excessField = await fetch(`${origin}/api/content/references/resync`, {
          method: "POST",
          headers: {
            Origin: origin,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ extra: true }),
        });
        expect(excessField.status).toBe(400);
        expect(excessField.headers.get("cache-control")).toBe("no-store");

        // Valid authenticated POST triggers a real rescan and is idempotent across repeated calls
        const res1 = await fetch(`${origin}/api/content/references/resync`, {
          method: "POST",
          headers: {
            Origin: origin,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        expect(res1.status).toBe(200);
        expect(res1.headers.get("cache-control")).toBe("no-store");
        const snap1 = (await res1.json()) as TsCodeRefSnapshot;
        expect(snap1.status === "complete" || snap1.status === "unknown-code").toBe(true);
        expect(typeof snap1.revision).toBe("number");

        const res2 = await fetch(`${origin}/api/content/references/resync`, {
          method: "POST",
          headers: {
            Origin: origin,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        expect(res2.status).toBe(200);
        const snap2 = (await res2.json()) as TsCodeRefSnapshot;
        expect(snap2.status).toBe(snap1.status);
      } finally {
        await env.dispose();
      }

      // Unavailable LSP returns 503 explicitly instead of pretending success
      const brokenEnv = await createEditorTestHost(project);
      const brokenListening = await brokenEnv.listen(0, "127.0.0.1");
      const brokenOrigin = new URL(brokenListening.url).origin;
      await brokenEnv.mount(
        mountLspRoutes({
          token,
          origin: brokenOrigin,
          lspOptions: { executable: join(tempDir, "missing-tsc-binary"), maxRestarts: 0 },
        }),
      );
      try {
        const failed = await fetch(`${brokenOrigin}/api/content/references/resync`, {
          method: "POST",
          headers: {
            Origin: brokenOrigin,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        expect(failed.status).toBe(503);
        expect(failed.headers.get("cache-control")).toBe("no-store");
        const failedBody = await failed.text();
        expect(failedBody.length).toBeGreaterThan(0);
        expect(failedBody).not.toContain("\n    at ");
        expect(failedBody).not.toContain("packages/tools/");
        expect(failedBody).not.toContain(tempDir);
      } finally {
        await brokenEnv.dispose();
      }
    }),
);
