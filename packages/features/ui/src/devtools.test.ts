import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineBinaryResource, f32 } from "@takten/ecs";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, MeshWriter, Render, type DebugShape } from "@takten/render";
import { computed, onCleanup, watch } from "@takten/signals";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";

import {
  animated,
  Box,
  clearDebugStyleOverride,
  Column,
  Drawing,
  FocusScope,
  Grid,
  inspect,
  Overlay,
  resolveClipMode,
  Row,
  Scroll,
  setDebugStyleOverride,
  signal,
  Text,
  timeline,
  typewriter,
  UiApi,
  uiPlugin,
  type ScrollNode,
  type UiChild,
  type UiNode,
  type UiTextNode,
} from "./index";
import { createUiDebug, uiDebug } from "./debug";
import { createHotUiRegistry, hotSignal, hotSwap, mountHot, unmountHot } from "./hmr";
import { jsxDEV } from "./jsx-dev-runtime";

const STEP = 1 / 60;

function setupUi(
  view?: () => UiChild,
  options: {
    readonly safeArea?: { top: number; right: number; bottom: number; left: number };
    readonly occluded?: { x: number; y: number; width: number; height: number }[];
  } = {},
) {
  const platform = headlessForTests({
    viewport: {
      width: 800,
      height: 600,
      ...(options.safeArea && { safeArea: options.safeArea }),
      ...(options.occluded && { occluded: options.occluded }),
    },
  });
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
  if (view) ui.mount(view, { safeArea: false });
  frames();
  return { app, platform, ui, frames };
}

