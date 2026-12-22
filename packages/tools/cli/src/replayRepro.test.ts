import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { buildTools } from "@takten/build";
import { openEditor } from "@takten/editor";
import { createHostEffect, ENGINE_ROOT, openWebView } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";
import { engineIn } from "../tests/testbed";

setDefaultTimeout(120_000);

const CLI_MAIN = resolve(import.meta.dir, "main.ts");

let tempDir: string;
beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "takten-replay-repro-"));
});
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function waitForExpr(
  view: Awaited<ReturnType<typeof openWebView>>,
  expr: string,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await view.evaluate(`Boolean(${expr})`)) return;
    await Bun.sleep(100);
  }
  const diag = await view.evaluate(
    `({ url: location.href, text: document.body?.innerText?.slice(0, 500), btns: [...document.querySelectorAll('button')].map(b => b.getAttribute('aria-label') || b.textContent) })`,
  );
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(diag)}`);
}

test("C-02: Editor-exported .takten-repro on a project with .web.ts overrides replays with exit code 0 under `takten replay`", async () => {
  const projectDir = join(tempDir, "split-platform-project");
  const downloadsDir = join(tempDir, "downloads");
  cpSync(join(ENGINE_ROOT, "tools/cli/templates/blank"), projectDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  await Bun.write(
    join(projectDir, "takten.json"),
    JSON.stringify(
      {
        name: "split-platform-repro",
        startScene: "scenes/main.scene",
        viewSize: { width: 640, height: 360 },
      },
      null,
      2,
    ),
  );
  await Bun.write(
    join(projectDir, "src/appConfig.ts"),
    `import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import { Player } from "./components";

export const configureApp = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp({ deterministic: true, rollback: true, ...options })
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(headlessRender({ platform }))
      .use({
        name: "headless-player",
        build(b) {
          b.component(Player);
        },
      });
  });
`,
  );
  await Bun.write(
    join(projectDir, "src/appConfig.web.ts"),
    `import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions } from "@takten/core";
import { defineComponent, f32 } from "@takten/ecs";
import { Platform } from "@takten/platform";
import { pixiRender } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import { Player } from "./components";

// Web build registers additional client-side components & plugins, producing a distinct layoutHash from headless appConfig.ts.
export const WebOnlyFx = defineComponent("WebOnlyFx", { pulse: f32(1) });

export const configureApp = (options: AppOptions) =>
  Effect.gen(function* () {
    yield* Platform;
    return createApp({ deterministic: true, rollback: true, ...options })
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(pixiRender())
      .use({
        name: "web-fx",
        build(b) {
          b.component(Player);
          b.component(WebOnlyFx);
        },
      });
  });
`,
  );
  await Bun.write(
    join(projectDir, "src/main.ts"),
    `import type { AppOptions } from "@takten/core";
import { configureApp } from "./appConfig";

