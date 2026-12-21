import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostEffect } from "@takten/tools-host";
import { Effect } from "effect";

import { sourceRoutes, type SourceStack } from "./sources";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "engine-sources-test-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

test("/_editor/open rejects symlinks escaping project root, directories, and out-of-root sourcemap targets", async () => {
  const project = join(root, "proj");
  const outsideFile = join(root, "secret.txt");
  mkdirSync(join(project, "src"), { recursive: true });
  await Bun.write(join(project, "takten.json"), JSON.stringify({ name: "sources" }));
  await Bun.write(join(project, "src/main.ts"), "export const configure = () => {};\n");
  await Bun.write(join(project, "src/ok.ts"), "export const ok = 1;\nexport const two = 2;\n");
  await Bun.write(outsideFile, "TOP_SECRET\n");
  symlinkSync(outsideFile, join(project, "src/escape.ts"));

  const opened = join(root, "opened.txt");
  const fakeEditor = join(root, "zed");
  await Bun.write(fakeEditor, `#!/bin/sh\nprintf %s "$1" > "${opened}"\n`);
  chmodSync(fakeEditor, 0o755);

  // Build a minimal script with a v3 inline sourcemap pointing at `outsideFile` (line 1, col 1).
  const rawMap = JSON.stringify({
    version: 3,
    sources: [outsideFile],
    names: [],
    mappings: "AAAA",
  });
  const evilScript = new Blob([
    `console.log(1);\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(rawMap).toString("base64")}\n`,
  ]);

  // Also build a valid script pointing at `src/ok.ts` inside the project.
  const okMap = JSON.stringify({
    version: 3,
    sources: [join(project, "src/ok.ts")],
    names: [],
    mappings: "AAAA",
  });
  const okScript = new Blob([
    `console.log(1);\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(okMap).toString("base64")}\n`,
  ]);

  const token = "test-token";
  const scripts = new Map<string, Blob>([
    ["evil.js", evilScript],
    ["ok.js", okScript],
  ]);

  const prevEditor = process.env["LAUNCH_EDITOR"];
  process.env["LAUNCH_EDITOR"] = fakeEditor;
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.project.open(project);
          const listening = yield* host.server.listen({ port: 0, hostname: "127.0.0.1" });
          const origin = new URL(listening.url).origin;
          yield* host.host.load({
            plugin: sourceRoutes({ origin, token, code: (name) => scripts.get(name) }),
          });

          const postOpen = (body: unknown) =>
            fetch(`${origin}/_editor/open`, {
              method: "POST",
              headers: {
                Origin: origin,
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(body),
            });

          yield* Effect.promise(async () => {
            // Symlink inside project pointing outside root -> must be rejected (404).
            expect((await postOpen({ file: "src/escape.ts" })).status).toBe(404);
            // Directory inside project -> must be rejected (404).
            expect((await postOpen({ file: "src" })).status).toBe(404);
            // Source-mapped `{ at }` resolving to a file outside project/engine -> must be rejected (404).
            expect((await postOpen({ at: "/code/evil.js:1:1" })).status).toBe(404);
            // Unknown extra properties -> rejected with 400.
            expect((await postOpen({ file: "src/ok.ts", extra: true })).status).toBe(400);
            // Invalid line -> rejected with 400.
            expect((await postOpen({ file: "src/ok.ts", line: 0 })).status).toBe(400);

            // The editor runs on its own, and its file is the only sign that it did. The two waits share their time.
            const deadline = Date.now() + 12_000;
            const waitOpened = async (expected: string) => {
              let text = "";
              while (text !== expected && Date.now() < deadline) {
                if (await Bun.file(opened).exists()) text = await Bun.file(opened).text();
                if (text !== expected) await Bun.sleep(15);
              }
              return text;
            };

            // Legitimate file inside project succeeds and passes canonical path with line:column.
            const expectedOk = `${realpathSync(join(project, "src/ok.ts"))}:2:3`;
            expect((await postOpen({ file: "src/ok.ts", line: 2, column: 3 })).status).toBe(204);
            expect(await waitOpened(expectedOk)).toBe(expectedOk);

            // Legitimate `{ at }` inside project succeeds (including cache-bust query/fragment).
            const expectedAt = `${realpathSync(join(project, "src/ok.ts"))}:1:1`;
            expect((await postOpen({ at: "/code/ok.js?v=1#hash:1:1" })).status).toBe(204);
            expect(await waitOpened(expectedAt)).toBe(expectedAt);

            // Missing editor executable returns HTTP 500 promptly instead of hanging.
            process.env["LAUNCH_EDITOR"] = join(root, "does-not-exist-editor-bin");
            const missingRes = await postOpen({ file: "src/ok.ts", line: 1 });
            expect(missingRes.status).toBe(500);
          });
        }),
      ),
    );
  } finally {
    if (prevEditor === undefined) delete process.env["LAUNCH_EDITOR"];
    else process.env["LAUNCH_EDITOR"] = prevEditor;
  }
});

