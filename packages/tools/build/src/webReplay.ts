import type { InspectionRequest, PlaybackResult as ReplayResult } from "./runtime/inspectionQuery";
import type { SceneSelection } from "@takten/scene/runtime";
import { ReplayError, type ReplayErrorCode } from "@takten/replay";
import { openWebView, type ToolHost } from "@takten/tools-host";
import { Effect } from "effect";

import { looseAssets, toUrl } from "./assets";
import { bundleCode, webReplayEntry } from "./bundle";
import { hashCode } from "./codeHash";
import { withFiles } from "./generatedFiles";
import { looseFiles } from "./headless";
import { devRenderer } from "./renderChoice";
import { resolveBuildServices, type BuildServices } from "./services";
import { withUrls } from "./web";

type WebReplayPayload =
  | ({ readonly ok: true } & ReplayResult)
  | { readonly ok: false; readonly error: string; readonly code?: ReplayErrorCode };

/**
 * Replays a recording in headless Chrome against the project's `"web-dev"` bundle when headless
 * builds diverge by layout due to `.web.ts` / Editor Play target differences.
 */
export function replayWeb(
  host: ToolHost | BuildServices,
  bytes: Uint8Array,
  scene?: SceneSelection,
  replayAuthoring?: string,
  inspection?: InspectionRequest,
): Effect.Effect<ReplayResult, unknown> {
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
    const renderer = yield* Effect.tryPromise({
      try: (signal) => devRenderer(project, assetsService, code.files, documents.modules, signal),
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
        webReplayEntry(project, withUrls(published), { hashes, scene, replayAuthoring }),
        {
          ...renderer,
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
      try: async (signal) => {
        let resolveResult!: (value: ReplayResult) => void;
        let rejectResult!: (reason: unknown) => void;
        const settled = new Promise<ReplayResult>((resolve, reject) => {
          resolveResult = resolve;
          rejectResult = reject;
        });
        settled.catch(() => {});
        const timer = setTimeout(() => {
          rejectResult(new Error("[replay] headless browser replay timed out after 60000ms"));
        }, 60_000);
        const abort = () => rejectResult(new Error("[replay] cancelled"));
        signal.addEventListener("abort", abort, { once: true });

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
            if (path === "/_replay/inspection") return Response.json(inspection ?? null);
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
                  const { ok: _ok, ...result } = payload;
                  resolveResult(result);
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
          signal.removeEventListener("abort", abort);
          clearTimeout(timer);
          view?.close();
          await server.stop(true);
        }
      },
      catch: (cause) => cause,
    });
  });
}