export const inputs = [];
export const configure = (options: AppOptions) => configureApp(options);
`,
  );

  const scope = Effect.runSync(Scope.make());
  const host = await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      yield* created.project.open(projectDir);
      return created;
    }).pipe(Scope.provide(scope), Effect.provide(BunServices.layer)),
  );
  const editor = await openEditor(host, 0);
  const view = await openWebView({ width: 1280, height: 800, chrome: true });
  let editorStopped = false;
  const stopEditor = async () => {
    if (editorStopped) return;
    editorStopped = true;
    await editor.stop?.();
  };
  try {
    await view.cdp("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: downloadsDir,
    });
    const authUrl = `${new URL(editor.url).origin}/#${editor.token}`;
    await view.navigate(authUrl);
    await waitForExpr(view, `document.querySelector('[aria-label="Play"]')`, "Play button");
    await view.evaluate(`document.querySelector('[aria-label="Play"]').click()`);
    await waitForExpr(
      view,
      `document.querySelector('[data-play-scrubber] input[type="range"]')?.getAttribute("max") && Number(document.querySelector('[data-play-scrubber] input[type="range"]').getAttribute("max")) >= 12`,
      "at least 12 Play steps",
    );
    await view.evaluate(`document.querySelector("[data-play-toggle]").click()`);
    const cursor = `document.querySelector('[data-play-scrubber] input[type="range"]').getAttribute("aria-valuenow")`;
    const paused = await view.evaluate(cursor);
    await view.evaluate(`document.querySelector('[aria-label="Recording"]').click()`);
    const exportItem = `[...document.querySelectorAll('[role="menuitem"]')].find(item=>item.textContent.includes('Export .takten-repro'))`;
    await waitForExpr(view, exportItem, "Export .takten-repro menu item");
    await view.evaluate(`${exportItem}.click()`);

    const dlDeadline = Date.now() + 10_000;
    let reproFile = "";
    while (Date.now() < dlDeadline) {
      const files = readdirSync(downloadsDir).filter((f) => f.endsWith(".takten-repro"));
      if (files.length > 0 && existsSync(join(downloadsDir, files[0]!))) {
        reproFile = join(downloadsDir, files[0]!);
        break;
      }
      await Bun.sleep(50);
    }
    expect(reproFile).not.toBe("");
    const reproJson = JSON.parse(await Bun.file(reproFile).text()) as {
      readonly environment?: { readonly platformTarget?: string };
      readonly masterInputs?: { readonly truncated?: boolean };
    };
    expect(reproJson.environment?.platformTarget).toBe("web-editor");
    expect(reproJson.masterInputs?.truncated).toBe(false);

    const compared = await engineIn(
      projectDir,
      "replay-inspect",
      reproFile,
      "--source",
      "disk",
      "--json",
      "--query",
      JSON.stringify({
        op: "compare",
        from: 11,
        to: 12,
        entity: "player/player",
        fields: ["Transform2D.x"],
      }),
    );
    expect(JSON.parse(compared.stdout)).toMatchObject({
      ok: true,
      result: {
        recordedCursor: Number(paused),
        cursor: 12,
        before: { step: 11, values: { "Transform2D.x": 0 } },
        after: { step: 12, values: { "Transform2D.x": 0 } },
        verified: { from: 0, through: 12 },
      },
    });
    expect(await view.evaluate(cursor)).toBe(paused);

    // Close Editor & WebView before invoking CLI replay cleanly.
    view.close();
    await stopEditor();
    await Effect.runPromise(Scope.close(scope, Exit.void));

    const cliRes = Bun.spawnSync(["bun", CLI_MAIN, "replay", reproFile, projectDir], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = cliRes.stdout.toString();
    const stderr = cliRes.stderr.toString();
    expect({ exitCode: cliRes.exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 });
    expect(stdout).toContain("no divergence in ");

    const webFile = join(projectDir, "src/appConfig.web.ts");
    const webSource = await Bun.file(webFile).text();
    await Bun.write(webFile, webSource.replace('name: "web-fx"', 'name: "web-fx-updated"'));
    const changed = Bun.spawnSync(["bun", CLI_MAIN, "replay", reproFile, projectDir, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(changed.exitCode).toBe(1);
    expect(JSON.parse(changed.stdout.toString()).result).toMatchObject({
      verdict: "incompatible",
      field: "codeHash",
      checked: null,
    });

    // If web component layout genuinely diverges too, `takten replay` MUST still fail explicitly with LAYOUT_MISMATCH.
    await Bun.write(
      join(projectDir, "src/appConfig.web.ts"),
      (await Bun.file(join(projectDir, "src/appConfig.web.ts")).text()).replaceAll(
        "WebOnlyFx",
        "WebChangedFx",
      ),
    );
    const brokenRes = Bun.spawnSync(["bun", CLI_MAIN, "replay", reproFile, projectDir], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(brokenRes.exitCode).toBe(1);
    expect(brokenRes.stderr.toString() + brokenRes.stdout.toString()).toContain("LAYOUT_MISMATCH");
  } finally {
    view.close();
    await stopEditor();
    await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => {});
  }
});
