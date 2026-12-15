import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";

import { configureLogging, ringSink } from "@takten/log";

import {
  animate,
  batch,
  Box,
  Column,
  Follow,
  inspect,
  Scroll,
  Show,
  signal,
  Text,
  UiApi,
  uiPlugin,
  watch,
  type Color,
  type ScrollNode,
  type UiChild,
  type UiNode,
} from "./index";

const STEP = 1 / 60;

function setup(view: () => UiChild) {
  const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
  const app = buildTestApp(
    createApp()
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
  ui.mount(view, { safeArea: false });
  frames();
  const pointer = (x: number, y: number) =>
    platform.input.emit({ type: "pointermove", id: 1, pointerType: "mouse", x, y, buttons: 0 });
  return { ui, frames, pointer };
}

describe("motion and signals", () => {
  test("hundreds of running animations wake no signal, resolve no style and lay nothing out", () => {
    const shared = signal<Color>("#334455");
    const rows: UiNode[] = [];
    let bindingRuns = 0;
    let watchRuns = 0;
    const { ui, frames } = setup(() => {
      watch(() => void (shared(), watchRuns++));
      return Column(
        {},
        Array.from({ length: 666 }, () =>
          Box({
            width: 40,
            height: 1,
            background: () => (bindingRuns++, shared()),
            ref: (n) => void rows.push(n),
          }),
        ),
      );
    });
    for (const row of rows)
      row.animate({ x: [0, 64] }, { duration: 1, ease: "linear", loop: "alternate" });
    frames();
    const resolved = rows.map((r) => r.resolved);
    const [binding, watched] = [bindingRuns, watchRuns];
    let placements = 0;
    let x = rows[0]!.paint.x;
    for (let i = 0; i < 60; i++) {
      frames();
      placements += ui.lastPlacements;
      expect(rows[0]!.paint.x).not.toBe(x);
      x = rows[0]!.paint.x;
    }
    expect(placements).toBe(0);
    expect([bindingRuns, watchRuns]).toEqual([binding, watched]);
    expect(rows.every((r, i) => r.resolved === resolved[i])).toBe(true);
  });

  test("a bound value that changes mid-transition goes on from where it is drawn, at the speed it has", () => {
    const target = signal(1);
    let node!: UiNode;
    const { frames } = setup(
      () => (node = Box({ width: 100, height: 100, transition: "spring", opacity: target })),
    );
    target.set(0);
    frames(6);
    const instant = 1e-5;
    const speed = () => {
      const before = node.paint.opacity;
      frames(1, instant);
      return (node.paint.opacity - before) / instant;
    };
    const before = speed();
    const turn = node.paint.opacity;
    expect(turn).toBeGreaterThan(0);
    expect(turn).toBeLessThan(1);
    target.set(0.5);
    const after = speed();
    expect(Math.abs(node.paint.opacity - turn)).toBeLessThan(1e-3);
    expect(Math.abs(after / before - 1)).toBeLessThan(0.01);
    frames(120);
    expect(node.paint.opacity).toBeCloseTo(0.5, 5);
  });
});

describe("paint-only bindings", () => {
  test("bound positions are drawn on the next update without resolving style or laying out", () => {
    const xs = Array.from({ length: 666 }, () => signal(0));
    const rows: UiNode[] = [];
    const { ui, frames } = setup(() =>
      Column(
        {},
        xs.map((x) => Box({ x, width: 40, height: 1, ref: (n) => void rows.push(n) })),
      ),
    );
    const resolved = rows.map((r) => r.resolved);
    batch(() => xs.forEach((x, i) => x.set(i % 50)));
    frames();
    expect(ui.lastPlacements).toBe(0);
    expect(rows.map((r) => r.paint.x)).toEqual(xs.map((_, i) => i % 50));
    expect(rows.every((r, i) => r.resolved === resolved[i])).toBe(true);
  });

  test("a hover colour wins over a bound one, and the bound one comes back with its latest value", () => {
    const tint = signal<Color>("#ff0000");
    let node!: UiNode;
    const { frames, pointer } = setup(
      () =>
        (node = Box({
          width: 100,
          height: 100,
          background: tint,
          hoverStyle: { background: "#0000ff" },
          onPress: () => {},
        })),
    );
    const rgb = () => node.paint.background.slice(0, 3).map(Math.round);
    pointer(50, 50);
    frames(60);
    expect(rgb()).toEqual([0, 0, 255]);
    tint.set("#00ff00");
    frames(60);
    expect(rgb()).toEqual([0, 0, 255]);
    pointer(500, 500);
    frames(60);
    expect(rgb()).toEqual([0, 255, 0]);
  });

  test("a node on its way out keeps leaving when its bound opacity changes", () => {
    const open = signal(true);
    const alpha = signal(1);
    let node!: UiNode;
    let holder!: UiNode;
    const { frames } = setup(() => {
      node = Box({
        width: 100,
        height: 100,
        opacity: alpha,
        exit: { opacity: 0, transition: "slow" },
      });
      return (holder = Column({}, Show(open, node)));
    });
    open.set(false);
    frames(3);
    const fading = node.paint.opacity;
    expect(fading).toBeLessThan(1);
    alpha.set(0.9);
    frames();
    expect(node.paint.opacity).toBeLessThan(fading);
    expect(holder.painted).toEqual([node]);
    frames(120);
    expect(holder.painted).toEqual([]);
  });

  test("a bound value and a transition changed together move with the new transition", () => {
    const x = signal(0);
    const transition = signal<"none" | "slow">("none");
    let node!: UiNode;
    const { frames } = setup(() => (node = Box({ width: 10, height: 10, x, transition })));
    batch(() => {
      x.set(100);
      transition.set("slow");
    });
    frames();
    expect(node.paint.x).toBeGreaterThan(0);
    expect(node.paint.x).toBeLessThan(100);
  });

  test("a state style that starts with a bound change starts from what was drawn", () => {
    const tint = signal<Color>("#ff0000");
    const disabled = signal(false);
    let node!: UiNode;
    const { frames } = setup(
      () =>
        (node = Box({
          width: 10,
          height: 10,
          background: tint,
          transition: "none",
          disabled,
          disabledStyle: { background: "#0000ff", transition: "slow" },
        })),
    );
    batch(() => {
      tint.set("#00ff00");
      disabled.set(true);
    });
    frames();
    const [r, g] = node.paint.background;
    expect(r).toBeGreaterThan(200);
    expect(g).toBeLessThan(50);
  });

  test("an inspected style stays as it was when a bound value changes later", () => {
    const x = signal(0);
    let node!: UiNode;
    const { frames } = setup(() => (node = Box({ width: 10, height: 10, x })));
    const snapshot = inspect(node);
    x.set(42);
    frames();
    expect(snapshot.style.x).toBe(0);
    expect(inspect(node).style.x).toBe(42);
  });

  test("bound border and outline colours are drawn without resolving style", () => {
    const border = signal<Color>("#ff0000");
    let node!: UiNode;
    const { frames } = setup(
      () =>
        (node = Box({
          width: 10,
          height: 10,
          borderWidth: 2,
          borderColor: border,
          outlineWidth: 1,
          outlineColor: border,
        })),
    );
    const resolved = node.resolved;
    border.set("#00ff00");
    frames();
    expect(node.resolved).toBe(resolved);
    expect(node.paint.borderColor.slice(0, 3).map(Math.round)).toEqual([0, 255, 0]);
    expect(node.paint.outlineColor.slice(0, 3).map(Math.round)).toEqual([0, 255, 0]);
  });

  test("layout callbacks see a bound position where it is drawn in the same update", () => {
    const x = signal(0);
    let node!: UiNode;
    const { ui, frames } = setup(() => (node = Box({ width: 10, height: 10, x })));
    const seen: number[] = [];
    ui.onLayout(() => void seen.push(ui.rectOf(node).x));
    // Between the two settles of an update, like a placer that moves an anchor.
    const stop = ui.onPlace(() => {
      stop();
      x.set(200);
    });
    frames();
    expect(seen.at(-1)).toBe(200);
  });

  test("a bound colour that cannot be read fails once, and the next update goes on", () => {
    const tint = signal<Color>("#ff0000");
    const { frames } = setup(() => Box({ width: 10, height: 10, background: tint }));
    tint.set("not-a-color" as Color);
    expect(() => frames()).toThrow();
    expect(() => frames()).not.toThrow();
  });

  test("a bound value written by a layout callback is drawn in the same update", () => {
    const alpha = signal(1);
    let node!: UiNode;
    const { ui, frames } = setup(() => (node = Box({ width: 10, height: 10, opacity: alpha })));
    let calls = 0;
    ui.onLayout(() => alpha.set(++calls / 10));
    frames();
    expect(calls).toBeGreaterThan(0);
    expect(node.paint.opacity).toBe(calls / 10);
  });

  test("dev-mode signal-write detector warns once on consecutive per-frame writes to visible nodes, never in production or for hidden nodes", () => {
    const recent = ringSink(32);
    configureLogging({ level: "warning", sinks: [recent] });
    try {
      const visibleX = signal(0);
      const textVal = signal("0");
      const hiddenX = signal(0);
      const showHidden = signal(false);

      const { frames } = setup(() =>
        Column({}, [
          Box({ width: 20, height: 20, x: visibleX }),
          Text(() => textVal()),
          Show(
            () => showHidden(),
            () => Box({ width: 20, height: 20, x: hiddenX }),
          ),
        ]),
      );

      for (let i = 1; i <= 40; i++) {
        visibleX.set(i);
        textVal.set(String(i));
        hiddenX.set(i);
        frames();
      }

      const warnings = recent
        .records()
        .filter((r) => r.category.includes("ui") && r.level === "warning");
      expect(warnings.length).toBe(2);
      expect(
        warnings.every((w) => {
          const msg = w.message.join("");
          return msg.includes("animate") && msg.includes("transition");
        }),
      ).toBe(true);

      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        const prodX = signal(0);
        const tProd = setup(() => Box({ width: 20, height: 20, x: prodX }));
        const before = recent.records().filter((r) => r.category.includes("ui")).length;
        for (let i = 1; i <= 25; i++) {
          prodX.set(i);
          tProd.frames();
        }
        const after = recent.records().filter((r) => r.category.includes("ui")).length;
        expect(after).toBe(before);
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    } finally {
      configureLogging({ level: "warning" });
    }
  });

  test("animate, transitions, Follow, and Scroll do not trigger per-frame visible signal write warnings", () => {
    const recent = ringSink(32);
    configureLogging({ level: "warning", sinks: [recent] });
    try {
      const target = { x: 10, y: 10 };
      const tx = signal(0);
      let scrollNode!: ScrollNode;
      let animBox!: UiNode;
      const { frames } = setup(() =>
        Column({}, [
          (animBox = Box({
            width: 40,
            height: 20,
            x: tx,
            transition: { duration: 0.4 },
          })),
          Follow({ at: () => target }, Box({ width: 10, height: 10 })),
          (scrollNode = Scroll(
            { width: 100, height: 60 },
            Column(
              {},
              Array.from({ length: 10 }, () => Box({ height: 30 })),
            ),
          )),
        ]),
      );

      animate(animBox, { y: 80 }, { duration: 0.5 });
      tx.set(120);
      scrollNode.scroll.scrollTo({ y: 90 }, true);
      for (let i = 0; i < 35; i++) {
        target.x += 2;
        target.y += 1;
        frames();
      }

      const warnings = recent
        .records()
        .filter((r) => r.category.includes("ui") && r.level === "warning");
      expect(warnings).toHaveLength(0);
    } finally {
      configureLogging({ level: "warning" });
    }
  });
});
