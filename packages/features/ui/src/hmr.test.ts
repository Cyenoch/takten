import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";

import {
  Box,
  Column,
  inspect,
  mountHot as mountHotFromMain,
  Overlay,
  Scroll,
  signal,
  Text,
  UiApi,
  uiPlugin,
  type ScrollNode,
  type Ui,
} from "./index";
import type { UiChild } from "./element";
import { createHotUiRegistry, hotSignal, mountHot as mountHotFromHmr } from "./hmr";

const STEP = 1 / 60;

function setupUi() {
  const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
  const app = buildTestApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform })),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1, dt = STEP) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(dt * 1000);
      app.frame(dt);
    }
  };
  frames();
  return { ui, frames };
}

describe("mountHot metadata registry and truthful swapModule reporting", () => {
  test("hot replacement drops pending overlay exits and unmount honors each view's options", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    const open = signal(true);
    const content = ui.root.children[0]!;
    const dispose = registry.mountHot(ui, "panel", () => Overlay(open, () => Box()));
    frames(30);
    open.set(false);
    expect(ui.overlays.parent.painted).toHaveLength(1);
    registry.hotSwap("panel", () => Text("Changed"));
    expect(ui.overlays.parent.painted).toHaveLength(0);
    expect(content.painted).toHaveLength(1);
    frames();
    dispose();
    expect(content.painted).toHaveLength(1);
    frames(30);
    expect(content.painted).toHaveLength(0);

    const close = registry.mountHot(ui, "hud", () => Text("HUD"), undefined, { exit: false });
    frames();
    close();
    expect(content.painted).toHaveLength(0);
    const remove = registry.mountHot(
      ui,
      "props",
      (props: { exit: false }) => Text(String(props.exit)),
      { exit: false },
    );
    frames();
    expect(content.children[0]?.children[0]?.text?.value).toBe("false");
    remove();
    expect(content.painted).toHaveLength(1);
  });

  test("defaulted view props stay separate from optional mount options", () => {
    const { ui, frames } = setupUi();
    const panel = ({ exit = true, safeArea = true }: { exit?: boolean; safeArea?: boolean } = {}) =>
      Text(`exit=${exit} safeArea=${safeArea}`);
    const content = ui.root.children[0]!;
    const props = { exit: false };
    const first = mountHotFromMain(ui, "defaulted", panel, { exit: false });
    const second = mountHotFromMain(ui, "explicit-undefined", panel, props, undefined);
    const third = mountHotFromMain(ui, "inset", panel, { safeArea: false }, { exit: false });
    frames();
    expect(content.children.map((view) => view.children[0]?.text?.value)).toEqual([
      "exit=false safeArea=true",
      "exit=false safeArea=true",
      "exit=true safeArea=false",
    ]);
    first();
    second();
    third();
    expect(content.painted).toHaveLength(2);
  });

  test("re-exports mountHot from @takten/ui and preserves props, hotSignal, and scroll offsets across swapModule", () => {
    expect(mountHotFromMain).toBe(mountHotFromHmr);

    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    let scoreHandle!: ReturnType<typeof hotSignal<number>>;
    let scrollRef!: ScrollNode;

    const HudV1 = (props: { readonly title: string; readonly multiplier: number }) => {
      const score = hotSignal(5, { name: "score" });
      scoreHandle = score;
      return Column({ width: 320, height: 220 }, [
        Text(() => `${props.title}:v1:${score() * props.multiplier}`),
        Scroll(
          {
            focusId: "hud-scroll",
            width: 200,
            height: 80,
            ref: (n) => {
              scrollRef = n;
            },
          },
          Column(
            {},
            Array.from({ length: 8 }, (_, i) => Box({ width: 160, height: 32 }, `Item ${i}`)),
          ),
        ),
      ]);
    };

    const dispose = registry.mountHot(
      ui,
      "hud",
      HudV1,
      { title: "Arena", multiplier: 3 },
      { safeArea: false },
      { modulePath: "src/hud.tsx", exportName: "Hud" },
    );
    frames();

    expect(registry.metaOf("hud")).toEqual({ modulePath: "src/hud.tsx", exportName: "Hud" });
    expect(JSON.stringify(inspect(ui.root))).toContain("Arena:v1:15");

    scoreHandle.set(10);
    scrollRef.scroll.scrollTo({ y: 90 }, false);
    frames();
    expect(scrollRef.scroll.y()).toBe(90);

    let swappedScroll!: ScrollNode;
    const HudV2 = (props: { readonly title: string; readonly multiplier: number }) => {
      const score = hotSignal(0, { name: "score" });
      return Column({ width: 320, height: 220 }, [
        Text(() => `${props.title}:v2:${score() * props.multiplier}`),
        Scroll(
          {
            focusId: "hud-scroll",
            width: 200,
            height: 80,
            ref: (n) => {
              swappedScroll = n;
            },
          },
          Column(
            {},
            Array.from({ length: 8 }, (_, i) => Box({ width: 160, height: 32 }, `Next ${i}`)),
          ),
        ),
      ]);
    };

    const result = registry.swapModule("src/hud.tsx", { Hud: HudV2 });
    frames();

    expect(result).toEqual({
      modulePath: "src/hud.tsx",
      status: "swapped",
      ok: true,
      swappedIds: ["hud"],
      unmatchedIds: [],
      failed: [],
    });
    expect(JSON.stringify(inspect(ui.root))).toContain("Arena:v2:30");
    expect(swappedScroll.scroll.y()).toBe(90);

    dispose();
    expect(registry.has("hud")).toBe(false);
    expect(registry.metaOf("hud")).toBeUndefined();
  });

  test("swapModule truthfully distinguishes full, partial (missing/non-function export), unmatched, and error swaps", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();

    const HudV1 = () => Text("hud:v1");
    const PauseV1 = () => Text("pause:v1");
    const ShopV1 = () => Text("shop:v1");

    registry.mountHot(
      ui,
      "hud",
      HudV1,
      undefined,
      { safeArea: false },
      {
        modulePath: "src/overlay.tsx",
        exportName: "Hud",
      },
    );
    const disposePause = registry.mountHot(
      ui,
      "pause",
      PauseV1,
      undefined,
      { safeArea: false },
      {
        modulePath: "src/overlay.tsx",
        exportName: "PausePanel",
      },
    );
    registry.mountHot(
      ui,
      "shop",
      ShopV1,
      undefined,
      { safeArea: false },
      {
        modulePath: "src/shop.tsx",
        exportName: "default",
      },
    );
    frames();

    // 1. Full swap updates both views in src/overlay.tsx without touching src/shop.tsx.
    const full = registry.swapModule("src/overlay.tsx", {
      Hud: () => Text("hud:v2"),
      PausePanel: () => Text("pause:v2"),
    });
    frames();
    expect(full).toEqual({
      modulePath: "src/overlay.tsx",
      status: "swapped",
      ok: true,
      swappedIds: ["hud", "pause"],
      unmatchedIds: [],
      failed: [],
    });
    const fullTree = JSON.stringify(inspect(ui.root));
    expect(fullTree).toContain("hud:v2");
    expect(fullTree).toContain("pause:v2");
    expect(fullTree).toContain("shop:v1");

    // 2. Partial swap when PausePanel export is missing: swaps Hud, keeps PausePanel intact, reports partial (ok: false).
    const partialMissing = registry.swapModule("src/overlay.tsx", {
      Hud: () => Text("hud:v3"),
    });
    frames();
    expect(partialMissing).toEqual({
      modulePath: "src/overlay.tsx",
      status: "partial",
      ok: false,
      swappedIds: ["hud"],
      unmatchedIds: ["pause"],
      failed: [{ id: "pause", exportName: "PausePanel", reason: "missing-export" }],
    });
    const partialTree = JSON.stringify(inspect(ui.root));
    expect(partialTree).toContain("hud:v3");
    expect(partialTree).toContain("pause:v2");

    // 3. Partial swap when PausePanel is exported as a non-function value.
    const partialNotFn = registry.swapModule("src/overlay.tsx", {
      Hud: () => Text("hud:v4"),
      PausePanel: "not-a-component",
    });
    frames();
    expect(partialNotFn).toEqual({
      modulePath: "src/overlay.tsx",
      status: "partial",
      ok: false,
      swappedIds: ["hud"],
      unmatchedIds: ["pause"],
      failed: [{ id: "pause", exportName: "PausePanel", reason: "not-a-function" }],
    });

    // 4. Unmatched module path returns status: "unmatched", ok: false.
    const unmatched = registry.swapModule("src/other.tsx", { Hud: () => Text("other") });
    expect(unmatched).toEqual({
      modulePath: "src/other.tsx",
      status: "unmatched",
      ok: false,
      swappedIds: [],
      unmatchedIds: [],
      failed: [],
    });

    // 5. Throwing view reports status: "error", ok: false while leaving existing UI untouched, and recovers next edit.
    const boom = new Error("broken shop");
    const errored = registry.swapModule("src/shop.tsx", {
      default: () => {
        throw boom;
      },
    });
    frames();
    expect(errored).toEqual({
      modulePath: "src/shop.tsx",
      status: "error",
      ok: false,
      swappedIds: [],
      unmatchedIds: [],
      failed: [{ id: "shop", exportName: "default", reason: "throw", error: boom }],
    });
    expect(JSON.stringify(inspect(ui.root))).toContain("shop:v1");

    const recovered = registry.swapModule("src/shop.tsx", {
      default: () => Text("shop:v2"),
    });
    frames();
    expect(recovered).toEqual({
      modulePath: "src/shop.tsx",
      status: "swapped",
      ok: true,
      swappedIds: ["shop"],
      unmatchedIds: [],
      failed: [],
    });
    expect(JSON.stringify(inspect(ui.root))).toContain("shop:v2");

    // 6. Unmounting one view cleans it from registry so remaining views swap cleanly as "swapped".
    disposePause();
    const afterUnmount = registry.swapModule("src/overlay.tsx", {
      Hud: () => Text("hud:v5"),
    });
    frames();
    expect(afterUnmount).toEqual({
      modulePath: "src/overlay.tsx",
      status: "swapped",
      ok: true,
      swappedIds: ["hud"],
      unmatchedIds: [],
      failed: [],
    });
    expect(JSON.stringify(inspect(ui.root))).not.toContain("pause:v2");
    expect(JSON.stringify(inspect(ui.root))).toContain("hud:v5");
  });

  test("mountHot without transform metadata in plain runtime behaves identically to ui.mount with props and cleanup", () => {
    const { ui, frames } = setupUi();
    const Greeting = (props: { readonly name: string }) => Text(`Hello ${props.name}`);
    const dispose = mountHotFromMain(
      ui,
      "plain-greeting",
      Greeting,
      { name: "Takten" },
      {
        safeArea: false,
      },
    );
    frames();
    expect(JSON.stringify(inspect(ui.root))).toContain("Hello Takten");

    dispose();
    frames();
    expect(JSON.stringify(inspect(ui.root))).not.toContain("Hello Takten");
  });

  test("preserves focused focusId, focusVisible modality, and scroll position across swapModule and mountAutoHot without autoFocus clobber", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    let scrollV1!: ScrollNode;
    let scrollV2!: ScrollNode;

    const MenuV1 = (props?: { readonly title?: string }) => {
      const selected = hotSignal("item-0", { name: "selected" });
      return Column({ width: 240, height: 220 }, [
        Text(() => `${props?.title ?? "Menu"}:${selected()}`),
        Scroll(
          {
            focusId: "menu-scroll",
            width: 200,
            height: 80,
            ref: (n) => {
              scrollV1 = n;
            },
          },
          Column(
            {},
            Array.from({ length: 6 }, (_, i) =>
              Box(
                {
                  focusId: `item-${i}`,
                  width: 180,
                  height: 36,
                  onPress: () => selected.set(`item-${i}`),
                },
                `Item ${i}`,
              ),
            ),
          ),
        ),
      ]);
    };

    const dispose = registry.mountAutoHot!(
      ui,
      MenuV1,
      (View) => View({ title: "MenuV1" }),
      { safeArea: false },
      { modulePath: "src/menu.tsx", exportName: "Menu" },
    );
    frames();

    // Scroll to y=90 and focus item-2 with focus-visible modality active.
    scrollV1.scroll.scrollTo({ y: 90 }, false);
    const targetBefore = ui.focus.byId("item-2");
    expect(targetBefore).toBeDefined();
    ui.focus.restoreFocus(targetBefore, true);
    frames();

    expect(ui.focus.focused?.focusId).toBe("item-2");
    expect(ui.focus.visible).toBe(true);
    expect(scrollV1.scroll.y()).toBe(90);

    // Saved focus and scroll take precedence over both kinds of construction-time requests.
    const MenuV2 = (props?: { readonly title?: string }) => {
      const selected = hotSignal("item-0", { name: "selected" });
      return Column({ width: 240, height: 220 }, [
        Text(() => `${props?.title ?? "Menu"}:V2:${selected()}`),
        Scroll(
          {
            focusId: "menu-scroll",
            width: 200,
            height: 80,
            ref: (n) => {
              scrollV2 = n;
            },
          },
          Column(
            {},
            Array.from({ length: 6 }, (_, i) =>
              Box(
                {
                  focusId: `item-${i}`,
                  autoFocus: i === 0,
                  ref(node) {
                    if (i === 5) ui.focus.set(node);
                  },
                  width: 180,
                  height: 36,
                  onPress: () => selected.set(`item-${i}`),
                },
                `Next ${i}`,
              ),
            ),
          ),
        ),
      ]);
    };

    const swap = registry.swapModule("src/menu.tsx", { Menu: MenuV2 });
    frames();

    expect(swap.ok).toBe(true);
    expect(swap.status).toBe("swapped");
    expect(ui.focus.focused?.focusId).toBe("item-2");
    expect(ui.focus.visible).toBe(true);
    expect(scrollV2.scroll.y()).toBe(90);
    expect(JSON.stringify(inspect(ui.root))).toContain("MenuV1:V2:item-0");

    // Swapping an unrelated mount must not disturb focus owned by another mount.
    registry.mountHot(
      ui,
      "other",
      () => Text("other-v1"),
      undefined,
      { safeArea: false },
      { modulePath: "src/other.tsx", exportName: "Other" },
    );
    frames();
    registry.swapModule("src/other.tsx", { Other: () => Text("other-v2") });
    frames();
    expect(ui.focus.focused?.focusId).toBe("item-2");

    dispose();
    frames();
    expect(registry.ids()).toEqual(["other"]);
  });

  test("mountAutoHot delegates untouched to non-Ui objects exposing .mount(View)", () => {
    const registry = createHotUiRegistry();
    const calls: { readonly thisOk: boolean; readonly fn: unknown; readonly opts: unknown }[] = [];
    const View = (): UiChild => "view-node";

    const customHost = {
      root: null,
      mount(fn: unknown, opts?: unknown) {
        calls.push({ thisOk: this === customHost, fn, opts });
        return () => "custom-disposed";
      },
    };

    const disposeDirect = registry.mountAutoHot!(
      customHost as unknown as Ui,
      View,
      undefined,
      { safeArea: false },
      { modulePath: "src/custom.tsx", exportName: "View" },
    );
    const disposeWrapped = registry.mountAutoHot!(
      customHost as unknown as Ui,
      View,
      (V) => V(),
      undefined,
      { modulePath: "src/custom.tsx", exportName: "View" },
    );

    expect(registry.ids()).toEqual([]);
    expect(calls.length).toBe(2);
    expect(calls[0]!.thisOk).toBe(true);
    expect(calls[0]!.fn).toBe(View);
    expect(calls[0]!.opts).toEqual({ safeArea: false });
    expect(calls[1]!.thisOk).toBe(true);
    expect(typeof calls[1]!.fn).toBe("function");
    expect((calls[1]!.fn as () => unknown)()).toBe("view-node");
    expect(calls[1]!.opts).toBeUndefined();
    expect(disposeDirect()).toBe("custom-disposed" as unknown as void);
    expect(disposeWrapped()).toBe("custom-disposed" as unknown as void);
  });

  test("hot-swapping an empty or non-content mount never captures an unrelated sibling root's viewNode", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    let siblingScroll!: ScrollNode;

    // Mount a sibling view with scroll state and an exit animation flag.
    const disposeSibling = ui.mount(
      () =>
        Box(
          { exit: { opacity: 0 } },
          Scroll(
            {
              focusId: "sibling-scroll",
              width: 200,
              height: 80,
              ref: (n) => {
                siblingScroll = n;
              },
            },
            Column(
              {},
              Array.from({ length: 10 }, (_, i) => Text(`row-${i}`, { height: 24 })),
            ),
          ),
        ),
      { safeArea: false },
    );
    frames();
    siblingScroll.scroll.scrollTo({ y: 72 }, false);
    frames();
    expect(siblingScroll.scroll.y()).toBe(72);

    const siblingView = ui.root.children[0]!.children.at(-1)!;
    const siblingBox = siblingView.children[0]!;
    expect(siblingBox.exit).not.toBe(false);

    // Simulate a mount that leaves no content child of its own (e.g. overlay-only/empty),
    // so content.children.at(-1) is the unrelated siblingView when runMount resolves viewNode.
    const origMount = ui.mount.bind(ui);
    const contentChildren = ui.root.children[0]!.children as (typeof ui.root.children)[number][];
    ui.mount = ((view, opts) => {
      const dispose = origMount(view, opts);
      // Remove the mount's own empty View from content so siblingView remains content.children.at(-1).
      if (contentChildren.at(-1) !== siblingView) contentChildren.pop();
      return dispose;
    }) as typeof ui.mount;

    let disposeHot!: () => void;
    try {
      disposeHot = registry.mountHot(ui, "empty-view", () => null, undefined, { safeArea: false });
      expect(contentChildren.at(-1)).toBe(siblingView);

      registry.hotSwap("empty-view", () => null);
      frames();
    } finally {
      ui.mount = origMount;
    }

    // Sibling's exit flag and scroll position must remain completely untouched.
    expect(siblingBox.exit).not.toBe(false);
    expect(siblingScroll.scroll.y()).toBe(72);

    disposeHot();
    disposeSibling();
  });
});