describe("Deliverable 1: Rich inspect(node), live debug style overrides, and ui.timeScale", () => {
  test("inspect(node) populates boxModel, paint, targets, tracks, clipMode, canvasGroup, focusable, focused, hit, debugSource, and bound named signals", () => {
    const hp = signal(80, { name: "hp" });
    const hpLabel = computed(() => `HP ${hp()}`, { name: "hpLabel" });
    let inspectedBox!: UiNode;
    let textNode!: UiTextNode;
    let maskBox!: UiNode;
    let cgBox!: UiNode;

    const { ui, frames } = setupUi(() => [
      jsxDEV(
        Box,
        {
          width: 120,
          height: 60,
          margin: 8,
          borderWidth: [1, 2, 3, 4] as const,
          padding: 6,
          x: () => hp(),
          hit: "block" as const,
          focusable: true,
          background: "#224466" as const,
          ref: (n: UiNode) => {
            inspectedBox = n;
          },
        },
        undefined,
        false,
        { fileName: "Hud.tsx", lineNumber: 12, columnNumber: 4 },
      ),
      Text(hpLabel, {
        ref: (n) => {
          textNode = n;
        },
      }),
      Box(
        {
          width: 80,
          height: 80,
          overflow: "hidden",
          rotate: 0.4,
          ref: (n) => {
            maskBox = n;
          },
        },
        Box({ width: 100, height: 100, background: "#ff0000" }),
      ),
      Box(
        {
          width: 80,
          height: 80,
          opacity: 0.5,
          background: "#112233",
          ref: (n) => {
            cgBox = n;
          },
        },
        Box({ width: 40, height: 40, background: "#445566" }),
      ),
    ]);

    ui.focus.set(inspectedBox);
    inspectedBox.animate({ x: 160 }, { duration: 0.5, ease: "linear" });
    frames(6);

    const info = inspect(inspectedBox);
    expect(info.boxModel.width).toBe(120);
    expect(info.boxModel.height).toBe(60);
    expect(info.boxModel.margin).toEqual({ top: 8, right: 8, bottom: 8, left: 8 });
    expect(info.boxModel.border).toEqual({ top: 1, right: 2, bottom: 3, left: 4 });
    expect(info.boxModel.padding).toEqual({ top: 6, right: 6, bottom: 6, left: 6 });
    expect(info.targets.x).toBe(160);
    expect(info.paint.x).toBeGreaterThan(80);
    expect(info.paint.x).toBeLessThan(160);
    expect(info.tracks).toEqual([
      { key: "x", elapsed: info.tracks[0]!.elapsed, duration: 0.5, kind: "tween" },
    ]);
    expect(info.tracks[0]!.elapsed).toBeCloseTo(6 * STEP, 4);
    expect(info.clipMode).toBe("nothing");
    expect(info.canvasGroup).toBe(false);
    expect(info.focusable).toBe(true);
    expect(info.focused).toBe(true);
    expect(info.hit).toBe("block");
    expect(info.debugSource).toEqual({ file: "Hud.tsx", line: 12, column: 4 });
    expect(info.signals).toEqual([{ name: "hp", value: 80 }]);

    hp.set(95);
    frames(1);
    const textInfo = inspect(textNode);
    expect(textInfo.signals).toEqual([{ name: "hpLabel", value: "HP 95" }]);
    expect(inspect(maskBox).clipMode).toBe("mask");
    expect(inspect(cgBox).canvasGroup).toBe(true);
  });

  test("setDebugStyleOverride and clearDebugStyleOverride override live styles without mutating authored styles", () => {
    let box!: UiNode;
    const { frames } = setupUi(() =>
      Box({
        width: 100,
        height: 40,
        background: "#102030",
        padding: 4,
        ref: (n) => {
          box = n;
        },
      }),
    );

    const originalWidth = box.sources.own.width;
    const originalBg = box.sources.own.background;

    setDebugStyleOverride(box, { width: 220, background: "#ff0000" });
    frames();
    expect(box.box.width).toBe(220);
    expect(box.resolved.background).toBe("#ff0000");
    expect(box.sources.own.width).toBe(originalWidth);
    expect(box.sources.own.background).toBe(originalBg);

    // Partial clear of one key keeps other override keys intact.
    setDebugStyleOverride(box, { width: undefined });
    frames();
    expect(box.box.width).toBe(100);
    expect(box.resolved.background).toBe("#ff0000");

    clearDebugStyleOverride(box);
    frames();
    expect(box.box.width).toBe(100);
    expect(box.resolved.background).toBe("#102030");
    expect(box.sources.debug).toBeUndefined();
  });

  test("ui.timeScale clamps >= 0 and scales UI motion tracks, animated, timeline, and typewriter without affecting ECS dt", () => {
    const SimClock = defineBinaryResource("SimClock", { elapsed: f32(0) });
    const simPlugin: Plugin = {
      name: "simClock",
      build(b) {
        b.resource(SimClock).system("update", "simClock", (app) => {
          const clock = app.world.resource(SimClock);
          return (_world, dt) => {
            clock.elapsed += dt;
          };
        });
      },
    };
    const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(headlessRender())
        .use(textPlugin())
        .use(uiPlugin({ platform }))
        .use(simPlugin),
    );
    const ui = app.get(UiApi);

    expect(ui.timeScale()).toBe(1);
    ui.timeScale.set(-2);
    expect(ui.timeScale()).toBe(0);
    ui.timeScale.set(Number.NaN);
    expect(ui.timeScale()).toBe(0);
    ui.timeScale.set(Number.POSITIVE_INFINITY);
    expect(ui.timeScale()).toBe(0);

    let box!: UiNode;
    let label!: UiTextNode;
    let tlTarget!: UiNode;
    const rawNumber = signal(0);
    let smoothed!: () => number;

    ui.mount(() => {
      smoothed = animated(rawNumber, { duration: 1, ease: "linear" });
      return [
        Box({
          width: 50,
          height: 50,
          ref: (n) => {
            box = n;
          },
        }),
        Box({
          width: 50,
          height: 50,
          ref: (n) => {
            tlTarget = n;
          },
        }),
        Text("ABCDEFGH", {
          ref: (n) => {
            label = n;
          },
        }),
      ];
    });
    app.frame(STEP);

    // Pause UI motion with timeScale = 0 while ECS simulation still advances normally.
    ui.timeScale.set(0);
    box.animate({ x: 100 }, { duration: 1, ease: "linear" });
    rawNumber.set(100);
    const tl = timeline([[tlTarget, { x: 100 }, { duration: 1, ease: "linear" }]]);
    const typing = typewriter(label, { speed: 10 });

    const simBefore = app.world.resource(SimClock).elapsed;
    for (let i = 0; i < 15; i++) app.frame(STEP);
    expect(app.world.resource(SimClock).elapsed - simBefore).toBeCloseTo(15 * STEP, 5);
    expect(box.paint.x).toBe(0);
    expect(Number.isNaN(box.paint.x)).toBe(false);
    expect(box.tracks[0]!.poolTime).toBe(0);
    expect(smoothed()).toBe(0);
    expect(tlTarget.paint.x).toBe(0);
    expect(label.text.visibleCharacters).toBe(0);

    // Fractional timeScale = 0.25 advances at quarter speed.
    ui.timeScale.set(0.25);
    for (let i = 0; i < 24; i++) app.frame(STEP);
    // 24 * (1/60) * 0.25 = 0.1s -> x should be ~10.
    expect(box.paint.x).toBeCloseTo(10, 1);
    expect(smoothed()).toBeCloseTo(10, 1);
    expect(tlTarget.paint.x).toBeCloseTo(10, 1);
    expect(label.text.visibleCharacters).toBe(1);

    // timeScale = 0.5
    ui.timeScale.set(0.5);
    for (let i = 0; i < 24; i++) app.frame(STEP);
    // + 24 * (1/60) * 0.5 = +0.2s -> total 0.3s -> x ~30.
    expect(box.paint.x).toBeCloseTo(30, 1);

    tl.stop();
    typing.stop();
  });
});

