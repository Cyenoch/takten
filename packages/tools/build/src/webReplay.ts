import { dirname } from "node:path";
import { ReplayError, type ReplayErrorCode } from "@takten/replay";
import { openWebView, type Project, type ToolHost } from "@takten/tools-host";
import { Effect } from "effect";

import { looseAssets, toUrl } from "./assets";
import { bundleCode, webReplayEntry } from "./bundle";
import { hashCode } from "./codeHash";
import { withFiles } from "./generatedFiles";
import { looseFiles } from "./headless";
import { resolveBuildServices, type BuildServices } from "./services";
import { withUrls } from "./web";

type WebReplayPayload =
  | { readonly ok: true; readonly diverged: boolean; readonly summary: string }
  | { readonly ok: false; readonly error: string; readonly code?: ReplayErrorCode };

/** True when `project` has `.web.{ts,tsx}` platform override files alongside its source tree. */
export function hasWebPlatformOverrides(project: Project): boolean {
  const sourceDir = dirname(project.entry);
  for (const _ of new Bun.Glob("**/*.web.{ts,tsx}").scanSync({ cwd: sourceDir })) {
    return true;
  }
  return false;
}

/** Inspects JSON `.takten-repro` metadata without throwing on binary recordings. */
export function reproPlatformTarget(bytes: Uint8Array): string | null {
  let i = 0;
  while (
    i < bytes.length &&
    (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)
  ) {
    i++;
  }
  if (bytes[i] !== 0x7b) return null; // '{'
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      readonly kind?: unknown;
      readonly environment?: { readonly platformTarget?: unknown };
    };
    if (parsed.kind !== "takten-repro") return null;
    return typeof parsed.environment?.platformTarget === "string"
      ? parsed.environment.platformTarget
      : null;
  } catch {
    return null;
  }
}

/**
 * Replays a recording in headless Chrome against the project's `"web-dev"` bundle when headless
 * builds diverge by layout due to `.web.ts` / Editor Play target differences.
 */
