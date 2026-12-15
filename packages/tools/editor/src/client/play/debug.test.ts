import { aiPlugin } from "@takten/ai";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Debug, debugPlugin } from "@takten/debug";
import { light2dPlugin } from "@takten/light2d";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, type DebugLayer } from "@takten/render";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { createUiDebug, uiDebug } from "@takten/ui/debug";
import { Effect, Exit, Scope } from "effect";
import { expect, test } from "bun:test";

import { EDITOR_DEBUG_LAYERS, editorDebugPlugin } from "./debug";

test("adds debugPlugin with only the layers this game has when the project omits it", () => {
  const scope = Scope.makeUnsafe();
  const platform = headlessForTests({}, scope);
  try {
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(light2dPlugin)
        .use(headlessRender({ size: { width: 320, height: 240, pixelRatio: 1 } }))
        .use(aiPlugin({ brains: [] }))
        .use(editorDebugPlugin(platform)),
      scope,
    );
    const debug = app.get(Debug);
    expect(debug.layers.map((l) => l.name)).toEqual(["lights", "ai"]);
  } finally {
    Effect.runSync(Scope.close(scope, Exit.void));
  }
});

test("uses the project's own debugPlugin without adding it a second time", () => {
  const scope = Scope.makeUnsafe();
  const platform = headlessForTests({}, scope);
  try {
    const custom: DebugLayer = {
      name: "custom",
      create: () => ({ draw() {} }),
    };
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(headlessRender({ size: { width: 320, height: 240, pixelRatio: 1 } }))
        .use(debugPlugin({ platform, layers: [custom] }))
        .use(editorDebugPlugin(platform)),
      scope,
    );
    const debug = app.get(Debug);
    expect(debug.layers.map((l) => l.name)).toEqual(["custom"]);
  } finally {
    Effect.runSync(Scope.close(scope, Exit.void));
  }
});

test("registers uiDebug in EDITOR_DEBUG_LAYERS and attaches controller layer when uiPlugin is present", () => {
  expect(EDITOR_DEBUG_LAYERS).toContain(uiDebug);
  const scope = Scope.makeUnsafe();
  const platform = headlessForTests({}, scope);
  try {
    const controller = createUiDebug({ flexGrid: false });
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(headlessRender({ size: { width: 320, height: 240, pixelRatio: 1 } }))
        .use(textPlugin())
        .use(uiPlugin({ platform }))
        .use(editorDebugPlugin(platform, { uiDebug: controller })),
      scope,
    );
    const debug = app.get(Debug);
    expect(debug.layers.map((l) => l.name)).toEqual(["ui"]);
    expect(controller.overlays.flexGrid).toBe(false);
  } finally {
    Effect.runSync(Scope.close(scope, Exit.void));
  }
});
