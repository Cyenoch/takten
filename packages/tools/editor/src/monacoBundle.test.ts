import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildMonacoEntrySource,
  getMonacoBundle,
  monacoBundleBuildCount,
  serveMonacoAsset,
} from "./monacoBundle";
import { openEditor } from "./run";
import { createEditorTestHost } from "./testing";

describe("monacoBundle caching and zero-ts-worker isolation", () => {
  test("entry source excludes language/typescript and ts.worker, and getMonacoBundle caches across calls", async () => {
    const entry = buildMonacoEntrySource("/fake/monaco/esm");
    expect(entry).not.toContain("language/typescript");
    expect(entry).not.toContain("features/typescript");
    expect(entry).not.toContain("ts.worker");
    expect(entry).toContain("vs/editor/editor.api.js");
    expect(entry).toContain("vs/language/json/monaco.contribution.js");

    const first = await getMonacoBundle();
    const buildsAfterFirst = monacoBundleBuildCount();
    const second = await getMonacoBundle();
    expect(monacoBundleBuildCount()).toBe(buildsAfterFirst);
    expect(second).toBe(first);

    expect(first.files.has("monaco.js")).toBe(true);
    expect(first.files.has("monaco.css")).toBe(true);
    expect(first.files.has("editor.worker.js")).toBe(true);
    expect(first.files.has("json.worker.js")).toBe(true);
    expect(first.files.has("ts.worker.js")).toBe(false);

    const jsText = await first.files.get("monaco.js")!.text();
    expect(jsText).not.toContain("ts.worker");
    expect(jsText).not.toContain("typescriptDefaults");

    const workerRes = await serveMonacoAsset("editor.worker.js");
    expect(workerRes.status).toBe(200);
    expect(workerRes.headers.get("content-type")).toContain("text/javascript");
    expect((await serveMonacoAsset("../secret")).status).toBe(400);
    expect((await serveMonacoAsset("ts.worker.js")).status).toBe(404);
  });

  test("editor main bundle keeps /code/monaco/monaco.js external and hot reload never rebuilds Monaco", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "takten-monaco-external-"));
    try {
      mkdirSync(join(tmp, "src"), { recursive: true });
      mkdirSync(join(tmp, "scenes"), { recursive: true });
      writeFileSync(join(tmp, "takten.json"), JSON.stringify({ name: "monaco-ext" }));
      writeFileSync(
        join(tmp, "src/main.ts"),
        `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const version = 1;\nexport const inputs = [];\nexport const configure = (o) => Effect.succeed(createApp(o));\n`,
      );
      writeFileSync(
        join(tmp, "src/authoring.ts"),
        `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
      );
      writeFileSync(join(tmp, "scenes/main.scene"), `{"entities":{}}\n`);

      const env = await createEditorTestHost(tmp);
      const buildsBeforeOpen = monacoBundleBuildCount();
      const { url, stop } = await openEditor(env.host, 0);
      const { origin } = new URL(url);
      try {
        // Opening the editor (without visiting Code Workspace) triggers 0 Monaco builds!
        expect(monacoBundleBuildCount()).toBe(buildsBeforeOpen);

        const html = await (await fetch(origin)).text();
        const scriptMatch = /src="(\/code\/[^"]+\.js)"/.exec(html);
        expect(scriptMatch).not.toBeNull();
        const mainJs = await (await fetch(`${origin}${scriptMatch![1]}`)).text();
        // Main editor bundle dynamically imports `/code/monaco/monaco.js` externally without inlining Monaco internals.
        expect(mainJs).not.toContain("monaco-editor/esm");
        expect(mainJs).not.toContain("ts.worker");

        // Trigger a Monaco fetch once, then hot-reload user `.ts` code -> Monaco build count MUST NOT increase!
        const monacoRes = await fetch(`${origin}/code/monaco/monaco.js`);
        expect(monacoRes.status).toBe(200);
        const buildsAfterWarm = monacoBundleBuildCount();

        writeFileSync(
          join(tmp, "src/main.ts"),
          `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const version = 2;\nexport const inputs = [];\nexport const configure = (o) => Effect.succeed(createApp(o));\n`,
        );
        const deadline = Date.now() + 10_000;
        while ((await (await fetch(origin)).text()) === html) {
          if (Date.now() > deadline) throw new Error("Timed out waiting for hot reload");
          await Bun.sleep(25);
        }
        expect(monacoBundleBuildCount()).toBe(buildsAfterWarm);
      } finally {
        await stop?.();
        await env.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    // Opening the editor and a cold Monaco build come before the 10 s wait for the reload.
  }, 30_000);
});
