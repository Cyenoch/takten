import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import {
  animate,
  Box,
  Show,
  signal,
  Text,
  timeline,
  UiApi,
  uiPlugin,
  type UiNode,
} from "@takten/ui";
import { Effect } from "effect";

import { pixiText } from "./text";
import { pixiUi } from "./ui";
import { buildUiApp, withHeadlessDom } from "./uiTestHarness";

describe("pixiUi text", () => {
  test("a text drawn before its first restyle is skipped until it has a style, not laid out without one", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin } = buildUiApp("webgl");
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const ui = app.get(UiApi);
          let node: UiNode | undefined;
          ui.mount(() => Text("card", { ref: (n) => (node = n) }));
          app.frame(1 / 60);
          // The state a text is in when it is drawn before its first restyle (made inside a card that is already
          // fading out, so styling skips it): no inherited style and no layout yet, and waiting to be drawn.
          node!.inherited = undefined;
          node!.text!.layout = undefined;
          node!.paintDirty = true;
          for (let p = node!.parent; p; p = p.parent) p.childPaintDirty = true;
          expect(() => app.frame(1 / 60)).not.toThrow();
        }),
      ),
    );
  });

  test("dynamically adding Text inside a leaving clipping box does not crash classifyClipSubtree or writeTextBounds", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin } = buildUiApp("webgl");
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const ui = app.get(UiApi);
          const cardOpen = signal(true);
          const showBadge = signal(false);
          ui.mount(() =>
            Show(cardOpen, () =>
              Box(
                {
                  width: 120,
                  height: 60,
                  overflow: "hidden",
                  exit: { opacity: 0, transition: "slow" },
                },
                Show(showBadge, () => Text("late badge")),
              ),
            ),
          );
          app.frame(1 / 60);
          cardOpen.set(false);
          app.frame(1 / 60);
          // Child mounted inside an already-leaving clipping box stays unstyled; sync must skip it cleanly.
          showBadge.set(true);
          expect(() => app.frame(1 / 60)).not.toThrow();
        }),
      ),
    );
  });

  test("cold-start render.frame before Ui.update and post-transition text creation never observe unstyled text", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const ui = app.get(UiApi);
          const render = getPixiRender();
          const showPostTimeline = signal(false);
          const showPostAsync = signal(false);
          let target!: UiNode;
          let coldText!: UiNode;
          let postTimelineText: UiNode | undefined;
          let postAsyncText: UiNode | undefined;

          ui.mount(() => {
            target = Box({ width: 40, height: 40 });
            return Box({ width: 140, height: 80, overflow: "hidden" }, [
              target,
              (coldText = Text("cold start")),
              Show(showPostTimeline, () => (postTimelineText = Text("after timeline"))),
              Show(showPostAsync, () => (postAsyncText = Text("after async"))),
            ]);
          });

          // 1. Cold-start sync via render.frame() BEFORE the first Ui.update() runs:
          // coldText is unstyled inside a clipping box; UiSync.update() / classifyClipSubtree() must not crash.
          expect(coldText.styled).toBe(false);
          expect(coldText.inherited).toBeUndefined();
          expect(() => render.frame(1, 1 / 60)).not.toThrow();

          // First full frame styles and lays out coldText.
          app.frame(1 / 60);
          expect(coldText.styled).toBe(true);
          expect(coldText.inherited).toBeDefined();
          expect(coldText.text?.layout).toBeDefined();

          // 2. Synchronous cue inside stepTransitions() mounts postTimelineText at the end of Ui.update()
          // in the same frame as render.frame(): Ui.update() settles it before UiSync.update().
          timeline([
            [target, { x: 10 }, { duration: 0.01, ease: "linear" }],
            [() => showPostTimeline.set(true)],
          ]);
          expect(() => app.frame(1 / 60)).not.toThrow();
          expect(postTimelineText).toBeDefined();
          expect(postTimelineText!.styled).toBe(true);
          expect(postTimelineText!.inherited).toBeDefined();
          expect(postTimelineText!.text?.layout).toBeDefined();

          // 3. Awaited async completion between frames followed by direct render.frame() before Ui.update().
          const run = animate(target, { x: 20 }, { duration: 0.01, ease: "linear" });
          const done = run.finished.then(() => showPostAsync.set(true));
          app.frame(1 / 60);
          yield* Effect.promise(() => done);
          expect(postAsyncText).toBeDefined();
          expect(postAsyncText!.styled).toBe(false);
          expect(() => render.frame(1, 1 / 60)).not.toThrow();

          // Next full frame settles and lays out postAsyncText.
          app.frame(1 / 60);
          expect(postAsyncText!.styled).toBe(true);
          expect(postAsyncText!.text?.layout).toBeDefined();
        }),
      ),
    );
  });
});
