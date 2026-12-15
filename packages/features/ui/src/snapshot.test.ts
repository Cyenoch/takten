import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineBinaryResource, u32 } from "@takten/ecs";
import type { GamepadSnapshot } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";

import {
  Box,
  Column,
  createInteraction,
  FocusScope,
  poll,
  Row,
  Scroll,
  Show,
  signal,
  Text,
  UiApi,
  uiPlugin,
  useUi,
  type ScrollNode,
  type UiChild,
  type UiNode,
  type UiSnapshot,
} from "./index";

const STEP = 1 / 60;

function setup(view: () => UiChild) {
  const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform })),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1, dt = STEP) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(dt * 1000);
      app.step();
      app.frame(dt);
    }
  };
  ui.mount(view, { safeArea: false });
  frames();
  return { app, platform, ui, frames };
}

function pad(index: number, ...buttons: number[]): GamepadSnapshot {
  const set = new Set(buttons);
  return {
    index,
    id: `Pad ${index}`,
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 16 }, (_, b) => ({
      pressed: set.has(b),
      value: set.has(b) ? 1 : 0,
    })),
  };
}

describe("UI snapshot and time-travel contract", () => {
  test("captures and restores scroll offsets, focusId, focus-visible modality, and adapters", () => {
    const activeTab = signal("inventory");
    const modalOpen = signal(true);
    let scrollEl!: ScrollNode;

    const t = setup(() => {
      const ui = useUi();
      ui.registerSnapshotAdapter("hud", {
        capture: () => ({ tab: activeTab(), modal: modalOpen() }),
        restore: (s) => {
          activeTab.set(s.tab);
          modalOpen.set(s.modal);
        },
      });
      return FocusScope({}, () =>
        Column({ gap: 8 }, [
          Row({ gap: 8 }, [
            Box({ focusId: "tab-inv", onPress: () => {} }, Text("Inventory")),
            Box({ focusId: "tab-map", onPress: () => {} }, Text("Map")),
          ]),
          Show(
            () => modalOpen(),
            () =>
              (scrollEl = Scroll(
                { focusId: "inv-scroll", width: 200, height: 120 },
                Column(
                  {},
                  Array.from({ length: 12 }, (_, i) => Box({ height: 40 }, Text(`Item ${i}`))),
                ),
              )),
          ),
        ]),
      );
    });

    scrollEl.scroll.scrollTo({ y: 140 }, false);
    const mapBtn = t.ui.focus.byId("tab-map")!;
    t.ui.focus.set(mapBtn);
    t.ui.focus.visible = true;
    t.frames();

    const snap = t.ui.snapshot();
    expect(snap.version).toBe(1);
    expect(snap.scroll).toEqual([{ key: "focusId:inv-scroll", x: 0, y: 140 }]);
    expect(snap.focus).toEqual({ focusId: "tab-map", visible: true });
    expect(snap.state).toEqual({ hud: { tab: "inventory", modal: true } });

    // Mutate state away from snapshot.
    activeTab.set("settings");
    scrollEl.scroll.scrollTo({ y: 0 }, false);
    modalOpen.set(false);
    t.ui.focus.blur();
    t.ui.focus.visible = false;
    t.frames();

    // Restore snapshot synchronously brings adapter panel back and re-applies scroll and focus.
    t.ui.restore(snap);
    expect(activeTab()).toBe("inventory");
    expect(modalOpen()).toBe(true);
    expect(scrollEl.scroll.y()).toBe(140);
    expect(t.ui.focus.focused?.focusId).toBe("tab-map");
    expect(t.ui.focus.visible).toBe(true);
  });

  test("captures and restores multi-focus per-seat focusId and focus-visible state", () => {
    const scopes: UiNode[] = [];
    const t = setup(() =>
      Row({ gap: 16 }, [
        (scopes[0] = FocusScope({ width: 200, height: 200 }, () =>
          Column({}, [
            Box({ focusId: "p0-a", onPress: () => {} }, Text("P0 A")),
            Box({ focusId: "p0-b", onPress: () => {} }, Text("P0 B")),
          ]),
        )),
        (scopes[1] = FocusScope({ width: 200, height: 200 }, () =>
          Column({}, [
            Box({ focusId: "p1-a", onPress: () => {} }, Text("P1 A")),
            Box({ focusId: "p1-b", onPress: () => {} }, Text("P1 B")),
          ]),
        )),
      ]),
    );
    const c0 = t.ui.multiFocus.register({
      playerSlot: 0,
      scope: scopes[0]!,
      gamepad: { kind: "index", index: 0 },
    });
    const c1 = t.ui.multiFocus.register({
      playerSlot: 1,
      scope: scopes[1]!,
      gamepad: { kind: "index", index: 1 },
    });

    c0.focus.set(c0.focus.byId("p0-b")!);
    c0.focus.visible = true;
    c1.focus.set(c1.focus.byId("p1-a")!);
    c1.focus.visible = false;
    t.frames();

    const snap = t.ui.snapshot();
    expect(snap.focus?.seats).toEqual([
      { seat: 0, focusId: "p0-b", visible: true },
      { seat: 1, focusId: "p1-a", visible: false },
    ]);

    c0.focus.blur();
    c1.focus.set(c1.focus.byId("p1-b")!);
    c1.focus.visible = true;
    t.platform.input.setGamepads([pad(0), pad(1)]);
    t.frames();

    t.ui.restore(snap);
    expect(c0.focus.focused?.focusId).toBe("p0-b");
    expect(c0.focus.visible).toBe(true);
    expect(c1.focus.focused?.focusId).toBe("p1-a");
    expect(c1.focus.visible).toBe(false);
  });

  test("validates duplicate adapter keys, auto-unregisters on scope cleanup, and rejects malformed snapshots", () => {
    const showScope = signal(true);
    const value = signal("a");

    const t = setup(() => {
      const ui = useUi();
      ui.registerSnapshotAdapter("root", {
        capture: () => value(),
        restore: (v) => value.set(v),
      });
      return Show(
        () => showScope(),
        () => {
          useUi().registerSnapshotAdapter("child", {
            capture: () => "child-val",
            restore: () => {},
          });
          return Box({ width: 10, height: 10 });
        },
      );
    });

    expect(() =>
      t.ui.registerSnapshotAdapter("root", { capture: () => 0, restore: () => {} }),
    ).toThrow(/duplicate snapshot adapter key "root"/);

    expect(t.ui.snapshot().state).toEqual({ child: "child-val", root: "a" });

    showScope.set(false);
    t.frames();
    expect(t.ui.snapshot().state).toEqual({ root: "a" });

    // Re-mounting child can register the same key cleanly after disposal.
    showScope.set(true);
    t.frames();
    expect(t.ui.snapshot().state).toEqual({ child: "child-val", root: "a" });

    expect(() => t.ui.restore({ version: 2 } as unknown as UiSnapshot)).toThrow(
      /unsupported snapshot version/,
    );
  });

  test("coordinates World rollback (ECS-derived state) with explicit UI snapshot (deferred panel scroll/focus)", () => {
    const HudState = defineBinaryResource("SnapshotHudState", { shopOpen: u32(0), gold: u32(100) });
    const gamePlugin: Plugin = {
      name: "snapshot-test-game",
      build(b) {
        b.resource(HudState);
      },
    };

    const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(assetsPlugin)
        .use(transformPlugin)
        .use(headlessRender())
        .use(textPlugin())
        .use(gamePlugin)
        .use(uiPlugin({ platform })),
    );
    const ui = app.get(UiApi);
    let shopScroll: ScrollNode | undefined;

    ui.mount(
      () => {
        const isOpen = poll(() => app.world.resource(HudState).shopOpen === 1);
        const gold = poll(() => app.world.resource(HudState).gold);
        return FocusScope({}, () =>
          Column({}, [
            Text(() => `Gold: ${gold()}`),
            Show(
              () => isOpen(),
              () =>
                (shopScroll = Scroll(
                  { focusId: "shop-scroll", width: 200, height: 100 },
                  Column({}, [
                    Box({ focusId: "buy-0", height: 50, onPress: () => {} }, Text("Sword")),
                    Box({ focusId: "buy-1", height: 50, onPress: () => {} }, Text("Shield")),
                    Box({ focusId: "buy-2", height: 50, onPress: () => {} }, Text("Potion")),
                    Box({ focusId: "buy-3", height: 50, onPress: () => {} }, Text("Boots")),
                  ]),
                )),
            ),
          ]),
        );
      },
      { safeArea: false },
    );

    const frame = () => {
      platform.clock.advance(STEP * 1000);
      app.step();
      app.frame(STEP);
    };

    // Frame A: open shop in ECS, set gold, scroll shop list, focus buy-2, and snapshot both World + UI.
    app.world.resource(HudState).shopOpen = 1;
    app.world.resource(HudState).gold = 250;
    frame();
    expect(shopScroll).toBeDefined();
    shopScroll!.scroll.scrollTo({ y: 80 }, false);
    ui.focus.set(ui.focus.byId("buy-2")!);
    ui.focus.visible = true;
    frame();

    const worldSnap = app.world.snapshot();
    const uiSnap = ui.snapshot();

    // Verify ECS World rollback leaves UI untouched on its own before calling ui.restore().
    app.world.resource(HudState).shopOpen = 0;
    app.world.resource(HudState).gold = 10;
    frame();
    expect(ui.focus.byId("buy-2")).toBeUndefined();

    // Time-travel scrub back: restore World + restore UI snapshot (panel mounts on next frame!).
    app.world.restore(worldSnap);
    ui.restore(uiSnap);
    frame();

    const findScroll = (node: UiNode): ScrollNode | undefined => {
      if ("scroll" in node && node.focusId === "shop-scroll") return node as ScrollNode;
      for (const ch of node.children) {
        const hit = findScroll(ch);
        if (hit) return hit;
      }
      return undefined;
    };

    expect(app.world.resource(HudState).gold).toBe(250);
    expect(findScroll(ui.root)?.scroll.y()).toBe(80);
    expect(ui.focus.focused?.focusId).toBe("buy-2");
    expect(ui.focus.visible).toBe(true);
  });

  test("restoring snapshot never clobbers scroll offsets via reveal and syncs interaction.focused when target stays the same", () => {
    let scrollEl!: ScrollNode;
    const itemInteraction = createInteraction();
    let item0!: UiNode;

    const t = setup(() =>
      FocusScope(
        {},
        () =>
          (scrollEl = Scroll(
            { focusId: "list-scroll", width: 200, height: 100 },
            Column({}, [
              (item0 = Box({
                focusId: "item-0",
                height: 40,
                interaction: itemInteraction,
                onPress: () => {},
              })),
              Box({ focusId: "item-1", height: 40, onPress: () => {} }),
              Box({ focusId: "item-2", height: 40, onPress: () => {} }),
              Box({ focusId: "item-3", height: 40, onPress: () => {} }),
              Box({ focusId: "item-4", height: 40, onPress: () => {} }),
              Box({ focusId: "item-5", height: 40, onPress: () => {} }),
            ]),
          )),
      ),
    );

    // Focus item-0 (at y = 0), reveal-visible, then scroll far down (y = 120) without moving focus.
    t.ui.focus.set(item0);
    t.ui.focus.visible = true;
    itemInteraction.focused.set(true);
    scrollEl.scroll.scrollTo({ y: 120 }, false);
    t.frames();
    expect(scrollEl.scroll.y()).toBe(120);

    const visibleSnap = t.ui.snapshot();

    // Mutate only visible = false (same focused node!) and scroll back to top.
    t.ui.focus.visible = false;
    itemInteraction.focused.set(false);
    scrollEl.scroll.scrollTo({ y: 0 }, false);
    t.frames();

    // Restore: scroll must return to 120 (not clobbered back to 0 by focus reveal!),
    // AND interaction.focused() must flip back to true even though focus.focused === item0 already.
    t.ui.restore(visibleSnap);
    expect(t.ui.focus.focused).toBe(item0);
    expect(t.ui.focus.visible).toBe(true);
    expect(itemInteraction.focused()).toBe(true);
    expect(scrollEl.scroll.y()).toBe(120);
  });

  test("timeline seek reconciles exiting overlays and paused enter transitions at dt = 0 (C-01)", () => {
    const showHud = signal(false);
    let titleNode!: UiNode;
    let hudNode: UiNode | undefined;

    const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(assetsPlugin)
        .use(transformPlugin)
        .use(headlessRender())
        .use(textPlugin())
        .use(uiPlugin({ platform })),
    );
    const ui = app.get(UiApi);

    const mountTitle = () =>
      ui.mount(() => {
        titleNode = Box(
          {
            style: { opacity: 1 },
            enter: { opacity: 0, x: -120, transition: { duration: 0.4 } },
            exit: { opacity: 0, transition: { duration: 0.4 } },
          },
          Text("Title"),
        );
        return titleNode;
      });

    let disposeTitle = mountTitle();
    app.frame(STEP);
    app.frame(0.5);
    expect(titleNode.paint.opacity).toBe(1);

    // Switch to game HUD: title starts leaving while HUD enters.
    disposeTitle();
    showHud.set(true);
    const disposeHud = ui.mount(() =>
      Show(
        () => showHud(),
        () => {
          hudNode = Box(
            {
              style: { opacity: 1 },
              enter: { opacity: 0, transition: { duration: 0.4 } },
              exit: { opacity: 0, transition: { duration: 0.4 } },
            },
            Text("Wave 1 HUD"),
          );
          return hudNode;
        },
      ),
    );
    app.frame(0.5);
    expect(hudNode?.paint.opacity).toBe(1);

    // Simulate timeline seek back while paused (`realDt = 0`): unmount HUD and remount Title.
    disposeHud();
    disposeTitle = mountTitle();
    app.notifyTimelineSeek(-5);
    app.frame(0);

    // Exiting HUD must not stick in `ui.leaving` or content `painted`, and restored Title must be fully visible.
    expect(ui.leaving.size).toBe(0);
    const contentLayer = titleNode.parent?.parent;
    expect(contentLayer?.painted.length).toBe(1);
    expect(contentLayer?.painted[0]).toBe(titleNode.parent ?? undefined);
    expect(hudNode?.parent?.parent === null).toBe(true);
    expect(titleNode.paint.opacity).toBe(1);
    expect(titleNode.paint.x).toBe(0);

    // Also verify reactive <Show> toggles inside a kept root don't stick in `leaving` at dt = 0 on seek.
    showHud.set(false);
    const disposeShow = ui.mount(() =>
      Show(
        () => showHud(),
        () =>
          (hudNode = Box({
            style: { opacity: 1 },
            exit: { opacity: 0, transition: { duration: 0.4 } },
          })),
      ),
    );
    showHud.set(true);
    app.frame(0.5);
    expect(hudNode?.parent !== null).toBe(true);
    showHud.set(false);
    app.notifyTimelineSeek(-1);
    app.frame(0);
    expect(ui.leaving.size).toBe(0);
    expect(hudNode?.parent === null).toBe(true);

    // Late async/reactive <Show> mount occurring AFTER seek while still paused_idle (dt = 0)
    // must still snap its enter transition and flush the replaced fallback instead of freezing at opacity 0.
    app.setExecutionPhase("paused_idle");
    app.notifyTimelineSeek(5);
    app.frame(0);
    showHud.set(true);
    app.frame(0);
    expect(ui.leaving.size).toBe(0);
    expect(hudNode?.paint.opacity).toBe(1);

    // Once resumed (`playing`), new enter transitions animate normally from their enter start pose.
    showHud.set(false);
    app.setExecutionPhase("playing");
    app.frame(0.016);
    showHud.set(true);
    app.frame(0);
    expect(hudNode?.paint.opacity).toBe(0);

    disposeShow();
    disposeTitle();
  });
});