describe("Deliverable 2: Viewport uiDebug overlay layer", () => {
  test("draws toggleable boxModel, flexGrid, focusGraph, safeArea, and perfWarnings", () => {
    const platform = headlessForTests({
      viewport: {
        width: 800,
        height: 600,
        safeArea: { top: 24, right: 0, bottom: 16, left: 0 },
        occluded: [{ x: 680, y: 10, width: 100, height: 32 }],
      },
    });
    const controller = createUiDebug();
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(headlessRender())
        .use(textPlugin())
        .use(uiPlugin({ platform })),
    );
    const ui = app.get(UiApi);
    const render = app.get(Render);

    let selectedBox!: UiNode;
    let btnA!: UiNode;
    let btnB!: UiNode;
    ui.mount(
      () =>
        Column({ width: 600, height: 400, gap: 12 }, [
          Row({ gap: 10 }, [
            Box({
              width: 100,
              height: 40,
              margin: 6,
              borderWidth: 2,
              padding: 4,
              grow: 1,
              focusable: true,
              onPress() {},
              ref: (n) => {
                selectedBox = n;
                btnA = n;
              },
            }),
            Box({
              width: 100,
              height: 40,
              focusable: true,
              onPress() {},
              ref: (n) => {
                btnB = n;
              },
            }),
          ]),
          Grid({ columns: 2, columnGap: 8, rowGap: 8, width: 200, height: 80 }, [
            Box({ height: 30 }),
            Box({ height: 30 }),
          ]),
          FocusScope({}, [Box({ width: 50, height: 30, focusable: true, onPress() {} })]),
          Box(
            { width: 60, height: 60, overflow: "hidden", rotate: 0.3 },
            Box({ width: 80, height: 80, background: "#ff0000" }),
          ),
          Box(
            { width: 60, height: 60, opacity: 0.5, background: "#112233" },
            Box({ width: 30, height: 30, background: "#445566" }),
          ),
        ]),
      { safeArea: false },
    );

    controller.setTarget(selectedBox);
    ui.focus.set(btnA);

    const captured: DebugShape[] = [];
    const origRect = render.debug.rect.bind(render.debug);
    const origLine = render.debug.line.bind(render.debug);
    const origText = render.debug.text.bind(render.debug);
    render.debug.rect = (x, y, w, h, s) => {
      captured.push({
        kind: "path",
        color: s?.color ?? 0x00ff66,
        alpha: s?.alpha ?? 1,
        width: s?.width ?? 1,
        fill: s?.fill ?? false,
        screen: s?.screen ?? false,
        points: [x, y, x + w, y, x + w, y + h, x, y + h],
        closed: true,
        radius: 0,
        text: "",
        size: 0,
      });
      origRect(x, y, w, h, s);
    };
    render.debug.line = (x1, y1, x2, y2, s) => {
      captured.push({
        kind: "path",
        color: s?.color ?? 0x00ff66,
        alpha: s?.alpha ?? 1,
        width: s?.width ?? 1,
        fill: s?.fill ?? false,
        screen: s?.screen ?? false,
        points: [x1, y1, x2, y2],
        closed: false,
        radius: 0,
        text: "",
        size: 0,
      });
      origLine(x1, y1, x2, y2, s);
    };
    render.debug.text = (x, y, text, s) => {
      captured.push({
        kind: "text",
        color: s?.color ?? 0x00ff66,
        alpha: s?.alpha ?? 1,
        width: 1,
        fill: false,
        screen: s?.screen ?? false,
        points: [x, y],
        closed: false,
        radius: 0,
        text,
        size: s?.size ?? 12,
      });
      origText(x, y, text, s);
    };

    const parts = controller.layer.create(app);
    expect(parts).toBeDefined();
    expect(uiDebug.name).toBe("ui");
    expect(uiDebug.create(app)).toBeDefined();

    app.frame(STEP);
    parts!.draw!(render.debug);
    expect(captured.length).toBeGreaterThan(0);
    expect(captured.every((s) => s.screen)).toBe(true);
    // Box model colors: orange margin (0xffa94d), yellow border (0xffd166), green padding (0x5fe08c), blue content (0x4da6ff).
    expect(captured.some((s) => s.color === 0xffa94d && s.fill)).toBe(true);
    expect(captured.some((s) => s.color === 0xffd166)).toBe(true);
    expect(captured.some((s) => s.color === 0x5fe08c && s.fill)).toBe(true);
    expect(captured.some((s) => s.color === 0x4da6ff && s.fill)).toBe(true);
    // Flex/Grid labels and lines.
    expect(captured.some((s) => s.kind === "text" && s.text.includes("G:1"))).toBe(true);
    expect(captured.some((s) => s.color === 0xb48cff)).toBe(true);
    // Safe area & occlusion.
    expect(captured.some((s) => s.color === 0x35c4c4)).toBe(true);
    expect(captured.some((s) => s.color === 0xff9f43 && s.fill)).toBe(true);
    // Perf warnings for stencil mask and CanvasGroup RT.
    expect(captured.some((s) => s.kind === "text" && s.text === "MASK")).toBe(true);
    expect(captured.some((s) => s.kind === "text" && s.text === "RT")).toBe(true);

    // Focus graph directional arrows and active FocusScope boundary.
    controller.setOverlay("boxModel", false);
    controller.setOverlay("flexGrid", false);
    controller.setOverlay("safeArea", false);
    controller.setOverlay("perfWarnings", false);
    captured.length = 0;
    parts!.draw!(render.debug);
    expect(captured.some((s) => s.color === 0xb48cff)).toBe(true);

    // Turning off all sub-overlays emits 0 shapes.
    expect(controller.toggle("focusGraph")).toBe(false);
    captured.length = 0;
    parts!.draw!(render.debug);
    expect(captured).toHaveLength(0);
    void btnB;
  });
});