test("/_editor/stack resolves both 1-based line and column from inline sourcemaps", async () => {
  const project = join(root, "proj-stack");
  mkdirSync(join(project, "src"), { recursive: true });
  await Bun.write(join(project, "takten.json"), JSON.stringify({ name: "stack-test" }));
  await Bun.write(join(project, "src/main.ts"), "export const configure = () => {};\n");
  await Bun.write(join(project, "src/hero.ts"), "export const a = 1;\nexport const two = 2;\n");

  // VLQ "UACc": genLine 0, genCol 10 (1-based 1:11) -> source 0, origLine 1, origCol 14 (1-based 2:15).
  const rawMap = JSON.stringify({
    version: 3,
    sources: [join(project, "src/hero.ts")],
    names: [],
    mappings: "UACc",
  });
  const script = new Blob([
    `const x = 1 + 2;\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(rawMap).toString("base64")}\n`,
  ]);
  const token = "stack-token";

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.project.open(project);
        const listening = yield* host.server.listen({ port: 0, hostname: "127.0.0.1" });
        const origin = new URL(listening.url).origin;
        const nmRawMap = JSON.stringify({
          version: 3,
          sources: [`C:\\repo\\node_modules\\pkg\\index.js`],
          names: [],
          mappings: "AAAA",
        });
        const nmScript = new Blob([
          `const nm = 1;\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(nmRawMap).toString("base64")}\n`,
        ]);
        yield* host.host.load({
          plugin: sourceRoutes({
            origin,
            token,
            code: (name) => (name === "hero.js" ? script : name === "nm.js" ? nmScript : undefined),
          }),
        });

        const res = yield* Effect.promise(() =>
          fetch(`${origin}/_editor/stack`, {
            method: "POST",
            headers: {
              Origin: origin,
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              stack: "Error: boom\n    at updateHero (http://127.0.0.1/code/hero.js:1:11)",
            }),
          }),
        );
        expect(res.status).toBe(200);
        const parsed = (yield* Effect.promise(() => res.json())) as SourceStack;
        expect(parsed.main).toEqual({
          at: "/code/hero.js:1:11",
          name: "updateHero",
          file: "src/hero.ts",
          line: 2,
          column: 15,
          own: true,
        } as SourceStack["main"]);
        expect(parsed.frames).toHaveLength(1);
        expect(parsed.frames[0]?.column).toBe(15);

        // Anonymous frame + cache-bust query/fragment in `/code/*.js?v=1#h:line:col` + Windows `node_modules` filtering.
        const nmRes = yield* Effect.promise(() =>
          fetch(`${origin}/_editor/stack`, {
            method: "POST",
            headers: {
              Origin: origin,
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              stack:
                "Error: boom\n    at http://127.0.0.1/code/hero.js?v=42#frag:1:11\n    at depFn (http://127.0.0.1/code/nm.js:1:1)",
            }),
          }),
        );
        expect(nmRes.status).toBe(200);
        const nmParsed = (yield* Effect.promise(() => nmRes.json())) as SourceStack;
        expect(nmParsed.main).toEqual({
          at: "/code/hero.js?v=42#frag:1:11",
          name: "",
          file: "src/hero.ts",
          line: 2,
          column: 15,
          own: true,
        } as SourceStack["main"]);
        expect(nmParsed.frames).toHaveLength(1);
      }),
    ),
  );
});