export function replayWeb(
  host: ToolHost | BuildServices,
  bytes: Uint8Array,
  scene?: string,
): Effect.Effect<{ readonly diverged: boolean; readonly summary: string }, unknown> {
  return Effect.gen(function* () {
    const {
      project: projectService,
      assets: assetsService,
      build,
    } = yield* resolveBuildServices(host);
    const project = yield* projectService.current;
    const documents = yield* build.generate();
    const assets = build.files.publish(
      looseAssets(project, (path) => `assets/${path}`),
      (path) => `code/${path}`,
    );
    const code = yield* Effect.tryPromise({
      try: () => hashCode(project, new Map(), documents.modules),
      catch: (cause) => cause,
    });
    const hashes = {
      contentHash: documents.contentHashFrom(project.config.startScene, scene),
      codeHash: code.hash,
    };
    const locate = (path: string) => `code/${toUrl(path)}`;
    const bundleWithAssets = (published: typeof assets) =>
      bundleCode(
        project,
        "web-dev",
        webReplayEntry(project, withUrls(published), { hashes, scene }),
        {
          files: code.files,
          modules: documents.modules,
          splitting: false,
        },
      );
    const first = yield* Effect.tryPromise({
      try: () => bundleWithAssets(assets),
      catch: (cause) => cause,
    });
    const bundle =
      first.wasm.size === 0
        ? first
        : yield* Effect.tryPromise({
            try: () => bundleWithAssets(withFiles(assets, first.wasm.keys(), locate)),
            catch: (cause) => cause,
          });
    const generated = yield* build.files.contents({
      project,
      target: "dev",
      modules: bundle.modules,
    });
    const readFile = looseFiles(
      { assets: assetsService, generated },
      project,
      bundle,
      documents.compiled,
    );
    const entryName = bundle.entry.path.replace(/^\.\//, "");
    const codeBlobs = new Map<string, Blob>([
      ...bundle.files.map((file): [string, Blob] => [file.path.replace(/^\.\//, ""), file]),
      ...[...bundle.wasm].map(([path, file]): [string, Blob] => [path, Bun.file(file)]),
      ...[...generated].map(([path, text]): [string, Blob] => [path, new Blob([text])]),
    ]);
    const html = `<!doctype html>
<html>
  <head><meta charset="utf-8" /></head>
  <body>
    <div id="game" style="width:100vw;height:100vh"></div>
    <script type="module" src="/boot.js"></script>
  </body>
</html>`;
    const bootJs = `import(${JSON.stringify(`/code/${entryName}`)})
  .catch((error) =>
    fetch("/_replay/result", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ok: false,
        error: error && error.stack ? error.stack : String(error),
      }),
    }),
  );`;

    return yield* Effect.tryPromise({
      try: async () => {
        let resolveResult!: (value: {
          readonly diverged: boolean;
          readonly summary: string;
        }) => void;
        let rejectResult!: (reason: unknown) => void;
        const settled = new Promise<{ readonly diverged: boolean; readonly summary: string }>(
          (resolve, reject) => {
            resolveResult = resolve;
            rejectResult = reject;
          },
        );
        settled.catch(() => {});
        const timer = setTimeout(() => {
          rejectResult(new Error("[replay] headless browser replay timed out after 60000ms"));
        }, 60_000);

        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          development: process.env.NODE_ENV !== "production",
          async fetch(request) {
            const url = new URL(request.url);
            const path = url.pathname;
            if (path === "/") {
              return new Response(html, {
                headers: {
                  "Content-Type": "text/html; charset=utf-8",
                  "Cache-Control": "no-store",
                },
              });
            }
            if (path === "/boot.js") {
              return new Response(bootJs, {
                headers: {
                  "Content-Type": "text/javascript; charset=utf-8",
                  "Cache-Control": "no-store",
                },
              });
            }
            if (path === "/_replay/recording") {
              const body =
                bytes.buffer instanceof ArrayBuffer
                  ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                  : new Uint8Array(bytes);
              return new Response(body, {
                headers: {
                  "Content-Type": "application/octet-stream",
                  "Cache-Control": "no-store",
                },
              });
            }
            if (path === "/_replay/result" && request.method === "POST") {
              try {
                const payload = (await request.json()) as WebReplayPayload;
                if (payload.ok) {
                  resolveResult({ diverged: payload.diverged, summary: payload.summary });
                } else if (payload.code) {
                  const stripped = payload.error.replace(/^\[replay:[A-Z_]+\]\s*/, "");
                  rejectResult(new ReplayError(payload.code, stripped));
                } else {
                  rejectResult(new Error(payload.error));
                }
              } catch (cause) {
                rejectResult(cause);
              }
              return Response.json({ ok: true });
            }
            if (path.startsWith("/code/")) {
              const name = decodeURIComponent(path.slice("/code/".length));
              const blob = codeBlobs.get(name);
              if (!blob) return new Response(`Not found: ${path}`, { status: 404 });
              const type = name.endsWith(".wasm")
                ? "application/wasm"
                : name.endsWith(".js")
                  ? "text/javascript; charset=utf-8"
                  : undefined;
              return new Response(blob, {
                headers: { ...(type ? { "Content-Type": type } : {}), "Cache-Control": "no-store" },
              });
            }
            if (path.startsWith("/assets/")) {
              const assetPath = decodeURIComponent(path.slice("/assets/".length));
              try {
                const content = await readFile(assetPath);
                return new Response(content, {
                  headers: { "Cache-Control": "no-store" },
                });
              } catch {
                return new Response(`Not found: ${path}`, { status: 404 });
              }
            }
            return new Response(`Not found: ${path}`, { status: 404 });
          },
        });

        let view: Awaited<ReturnType<typeof openWebView>> | undefined;
        try {
          view = await openWebView({
            width: Math.max(64, project.config.viewSize.width || 1280),
            height: Math.max(64, project.config.viewSize.height || 720),
            chrome: true,
          });
          await view.navigate(`${server.url.origin}/`);
          return await settled;
        } finally {
          clearTimeout(timer);
          view?.close();
          await server.stop(true);
        }
      },
      catch: (cause) => cause,
    });
  });
}