describe("Deliverable 3: Stateful UI HMR runtime", () => {
  test("mountHot + hotSwap preserves signals, open Modal state, and Scroll offsets while disposing old owners cleanly", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    let oldCleanups = 0;
    let oldWatcherRuns = 0;
    let newWatcherRuns = 0;
    let scrollNode!: ScrollNode;

    const dispose = registry.mountHot(
      ui,
      "hud",
      () => {
        const count = hotSignal(1, { name: "count" });
        const modalOpen = hotSignal(false, { name: "modalOpen" });
        const slotSignal = hotSignal("alpha");
        const removedLater = hotSignal("temp", { name: "removedLater" });
        void removedLater;

        onCleanup(() => {
          oldCleanups++;
        });
        const label = computed(() => {
          oldWatcherRuns++;
          return `Old ${count()} ${slotSignal()}`;
        });

        return Column({ width: 400, height: 300 }, [
          Text(label),
          Scroll(
            {
              focusId: "main-scroll",
              width: 200,
              height: 100,
              ref: (n) => {
                scrollNode = n;
              },
            },
            Column(
              {},
              Array.from({ length: 10 }, (_, i) => Box({ width: 180, height: 40 }, `Row ${i}`)),
            ),
          ),
          Overlay(modalOpen, () => FocusScope({}, Box({ width: 100, height: 60 }, "ModalBody"))),
          Box({
            width: 40,
            height: 20,
            onPress() {
              count.set(42);
              modalOpen.set(true);
              slotSignal.set("beta");
            },
          }),
        ]);
      },
      undefined,
      { safeArea: false },
    );
    frames();

    // Mutate state & scroll position before hot swap.
    const view = ui.root.children[0]!.children[0]!;
    const trigger = view.children[0]!.children[2]!;
    trigger.on.onPress?.();
    scrollNode.scroll.scrollTo({ y: 120 }, false);
    frames();

    expect(scrollNode.scroll.y()).toBe(120);
    expect(oldWatcherRuns).toBe(3);

    let swappedScroll!: ScrollNode;
    let swappedCount!: number;
    let swappedCountSignal!: ReturnType<typeof hotSignal<number>>;
    let swappedSlot!: string;
    let swappedRemoved!: string;
    let swappedModalOpen!: boolean;

    registry.hotSwap("hud", () => {
      const count = hotSignal(0, { name: "count" });
      const modalOpen = hotSignal(false, { name: "modalOpen" });
      const slotSignal = hotSignal("default");
      swappedCountSignal = count;
      swappedCount = count.peek();
      swappedModalOpen = modalOpen.peek();
      swappedSlot = slotSignal.peek();

      const label = computed(() => {
        newWatcherRuns++;
        return `New ${count()} ${slotSignal()}`;
      });

      return Column({ width: 400, height: 300 }, [
        Text(label),
        Scroll(
          {
            focusId: "main-scroll",
            width: 200,
            height: 100,
            ref: (n) => {
              swappedScroll = n;
            },
          },
          Column(
            {},
            Array.from({ length: 10 }, (_, i) => Box({ width: 180, height: 40 }, `NewRow ${i}`)),
          ),
        ),
        Overlay(modalOpen, () => FocusScope({}, Box({ width: 100, height: 60 }, "NewModalBody"))),
      ]);
    });
    frames();

    expect(oldCleanups).toBe(1);
    expect(swappedCount).toBe(42);
    expect(swappedModalOpen).toBe(true);
    expect(swappedSlot).toBe("beta");
    expect(swappedScroll.scroll.y()).toBe(120);
    expect(swappedScroll.children[0]!.scrollY).toBe(120);
    expect(newWatcherRuns).toBe(1);
    // Old watcher did not re-run when count mutated after swap, while new watcher updates cleanly.
    const prevOldRuns = oldWatcherRuns;
    swappedCountSignal.set(43);
    frames();
    expect(oldWatcherRuns).toBe(prevOldRuns);
    expect(newWatcherRuns).toBe(2);
    expect(JSON.stringify(inspect(ui.root))).toContain("NewModalBody");

    // Removed key "removedLater" was pruned, so re-adding it gets its new initial value.
    registry.hotSwap("hud", () => {
      const readded = hotSignal("fresh", { name: "removedLater" });
      swappedRemoved = readded.peek();
      return Box({ width: 100, height: 50 });
    });
    frames();
    expect(swappedRemoved).toBe("fresh");
    expect(oldWatcherRuns).toBe(prevOldRuns);

    dispose();
    expect(registry.has("hud")).toBe(false);
  });

  test("hotSwap surfaces factory errors explicitly without corrupting existing UI or preserved signals", () => {
    const { ui, frames } = setupUi();
    mountHot(
      ui,
      "panel",
      () => {
        const val = hotSignal(7, { name: "val" });
        return Text(() => `Alive:${val()}`);
      },
      undefined,
      { safeArea: false },
    );
    frames();
    expect(JSON.stringify(inspect(ui.root))).toContain("Alive:7");

    expect(() =>
      hotSwap("panel", () => {
        hotSignal(999, { name: "val" });
        Box({ width: 20, height: 20 });
        throw new Error("boom in factory");
      }),
    ).toThrow("boom in factory");

    frames();
    expect(JSON.stringify(inspect(ui.root))).toContain("Alive:7");
    expect(JSON.stringify(inspect(ui.root))).not.toContain("999");

    // Subsequent valid swap still recovers preserved state cleanly.
    let recovered = 0;
    hotSwap("panel", () => {
      const val = hotSignal(0, { name: "val" });
      recovered = val();
      return Text(() => `Recovered:${val()}`);
    });
    frames();
    expect(recovered).toBe(7);
    expect(JSON.stringify(inspect(ui.root))).toContain("Recovered:7");

    unmountHot("panel");
    expect(() => hotSwap("panel", () => Box({ width: 10, height: 10 }))).toThrow(
      '[ui/hmr] no active hot mount registered for "panel"',
    );
  });

  test("MF-1: reading hotSignal directly inside mountHot factory runs factory once without unmounting", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    let factoryRuns = 0;
    let countSig!: ReturnType<typeof hotSignal<number>>;

    const dispose = registry.mountHot(
      ui,
      "hud",
      () => {
        factoryRuns++;
        const n = hotSignal(0, { key: "n" });
        countSig = n;
        const snapshot = n();
        return Text(() => `${snapshot}:${n()}`);
      },
      undefined,
      { safeArea: false },
    );
    frames();
    expect(factoryRuns).toBe(1);
    expect(registry.has("hud")).toBe(true);
    expect(JSON.stringify(inspect(ui.root))).toContain("0:0");

    countSig.set(1);
    frames();
    expect(factoryRuns).toBe(1);
    expect(registry.has("hud")).toBe(true);
    expect(JSON.stringify(inspect(ui.root))).toContain("0:1");

    let swappedRuns = 0;
    let postSwapVal = -1;
    registry.hotSwap("hud", () => {
      swappedRuns++;
      const n = hotSignal(0, { key: "n" });
      postSwapVal = n();
      return Text(() => `swapped:${n()}`);
    });
    frames();
    expect(swappedRuns).toBe(1);
    expect(postSwapVal).toBe(1);
    expect(JSON.stringify(inspect(ui.root))).toContain("swapped:1");

    dispose();
    expect(registry.has("hud")).toBe(false);
  });

  test("MF-2: throwing hotSwap rolls back staged hotSignal writes so live state stays untouched", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    let liveVal!: ReturnType<typeof hotSignal<number>>;

    registry.mountHot(
      ui,
      "panel",
      () => {
        liveVal = hotSignal(7, { key: "val" });
        return Text(() => `alive:${liveVal()}`);
      },
      undefined,
      { safeArea: false },
    );
    frames();
    expect(liveVal.peek()).toBe(7);

    expect(() =>
      registry.hotSwap("panel", () => {
        const val = hotSignal(0, { key: "val" });
        val.update((x) => x + 1);
        expect(val.peek()).toBe(8);
        throw new Error("boom after signal write");
      }),
    ).toThrow("boom after signal write");

    frames();
    expect(liveVal.peek()).toBe(7);
    expect(JSON.stringify(inspect(ui.root))).toContain("alive:7");
    expect(JSON.stringify(inspect(ui.root))).not.toContain("alive:8");

    // A non-throwing hotSwap commits staged writes cleanly.
    registry.hotSwap("panel", () => {
      const val = hotSignal(0, { key: "val" });
      val.update((x) => x + 3);
      return Text(() => `committed:${val()}`);
    });
    frames();
    expect(liveVal.peek()).toBe(10);
    expect(JSON.stringify(inspect(ui.root))).toContain("committed:10");
  });

  test("MF-3: multiple hot mounts with portals and identical focusIds isolate scroll restore and exit", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    const open1 = signal(true, { name: "open1" });
    const open2 = signal(true, { name: "open2" });
    let m1ModalScroll!: ScrollNode;
    let m2ModalScroll!: ScrollNode;

    const mountView = (
      open: ReturnType<typeof signal<boolean>>,
      onScroll: (n: ScrollNode) => void,
      tag: string,
    ) =>
      Overlay(open, () =>
        FocusScope(
          {},
          Scroll(
            { focusId: "same", scroll: "both", width: 100, height: 100, ref: onScroll },
            Box(
              { width: 300, height: 300, exit: { opacity: 0, transition: { duration: 0.3 } } },
              Text(tag),
            ),
          ),
        ),
      );

    registry.mountHot(
      ui,
      "m1",
      () => mountView(open1, (n) => (m1ModalScroll = n), "Mount1"),
      undefined,
      {
        safeArea: false,
      },
    );
    registry.mountHot(
      ui,
      "m2",
      () => mountView(open2, (n) => (m2ModalScroll = n), "Mount2"),
      undefined,
      {
        safeArea: false,
      },
    );
    frames();

    m1ModalScroll.scroll.scrollTo({ x: 15, y: 45 }, false);
    m2ModalScroll.scroll.scrollTo({ x: 75, y: 135 }, false);
    frames();
    expect(m1ModalScroll.scroll.x()).toBe(15);
    expect(m1ModalScroll.scroll.y()).toBe(45);
    expect(m2ModalScroll.scroll.x()).toBe(75);
    expect(m2ModalScroll.scroll.y()).toBe(135);

    let m1SwappedScroll!: ScrollNode;
    registry.hotSwap("m1", () => mountView(open1, (n) => (m1SwappedScroll = n), "Mount1-Swapped"));
    frames();

    expect(m1SwappedScroll.scroll.x()).toBe(15);
    expect(m1SwappedScroll.scroll.y()).toBe(45);
    expect(m2ModalScroll.disposed).toBe(false);
    expect(m2ModalScroll.scroll.x()).toBe(75);
    expect(m2ModalScroll.scroll.y()).toBe(135);
    expect(JSON.stringify(inspect(ui.root))).toContain("Mount2");
    expect(JSON.stringify(inspect(ui.root))).toContain("Mount1-Swapped");
  });

  test("MF-4: dynamic signal bindings prune dropped branch dependencies and clear on dispose", () => {
    const { ui, frames } = setupUi();
    const choose = signal(true, { name: "choose" });
    const branchA = signal("alpha", { name: "branchA" });
    const branchB = signal("beta", { name: "branchB" });
    let textNode!: UiTextNode;

    const unmount = ui.mount(
      () =>
        Text(() => (choose() ? branchA() : branchB()), {
          ref: (n) => {
            textNode = n;
          },
        }),
      { safeArea: false },
    );
    frames();

    expect(inspect(textNode).signals?.map((s) => s.name)).toEqual(["choose", "branchA"]);

    choose.set(false);
    frames();
    expect(inspect(textNode).signals?.map((s) => s.name)).toEqual(["choose", "branchB"]);

    unmount();
    expect(textNode.disposed).toBe(true);
    expect(textNode.signalBindings).toBeUndefined();
    expect(textNode.signals).toBeUndefined();
  });

  test("MF-5: uiDebug suppresses ancestor-hidden targets and auto-clears disposed refs", () => {
    const { app, ui, frames } = setupUi();
    const render = app.get(Render);
    const showParent = signal(true, { name: "showParent" });
    let childBtn!: UiNode;
    const ctrl = createUiDebug({
      flexGrid: false,
      focusGraph: true,
      safeArea: false,
      perfWarnings: false,
      boxModel: true,
    });

    const unmount = ui.mount(
      () =>
        Box(
          {
            width: 200,
            height: 120,
            style: () => ({ display: showParent() ? "flex" : "none" }),
          },
          Box({
            width: 80,
            height: 40,
            focusable: true,
            onPress: () => {},
            ref: (n) => {
              childBtn = n;
            },
          }),
        ),
      { safeArea: false },
    );
    frames();
    ctrl.setTarget(childBtn, childBtn);

    let shapeCount = 0;
    const origRect = render.debug.rect.bind(render.debug);
    const origLine = render.debug.line.bind(render.debug);
    const origCircle = render.debug.circle.bind(render.debug);
    const origText = render.debug.text.bind(render.debug);
    render.debug.rect = (...args) => {
      shapeCount++;
      origRect(...args);
    };
    render.debug.line = (...args) => {
      shapeCount++;
      origLine(...args);
    };
    render.debug.circle = (...args) => {
      shapeCount++;
      origCircle(...args);
    };
    render.debug.text = (...args) => {
      shapeCount++;
      origText(...args);
    };

    ctrl.draw(ui, render.debug);
    expect(shapeCount).toBeGreaterThan(0);

    // Hiding the ancestor via display: "none" hides both boxModel and focus overlays for child.
    showParent.set(false);
    frames();
    shapeCount = 0;
    ctrl.draw(ui, render.debug);
    expect(shapeCount).toBe(0);

    unmount();
    expect(ctrl.selected).toBeUndefined();
    expect(ctrl.hovered).toBeUndefined();
  });

  test("overflow follows drawing geometry inside a fixed, translated layout", () => {
    const { ui, frames } = setupUi();
    const extent = signal(0);
    const radius = signal(0);
    let window!: UiNode;
    ui.mount(
      () =>
        (window = Box(
          { width: 100, height: 100, overflow: "hidden", radius, scale: 4 },
          Box(
            { x: 20, y: 20, width: 20, height: 20 },
            Drawing({
              width: 20,
              height: 20,
              draw() {
                if (!extent()) return;
                const mesh = new MeshWriter();
                mesh.rect(-extent(), -extent(), 10, 10, 0, 0, 1, 1);
                return mesh.build();
              },
            }),
          ),
        )),
      { safeArea: false },
    );
    frames();
    expect(resolveClipMode(window)).toBe("nothing");
    extent.set(19);
    frames();
    expect(resolveClipMode(window)).toBe("nothing");
    extent.set(20);
    frames();
    expect(resolveClipMode(window)).toBe("nothing");
    extent.set(20.5);
    frames();
    expect(resolveClipMode(window)).toBe("mask");
    extent.set(0);
    frames();
    expect(resolveClipMode(window)).toBe("nothing");
    radius.set(15);
    extent.set(15.75);
    frames();
    expect(resolveClipMode(window)).toBe("mask");
    extent.set(4);
    frames();
    expect(resolveClipMode(window)).toBe("sdf");
  });

  test("a fractional overhang of a nested clip still checks the drawing against its ancestor", () => {
    const { ui, frames } = setupUi();
    const offset = signal(-0.5);
    const radius = signal(0);
    let outer!: UiNode;
    ui.mount(
      () =>
        (outer = Box(
          { width: 100, height: 100, overflow: "hidden", radius, scale: 4 },
          Box(
            { x: offset, y: offset, width: 20, height: 20, overflow: "hidden" },
            Drawing({
              width: 20,
              height: 20,
              draw() {
                const mesh = new MeshWriter();
                mesh.rect(0, 0, 10, 10, 0, 0, 1, 1);
                return mesh.build();
              },
            }),
          ),
        )),
      { safeArea: false },
    );
    frames();
    expect(resolveClipMode(outer)).toBe("mask");
    radius.set(15);
    offset.set(4.25);
    frames();
    expect(resolveClipMode(outer)).toBe("mask");
    offset.set(4.5);
    frames();
    expect(resolveClipMode(outer)).toBe("sdf");
  });

  test("a mirrored inner window exposes the opposite corner to the outer clip", () => {
    const { ui, frames } = setupUi();
    const scaleX = signal(1);
    const windowStyle = {
      width: 100,
      height: 100,
      overflow: "hidden",
      radius: [30, 0, 0, 0],
    } as const;
    let outer!: UiNode;
    ui.mount(
      () =>
        (outer = Box(
          windowStyle,
          Box(
            { ...windowStyle, scaleX },
            Drawing({
              width: 25,
              height: 20,
              draw() {
                const mesh = new MeshWriter();
                mesh.rect(75, 0, 100, 20, 0, 0, 1, 1);
                return mesh.build();
              },
            }),
          ),
        )),
      { safeArea: false },
    );
    frames();
    expect(resolveClipMode(outer)).toBe("sdf");
    scaleX.set(-1);
    frames();
    expect(resolveClipMode(outer)).toBe("mask");
  });

  test("MF-6: headless resolveClipMode classifies square overflow as sdf, contained as nothing, rotated as mask", () => {
    const { ui, frames } = setupUi();
    let squareOverflow!: UiNode;
    let contained!: UiNode;
    let rotatedClip!: UiNode;

    ui.mount(
      () =>
        Row({ width: 400, height: 200 }, [
          Box(
            {
              width: 100,
              height: 80,
              overflow: "hidden",
              ref: (n) => (squareOverflow = n),
            },
            Box({ width: 160, height: 100, background: "#223344" }),
          ),
          Box(
            {
              width: 100,
              height: 80,
              overflow: "hidden",
              ref: (n) => (contained = n),
            },
            Box({ width: 60, height: 40, background: "#445566" }),
          ),
          Box(
            {
              width: 100,
              height: 80,
              overflow: "hidden",
              rotate: 0.3,
              ref: (n) => (rotatedClip = n),
            },
            Box({ width: 140, height: 100, background: "#778899" }),
          ),
        ]),
      { safeArea: false },
    );
    frames();

    expect(resolveClipMode(squareOverflow)).toBe("sdf");
    expect(inspect(squareOverflow).clipMode).toBe("sdf");
    expect(resolveClipMode(contained)).toBe("nothing");
    expect(inspect(contained).clipMode).toBe("nothing");
    expect(resolveClipMode(rotatedClip)).toBe("mask");
    expect(inspect(rotatedClip).clipMode).toBe("mask");
  });

  test("R3-MF-1: post-swap updates on replacement hotSignal update live signal, read, peek, and text", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    let originalHandle!: ReturnType<typeof hotSignal<number>>;

    registry.mountHot(
      ui,
      "counter",
      () => {
        originalHandle = hotSignal(7, { key: "count" });
        return Text(() => `v:${originalHandle()}`);
      },
      undefined,
      { safeArea: false },
    );
    frames();
    expect(originalHandle()).toBe(7);

    let replacementHandle!: ReturnType<typeof hotSignal<number>>;
    registry.hotSwap("counter", () => {
      replacementHandle = hotSignal(0, { key: "count" });
      replacementHandle.update((x) => x + 1);
      return Text(() => `v:${replacementHandle()}`);
    });
    frames();
    expect(originalHandle.peek()).toBe(8);
    expect(replacementHandle()).toBe(8);
    expect(replacementHandle.peek()).toBe(8);
    expect(JSON.stringify(inspect(ui.root))).toContain("v:8");

    replacementHandle.update((x) => x + 1);
    frames();
    expect(originalHandle()).toBe(9);
    expect(replacementHandle()).toBe(9);
    expect(replacementHandle.peek()).toBe(9);
    expect(JSON.stringify(inspect(ui.root))).toContain("v:9");
  });

  test("R3-MF-2: back-to-back hotSwap calls before layout preserve unconsumed scroll offset", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    let initialScroll!: ScrollNode;

    const makeList = (onScroll: (node: ScrollNode) => void, label: string) =>
      Scroll(
        { focusId: "feed", width: 200, height: 100, ref: onScroll },
        Column(
          {},
          Array.from({ length: 12 }, (_, i) =>
            Box({ width: 180, height: 40 }, Text(`${label}:${i}`)),
          ),
        ),
      );

    registry.mountHot(ui, "feedMount", () => makeList((n) => (initialScroll = n), "A"), undefined, {
      safeArea: false,
    });
    frames();

    initialScroll.scroll.scrollTo({ y: 75 }, false);
    frames();
    expect(initialScroll.scroll.y()).toBe(75);

    let firstSwapScroll!: ScrollNode;
    let secondSwapScroll!: ScrollNode;
    registry.hotSwap("feedMount", () => makeList((n) => (firstSwapScroll = n), "B"));
    // Swap again synchronously before layout runs for the first swap.
    registry.hotSwap("feedMount", () => makeList((n) => (secondSwapScroll = n), "C"));
    frames();

    expect(firstSwapScroll.disposed).toBe(true);
    expect(secondSwapScroll.scroll.y()).toBe(75);
    expect(secondSwapScroll.children[0]!.scrollY).toBe(75);
    expect(JSON.stringify(inspect(ui.root))).toContain("C:0");
  });

  test("R3-MF-3: headless inspect propagates ancestor rotation to clipping children", () => {
    const { ui, frames } = setupUi();
    let childClip!: UiNode;

    ui.mount(
      () =>
        Box(
          { width: 200, height: 200, rotate: 0.25 },
          Box(
            { width: 80, height: 80, overflow: "hidden", ref: (n) => (childClip = n) },
            Box({ width: 110, height: 110, background: "#334455" }),
          ),
        ),
      { safeArea: false },
    );
    frames();

    expect(resolveClipMode(childClip)).toBe("mask");
    expect(inspect(childClip).clipMode).toBe("mask");
  });

  test("R4-MF-1a: net-zero staged hotSignal write (7 -> 8 -> 7) syncs replacement text to committed 7 and tracks subsequent updates", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    let liveSig!: ReturnType<typeof hotSignal<number>>;

    registry.mountHot(
      ui,
      "netZero",
      () => {
        liveSig = hotSignal(7, { key: "val" });
        return Text(() => `nz:${liveSig()}`);
      },
      undefined,
      { safeArea: false },
    );
    frames();
    expect(JSON.stringify(inspect(ui.root))).toContain("nz:7");

    let repSig!: ReturnType<typeof hotSignal<number>>;
    registry.hotSwap("netZero", () => {
      repSig = hotSignal(0, { key: "val" });
      repSig.set(8);
      const view = Text(() => `nz:${repSig()}`);
      repSig.set(7);
      return view;
    });
    frames();

    expect(liveSig()).toBe(7);
    expect(repSig()).toBe(7);
    expect(repSig.peek()).toBe(7);
    expect(JSON.stringify(inspect(ui.root))).toContain("nz:7");
    expect(JSON.stringify(inspect(ui.root))).not.toContain("nz:8");

    repSig.set(9);
    frames();
    expect(liveSig()).toBe(9);
    expect(JSON.stringify(inspect(ui.root))).toContain("nz:9");
  });

  test("R4-MF-1b: custom equality rejection during staged commit reverts replacement text to live value", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    const pairEqual = (a: number, b: number) => Math.floor((a - 1) / 2) === Math.floor((b - 1) / 2);
    let liveSig!: ReturnType<typeof hotSignal<number>>;

    registry.mountHot(
      ui,
      "eqReject",
      () => {
        liveSig = hotSignal(7, { key: "val", equals: pairEqual });
        return Text(() => `eq:${liveSig()}`);
      },
      undefined,
      { safeArea: false },
    );
    frames();
    expect(JSON.stringify(inspect(ui.root))).toContain("eq:7");

    let repSig!: ReturnType<typeof hotSignal<number>>;
    registry.hotSwap("eqReject", () => {
      repSig = hotSignal(0, { key: "val", equals: pairEqual });
      repSig.set(8);
      return Text(() => `eq:${repSig()}`);
    });
    frames();

    expect(liveSig()).toBe(7);
    expect(repSig()).toBe(7);
    expect(repSig.peek()).toBe(7);
    expect(JSON.stringify(inspect(ui.root))).toContain("eq:7");
    expect(JSON.stringify(inspect(ui.root))).not.toContain("eq:8");

    // A non-equal write after commit still updates live signal and text.
    repSig.set(9);
    frames();
    expect(liveSig()).toBe(9);
    expect(JSON.stringify(inspect(ui.root))).toContain("eq:9");
  });

  test("R5-MF-1: per-signal keyed reactive staging isolates watcher writing derived hotSignal without flush loop", () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    let latestSource!: ReturnType<typeof hotSignal<number>>;

    const factory = () => {
      const source = hotSignal(7, { key: "source" });
      const derived = hotSignal(0, { key: "derived" });
      latestSource = source;
      watch(() => derived.set(source() * 2));
      return Text(() => `${source()}:${derived()}`);
    };

    registry.mountHot(ui, "coupled", factory, undefined, { safeArea: false });
    frames();
    expect(JSON.stringify(inspect(ui.root))).toContain("7:14");

    registry.hotSwap("coupled", factory);
    frames();
    expect(JSON.stringify(inspect(ui.root))).toContain("7:14");

    latestSource.set(10);
    frames();
    expect(JSON.stringify(inspect(ui.root))).toContain("10:20");
  });

  test("R6-MF-1: committed swap releases staged signal payload for GC when live signal advances while mounted", async () => {
    const { ui, frames } = setupUi();
    const registry = createHotUiRegistry();
    type Payload = { readonly label: string; readonly bytes: Uint8Array };
    let latest!: ReturnType<typeof hotSignal<Payload>>;
    let stagedRef!: WeakRef<Payload>;

    const stagePayload = () => {
      const payload: Payload = { label: "staged", bytes: new Uint8Array(1024 * 1024) };
      stagedRef = new WeakRef(payload);
      latest.set(payload);
    };

    registry.mountHot(
      ui,
      "hud",
      () => {
        const state = hotSignal<Payload>({ label: "init", bytes: new Uint8Array() }, { key: "p" });
        return Text(() => state().label);
      },
      undefined,
      { safeArea: false },
    );
    frames();

    registry.hotSwap("hud", () => {
      const state = hotSignal<Payload>(
        { label: "replacement", bytes: new Uint8Array() },
        { key: "p" },
      );
      latest = state;
      stagePayload();
      return Text(() => state().label);
    });
    frames();
    expect(latest.peek().label).toBe("staged");

    const setNext = () => latest.set({ label: "current", bytes: new Uint8Array() });
    setNext();
    frames();
    expect(latest.peek().label).toBe("current");
    expect(JSON.stringify(inspect(ui.root))).toContain("current");

    for (let i = 0; i < 8; i++) {
      await Bun.sleep(0);
      Bun.gc(true);
    }
    expect(stagedRef.deref()).toBeUndefined();
    registry.clear();
  });
});
