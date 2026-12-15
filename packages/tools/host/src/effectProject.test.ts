import { afterAll, beforeAll, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Exit } from "effect";
import { Container as HostContainer } from "pixi.js";

import { createHostEffect, ProjectPluginError } from "./index";

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-effect-project-pixi-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

test("effectProject resolves pixi.js (and subpaths) in project plugins to the host's canonical instance even with local node_modules", async () => {
  const root = join(temp, "plugin-pixi-singleton");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "plugins"), { recursive: true });
  await mkdir(join(root, "node_modules"), { recursive: true });

  // Place a distinct decoy `node_modules/pixi.js` inside the external project folder.
  await mkdir(join(root, "node_modules/pixi.js"), { recursive: true });
  await Bun.write(
    join(root, "node_modules/pixi.js/package.json"),
    JSON.stringify({
      name: "pixi.js",
      version: "0.0.0-decoy",
      type: "module",
      exports: {
        ".": "./index.js",
        "./math-extras": "./math-extras.js",
      },
    }),
  );
  await Bun.write(
    join(root, "node_modules/pixi.js/index.js"),
    "export class Container { static readonly DECOY = true; }\n",
  );
  await Bun.write(join(root, "node_modules/pixi.js/math-extras.js"), "export const decoy = 1;\n");

  const canonicalEffectDir = realpathSync(
    dirname(Bun.resolveSync("effect/package.json", import.meta.dir)),
  );
  await cp(canonicalEffectDir, join(root, "node_modules/effect"), { recursive: true });

  await Bun.write(join(root, "src/main.ts"), "export {};\n");
  await Bun.write(
    join(root, "plugins/checkPixi.ts"),
    `import "pixi.js/math-extras";
import { Container } from "pixi.js";
import { Effect, Layer } from "effect";
import { definePlugin } from "@takten/tools-host";

export default definePlugin({
  name: "check-pixi-singleton",
  layer: () =>
    Layer.effectDiscard(
      Effect.sync(() => {
        (globalThis as Record<string, unknown>).__pluginCaptured = {
          Container,
          Effect,
          instance: new Container(),
        };
      }),
    ),
});
`,
  );
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({
      name: "plugin-pixi-singleton",
      plugins: [{ use: "./plugins/checkPixi.ts" }],
    }),
  );

  delete (globalThis as Record<string, unknown>).__pluginCaptured;
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.project.open(root);
        }),
      ),
    );
    const captured = (globalThis as Record<string, unknown>).__pluginCaptured as
      | {
          readonly Container: unknown;
          readonly Effect: unknown;
          readonly instance: unknown;
        }
      | undefined;
    expect(captured).toBeDefined();
    expect(captured?.Container).toBe(HostContainer);
    expect(captured?.Effect).toBe(Effect);
    expect(captured?.instance).toBeInstanceOf(HostContainer);
  } finally {
    delete (globalThis as Record<string, unknown>).__pluginCaptured;
  }
});

test("effectProject rejects project plugins importing unexported effect internal paths", async () => {
  const root = join(temp, "plugin-effect-internal-rejected");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "plugins"), { recursive: true });
  await Bun.write(join(root, "src/main.ts"), "export {};\n");
  await Bun.write(
    join(root, "plugins/badInternal.ts"),
    `import * as Core from "effect/internal/core";
import { definePlugin } from "@takten/tools-host";
import { Layer } from "effect";
export const keep = Core;
export default definePlugin({ name: "bad", layer: () => Layer.empty });
`,
  );
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({
      name: "plugin-effect-internal-rejected",
      plugins: [{ use: "./plugins/badInternal.ts" }],
    }),
  );

  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.project.open(root);
      }),
    ),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail") {
    expect(exit.cause.reasons[0].error).toBeInstanceOf(ProjectPluginError);
  }
});
