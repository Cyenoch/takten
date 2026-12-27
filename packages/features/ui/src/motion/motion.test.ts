import { describe, expect, spyOn, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { cubicBezier } from "@takten/tween";

import { screenRect } from "../geometry";
import { textLayoutOf } from "../text";
import { removeTrack, velocityOf } from "./track";

import {
  animate,
  animated,
  Box,
  Column,
  createInputGuard,
  createRejector,
  drawnHeight,
  drawnRotation,
  drawnScaleX,
  drawnScaleY,
  drawnWidth,
  fade,
  flash,
  For,
  guardedPress,
  originInParent,
  pan,
  pop,
  Row,
  Screens,
  shake,
  Show,
  signal,
  squashPop,
  Text,
  timeline,
  typewriter,
  UiApi,
  uiPlugin,
  type UiChild,
  type UiNode,
  type UiTextNode,
} from "../index";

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
  ui.mount(view);
  frames();
  const pointer = (type: "down" | "move" | "up", x: number, y: number, id = 1) =>
    platform.input.emit({
      type: `pointer${type}`,
      id,
      pointerType: "touch",
      x,
      y,
      buttons: type === "up" ? 0 : 1,
    });
  return { ui, frames, pointer, platform };
}

const square = { width: 100, height: 100 } as const;

test("a press that started during entry cannot activate after dragging away and back", () => {
  let calls = 0;
  let node!: UiNode;
  const t = setup(() => {
    const guard = createInputGuard(0.1);
    return (node = Box({
      ...square,
      pressSound: "confirm.wav",
      ...guardedPress(guard, () => calls++),
    }));
  });
  const played = spyOn(t.ui.services, "playSound");
  t.ui.press(node);
  t.pointer("down", 50, 50);
  t.pointer("move", 160, 50);
  t.frames(8);
  t.pointer("move", 50, 50);
  t.pointer("up", 50, 50);
  expect(calls).toBe(0);
  expect(played).not.toHaveBeenCalled();
  t.pointer("down", 50, 50);
  t.pointer("up", 50, 50);
  t.ui.press(node);
  expect(calls).toBe(2);
  expect(played).toHaveBeenCalledTimes(2);
  played.mockRestore();
});

test("keyboard and gamepad confirm only activate once the entry guard opens", () => {
  let calls = 0;
  let node!: UiNode;
  const t = setup(() => {
    const guard = createInputGuard(0.2);
    return (node = Box({ ...square, ...guardedPress(guard, () => calls++) }));
  });
  t.ui.focus.openScope(node, false);
  t.ui.focus.set(node);
  const confirmKey = () => {
    t.platform.input.emit({ type: "keydown", code: "Enter" });
    t.platform.input.emit({ type: "keyup", code: "Enter" });
  };
  const pad = (pressed: boolean) => {
    t.platform.input.setGamepads([
      {
        index: 0,
        id: "controller",
        axes: [0, 0, 0, 0],
        buttons: Array.from({ length: 16 }, (_, index) => ({
          pressed: pressed && index === 0,
          value: pressed && index === 0 ? 1 : 0,
        })),
      },
    ]);
    t.frames();
  };
  confirmKey();
  pad(false);
  pad(true);
  pad(false);
  expect(calls).toBe(0);
  t.frames(15);
  confirmKey();
  expect(calls).toBe(1);
  pad(true);
  expect(calls).toBe(2);
});

test("rejection feedback shares its cooldown across targets", () => {
  let first!: UiNode;
  let second!: UiNode;
  let calls = 0;
  let reject!: ReturnType<typeof createRejector>;
  const t = setup(() => {
    reject = createRejector({ x: 6, duration: 0.2, cooldown: 0.3 }, () => calls++);
    first = Box({ ...square, transition: "none" });
    second = Box({ ...square, transition: "none" });
    return [first, second];
  });
  const firstX = screenRect(first).x;
  const secondX = screenRect(second).x;
  reject(first);
  reject(second);
  t.frames();
  expect(calls).toBe(1);
  expect(screenRect(first).x).not.toBe(firstX);
  expect(screenRect(second).x).toBe(secondX);
  t.frames(20);
  reject(second);
  t.frames();
  expect(calls).toBe(2);
  expect(screenRect(second).x).not.toBe(secondX);
});

test("reduced motion suppresses the rejection shake while keeping its callback", () => {
  let node!: UiNode;
  let reject!: ReturnType<typeof createRejector>;
  let calls = 0;
  const t = setup(() => {
    reject = createRejector({ x: 6, cooldown: 0 }, () => calls++);
    return (node = Box(square));
  });
  Object.assign(t.platform, { getDisplay: () => ({ devicePixelRatio: 1, reducedMotion: true }) });
  const x = screenRect(node).x;
  reject(node);
  t.frames();
  expect(screenRect(node).x).toBe(x);
  expect(calls).toBe(1);
});

test("finishing a timeline silently settles visual tracks and skips pending cues", async () => {
  const t = one();
  let heard = 0;
  const playback = timeline([
    [() => heard++],
    [t.node, { x: 20 }, { duration: 0.2 }],
    [() => heard++],
    [t.node, { x: 60 }, { duration: 0.2 }],
  ]);
  t.frames(2);
  expect(heard).toBe(1);
  playback.finish({ silent: true });
  expect(await playback.finished).toBe(true);
  expect(screenRect(t.node).x).toBe(60);
  t.frames(30);
  expect(heard).toBe(1);
});
const one = (props = {}) => {
  const node: { current: UiNode } = { current: undefined as unknown as UiNode };
  const t = setup(() => (node.current = Box({ ...square, ...props })));
  return { ...t, node: node.current };
};

describe("animate", () => {
  test("a spring sent back halfway keeps its speed, and no frame is too long for it", () => {
    const { node, frames } = one();
    node.animate({ x: 200 }, "bouncy");
    frames(5);
    const instant = 1e-5;
    const speed = () => {
      const before = node.paint.x;
      frames(1, instant);
      return (node.paint.x - before) / instant;
    };
    const before = speed();
    const turn = node.paint.x;
    node.animate({ x: 0 }, "bouncy");
    expect(node.paint.x).toBe(turn);
    expect(Math.abs(speed() / before - 1)).toBeLessThan(0.01);
    for (let i = 0; i < 12; i++) {
      frames(1, 0.25);
      expect(Math.abs(node.paint.x)).toBeLessThan(200);
    }
    expect(node.paint.x).toBe(0);
  });

  test("the picture depends on the time that passed, not on the number of frames", () => {
    const a = one();
    const b = one();
    for (const { node } of [a, b]) node.animate({ x: 100 }, { duration: 0.4, bounce: 0.4 });
    a.frames(12, 1 / 60);
    b.frames(6, 1 / 30);
    expect(a.node.paint.x).toBeCloseTo(b.node.paint.x, 6);
  });

  test("a value stays until it is given back to the style", () => {
    const on = signal(false);
    const { node, frames } = one({ x: () => (on() ? 10 : 5), transition: "fast" });
    node.animate({ x: 50 }, "fast");
    frames(30);
    on.set(true);
    frames(30);
    expect(node.paint.x).toBe(50);
    node.animate({ x: undefined }, "fast");
    frames(30);
    expect(node.paint.x).toBe(10);
  });

  test("with `fps` the first pose is there at once, and each one holds", () => {
    const { node, frames } = one();
    node.animate({ x: 100 }, { duration: 0.5, ease: "linear", fps: 12 });
    const seen: number[] = [];
    for (let i = 0; i < 30; i++) {
      frames();
      seen.push(Math.round(node.paint.x));
    }
    expect(seen[0]).toBe(17);
    expect([...new Set(seen)]).toEqual([17, 33, 50, 67, 83, 100]);
  });

  test("`finished` says whether it arrived, also when the node is gone or never came", async () => {
    const open = signal(true);
    let node!: UiNode;
    let unused!: UiNode;
    const { frames } = setup(() => {
      return Show(open, () => {
        unused = Box();
        return (node = Box({ ...square, exit: false }));
      });
    });
    const arrived = node.animate({ x: 10 }, "fast").finished;
    frames(30);
    const replaced = node.animate({ x: 100 }, "slow").finished;
    frames(2);
    const lost = node.animate({ x: 0 }, "slow").finished;
    const never = unused.animate({ x: 0 }, "slow").finished;
    const endless = node.animate({ scale: 1.1 }, { ease: "sineInOut", loop: "alternate" }).finished;
    open.set(false);
    frames(2);
    expect(await Promise.all([arrived, replaced, lost, never, endless])).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  test("moving, turning, scaling and fading never run the layout", () => {
    const nodes: UiNode[] = [];
    const { ui, frames } = setup(() =>
      Row(
        { wrap: true },
        Array.from({ length: 40 }, () => (nodes[nodes.length] = Box(square))),
      ),
    );
    animate(nodes, { x: 30, rotate: 1, scale: 1.2, opacity: 0.5 }, { bounce: 0.3, stagger: 0.01 });
    let placements = 0;
    for (let i = 0; i < 30; i++) {
      frames();
      placements += ui.lastPlacements;
    }
    expect(nodes[39]?.paint.x).not.toBe(0);
    expect(placements).toBe(0);
  });

  test("anisotropic scaleX and scaleY animate independently without running layout", async () => {
    const { ui, node, frames } = one();
    const playback = node.animate(
      { scaleX: [1.4, 1], scaleY: [0.6, 1] },
      { duration: 0.2, ease: "linear" },
    );
    expect(node.paint.scaleX).toBe(1.4);
    expect(node.paint.scaleY).toBe(0.6);
    frames(6);
    expect(ui.lastPlacements).toBe(0);
    expect(node.paint.scaleX).toBeCloseTo(1.2, 2);
    expect(node.paint.scaleY).toBeCloseTo(0.8, 2);
    frames(10);
    expect(node.paint.scaleX).toBe(1);
    expect(node.paint.scaleY).toBe(1);
    expect(await playback.finished).toBe(true);
  });

  test("per-axis scaleX and scaleY work in enter and exit presence transitions", () => {
    const open = signal(false);
    let node!: UiNode;
    let holder!: UiNode;
    const { frames } = setup(
      () =>
        (holder = Column(
          { width: 200, height: 200 },
          Show(
            open,
            () =>
              (node = Box({
                ...square,
                enter: { scaleX: 0.5, scaleY: 1.5, transition: { duration: 0.2, ease: "linear" } },
                exit: { scaleX: 2, scaleY: 0, transition: { duration: 0.2, ease: "linear" } },
              })),
          ),
        )),
    );
    open.set(true);
    frames(6);
    expect(node.paint.scaleX).toBeCloseTo(0.75, 2);
    expect(node.paint.scaleY).toBeCloseTo(1.25, 2);
    frames(10);
    expect([node.paint.scaleX, node.paint.scaleY]).toEqual([1, 1]);

    open.set(false);
    frames(6);
    expect(holder.painted).toEqual([node]);
    expect(node.paint.scaleX).toBeCloseTo(1.5, 2);
    expect(node.paint.scaleY).toBeCloseTo(0.5, 2);
    frames(10);
    expect(holder.painted).toEqual([]);
  });

  test("Timing accepts custom EaseFn curves alongside EaseName strings", async () => {
    const { node, frames } = one();
    const curve = cubicBezier(0.2, 0.8, 0.2, 1);
    const playback = node.animate({ x: 100 }, { duration: 0.5, ease: curve });
    frames(15);
    expect(node.paint.x).toBeCloseTo(100 * curve(0.5), 1);
    frames(20);
    expect(node.paint.x).toBe(100);
    expect(await playback.finished).toBe(true);
  });
});

test("what was stopped leaves from where it is", () => {
  const open = signal(true);
  let node!: UiNode;
  const { frames } = setup(() => Show(open, () => (node = Box(square))));
  const moving = node.animate({ x: 200 }, { duration: 1, ease: "linear" });
  frames(15);
  moving.stop();
  const { x } = node.paint;
  expect(x).toBeCloseTo(50, 5);
  open.set(false);
  frames(5);
  expect(node.paint.x).toBe(x);
});

describe("effects", () => {
  test("an effect is strongest in its first frame, adds to what the node does, and leaves nothing behind", () => {
    const { ui, node, frames } = one({ x: 20, scale: 2 });
    pop(node, { scale: 1.5 });
    shake(node, { x: 10 });
    node.animate({ x: 40 }, { duration: 0.1, ease: "linear" });
    frames(1, 1e-4);
    expect(ui.rectOf(node).width).toBeCloseTo(300, 0);
    expect(ui.rectOf(node).x + 150).toBeCloseTo(50 + 20 + 10, 0);
    frames(120);
    expect(ui.rectOf(node)).toEqual({ x: -10, y: -50, width: 200, height: 200 });
  });

  test("a delayed effect shows nothing before its time", () => {
    const { node, frames } = one();
    flash(node, { delay: 0.2 });
    pop(node, { delay: 0.2 });
    frames(10);
    expect([node.paint.flash[3], node.paint.zoom]).toEqual([0, 1]);
    frames(4);
    expect(node.paint.flash[3]).toBeGreaterThan(0.8);
    expect(node.paint.zoom).toBeGreaterThan(1);
  });

  test("a number counts to its new value and text follows", () => {
    const coins = signal(100);
    let label!: UiNode;
    const { frames } = setup(() => {
      const shown = animated(coins, { duration: 0.5, ease: "linear" });
      return (label = Text(() => Math.round(shown())));
    });
    coins.set(200);
    frames(15);
    expect(Number(label.text?.value)).toBeGreaterThan(140);
    expect(Number(label.text?.value)).toBeLessThan(160);
    frames(30);
    expect(label.text?.value).toBe("200");
  });

  test("a typewriter shows whole characters, waits where it is told to, and can be skipped", async () => {
    let label!: UiTextNode;
    const { frames } = setup(() => (label = Text("a👍🏽. b c")));
    const heard: string[] = [];
    const typing = typewriter(label, {
      speed: 30,
      pause: (c) => (c === "." ? 0.5 : 0),
      onCharacter: (c) => heard.push(c),
    });
    expect(label.text.visibleCharacters).toBe(0);
    frames(10);
    expect(heard).toEqual(["a", "👍🏽", "."]);
    frames(30);
    expect(heard.at(-1)).toBe("b");
    typing.finish();
    expect(label.text.visibleCharacters).toBe(-1);
    expect(await typing.finished).toBe(true);
    expect(heard).not.toContain("c");
  });

  test("the next line takes over from one that is still being typed", async () => {
    const line = signal("first line");
    let label!: UiTextNode;
    const { frames } = setup(() => (label = Text(line)));
    const first = typewriter(label, { speed: 30 });
    frames(10);
    line.set("second");
    typewriter(label, { speed: 6 });
    frames(40);
    expect(await first.finished).toBe(false);
    expect(label.text.visibleCharacters).toBe(4);
  });
});

describe("timeline", () => {
  const build = () => {
    const nodes: UiNode[] = [];
    const calls: string[] = [];
    const t = setup(() => [(nodes[0] = Box(square)), (nodes[1] = Box(square))]);
    const [a, b] = nodes as [UiNode, UiNode];
    const playback = timeline([
      [a, { x: 100 }, { duration: 0.2, ease: "linear" }],
      [() => calls.push("between")],
      [b, { opacity: [0, 1] }, { duration: 0.2, ease: "linear" }],
      [a, { x: 0 }, { duration: 0.2, ease: "linear", at: "with" }],
    ]);
    return { ...t, a, b, calls, playback };
  };

  test("steps follow each other, and what comes in later is not seen before", async () => {
    const { a, b, calls, playback, frames } = build();
    frames(6);
    expect(a.paint.x).toBeCloseTo(50, 5);
    expect(b.paint.opacity).toBe(0);
    expect(calls).toEqual([]);
    frames(12);
    expect(calls).toEqual(["between"]);
    expect(a.paint.x).toBeCloseTo(50, 5);
    expect(b.paint.opacity).toBeCloseTo(0.5, 5);
    frames(10);
    expect(await playback.finished).toBe(true);
  });

  test("`finish` goes to the end of all steps, `stop` leaves everything where it is", async () => {
    const skipped = build();
    skipped.frames(3);
    skipped.playback.finish();
    expect(skipped.calls).toEqual(["between"]);
    expect([skipped.a.paint.x, skipped.b.paint.opacity]).toEqual([0, 1]);
    expect(await skipped.playback.finished).toBe(true);

    const stopped = build();
    stopped.frames(6);
    stopped.playback.stop();
    stopped.frames(60);
    expect(stopped.a.paint.x).toBeCloseTo(50, 5);
    expect(stopped.calls).toEqual([]);
    expect(await stopped.playback.finished).toBe(false);
  });
});

test("a timeline with a hand-over on one property and a loop at the end still arrives", async () => {
  const { node, frames } = one();
  const intro = timeline([
    [node, { x: 100 }, { duration: 0.25, bounce: 0.3 }],
    [node, { x: 50 }, { duration: 0.25, bounce: 0.3, at: "-0.05" }],
    [node, { scale: 1.1 }, { ease: "sineInOut", loop: "alternate" }],
  ]);
  frames(60, 1 / 30);
  expect(await intro.finished).toBe(true);
  const { scale } = node.paint;
  frames(3);
  expect(node.paint.scale).not.toBe(scale);
});

test("a timeline ends with its screen", async () => {
  const open = signal(true);
  let node!: UiNode;
  const { frames } = setup(() => Show(open, () => (node = Box(square))));
  let chimes = 0;
  const intro = timeline([[node, { x: 10 }, { duration: 0.5 }], [() => chimes++]]);
  frames(5);
  open.set(false);
  frames(60);
  expect(chimes).toBe(0);
  expect(await intro.finished).toBe(false);
});

describe("coming and going", () => {
  test("a list appears one after another; what is removed stays until it is out, even with a loop in it", () => {
    const items = signal<readonly number[]>([]);
    const nodes: UiNode[] = [];
    let list!: UiNode;
    const { frames } = setup(
      () =>
        (list = Column(
          { stagger: 0.1 },
          For(items, (i) => {
            const node = Box({
              ...square,
              enter: { x: -50, transition: { duration: 0.1, ease: "linear" } },
              exit: { opacity: 0, transition: "fast" },
            });
            node.animate({ rotate: [0, 1] }, { ease: "linear", loop: "restart" });
            return (nodes[i()] = node);
          }),
        )),
    );
    items.set([0, 1, 2]);
    frames(9);
    expect(nodes.map((n) => Math.round(n.paint.x))).toEqual([0, -25, -50]);
    frames(30);
    items.set([0, 2]);
    frames(2);
    expect(list.painted.length).toBe(3);
    frames(30);
    expect(list.painted).toEqual([nodes[0] as UiNode, nodes[2] as UiNode]);
  });

  test("siblings slide to their new place from where they are drawn", () => {
    const first = signal(true);
    let node!: UiNode;
    const { ui, frames } = setup(() =>
      Column({}, [
        Show(first, () => Box({ ...square, exit: false })),
        (node = Box({ ...square, transition: { duration: "spring", layout: true } })),
      ]),
    );
    first.set(false);
    frames(3);
    expect(node.box.y).toBe(0);
    const y = ui.rectOf(node).y;
    expect(y).toBeGreaterThan(20);
    expect(y).toBeLessThan(100);
    frames(60);
    expect(ui.rectOf(node).y).toBe(0);
  });

  test("a shared element flies from its place on the old screen to the one on the new", () => {
    const page = signal<"list" | "detail">("list");
    const made: Record<string, UiNode> = {};
    const { ui, frames } = setup(() =>
      Screens(
        page,
        {
          list: () =>
            (made["list"] = Box({
              ...square,
              left: 500,
              top: 400,
              position: "absolute",
              sharedId: "egg",
            })),
          detail: () => (made["detail"] = Box({ width: 300, height: 200, sharedId: "egg" })),
        },
        { change: () => fade() },
      ),
    );
    page.set("detail");
    frames(1, 1e-6);
    const detail = made["detail"] as UiNode;
    const r = ui.rectOf(detail);
    expect([r.x, r.y, r.width, r.height].map(Math.round)).toEqual([500, 400, 100, 100]);
    expect(made["list"]?.concealed).toBe(true);
    expect(ui.shared.flying.has(detail)).toBe(true);
    frames(60);
    expect(ui.rectOf(detail)).toEqual({ x: 0, y: 0, width: 300, height: 200 });
    expect(ui.shared.flying.size).toBe(0);

    page.set("list");
    frames(1, 1e-6);
    const back = ui.rectOf(made["list"] as UiNode);
    expect([back.x, back.y, back.width].map(Math.round)).toEqual([0, 0, 300]);
  });
});

describe("shared elements", () => {
  test("immediate unmount retires shared origins even after a child has left", () => {
    const { ui, frames } = setup(() => null);
    ui.timeScale.set(0);
    let previous: (() => void) | undefined;
    for (const left of [20, 160, 340, 520]) {
      const open = signal(true);
      let card!: UiNode;
      const dispose = ui.mount(
        () =>
          Show(
            open,
            () => (card = Box({ ...square, marginLeft: left, sharedId: "card", exit: false })),
          ),
        { exit: false },
      );
      previous?.();
      frames();
      expect(ui.rectOf(card).x).toBe(left);
      expect(card.concealed).toBe(false);
      expect(ui.shared.flying.size).toBe(0);
      if (left === 160) open.set(false);
      dispose();
      previous = dispose;
    }
    expect(ui.motionPool.activeCount).toBe(0);
  });

  test("immediate unmount reveals the previous holder and preserves other shared transitions", () => {
    let card!: UiNode;
    let detail!: UiNode;
    let badge!: UiNode;
    const moveBadge = signal(false);
    const { ui, frames } = setup(() => [
      (card = Box({ ...square, sharedId: "card", hit: "block" })),
      Show(
        moveBadge,
        () => (badge = Box({ ...square, sharedId: "badge", marginLeft: 500 })),
        () => Box({ ...square, sharedId: "badge", marginLeft: 200, exit: false }),
      ),
    ]);
    const dispose = ui.mount(
      () => (detail = Box({ ...square, sharedId: "card", marginLeft: 350, crossfade: true })),
      { exit: false },
    );
    frames(3);
    expect(ui.shared.flying.has(detail)).toBe(true);
    expect(card.paint.opacity).toBeLessThan(1);
    moveBadge.set(true);
    dispose();
    expect(ui.shared.flying.has(detail)).toBe(false);
    expect(ui.hitTest(50, 50)?.id).toBe(card.id);
    expect(card.paint.opacity).toBe(1);
    frames();
    expect(ui.shared.flying.has(card)).toBe(false);
    expect(ui.shared.flying.has(badge)).toBe(true);
    expect(ui.rectOf(badge).x).toBeCloseTo(200);
    frames(90);
    expect(ui.rectOf(badge).x).toBe(500);
  });

  const listAndDetail = (detail: () => UiChild) => {
    const open = signal(false);
    let card!: UiNode;
    const t = setup(() => [
      (card = Box({ ...square, marginLeft: 200, sharedId: "egg" })),
      Show(open, detail),
    ]);
    return { ...t, open, card };
  };

  test("inside something that grows from nothing it simply appears, and the first one comes back", () => {
    const t = listAndDetail(() =>
      Box({ enter: { scale: 0 } }, Box({ ...square, sharedId: "egg" })),
    );
    t.open.set(true);
    t.frames(60);
    expect(t.card.concealed).toBe(true);
    t.open.set(false);
    t.frames(90);
    expect(t.card.concealed).toBe(false);
    expect(t.ui.rectOf(t.card)).toEqual({ x: 200, y: 0, width: 100, height: 100 });
  });

  test("the new one is as visible as the old one was, and letters start where they were", () => {
    let detail!: UiNode;
    const t = listAndDetail(() => (detail = Box({ ...square, sharedId: "egg" })));
    t.open.set(true);
    t.frames();
    expect(detail.paint.opacity).toBe(1);

    const big = signal(false);
    let title!: UiNode;
    const text = (fontSize: number, width: number) => () =>
      Box(
        { width, position: "absolute", left: 40, top: 30, exit: false },
        (title = Text("Egg", { fontSize, sharedId: "t" })),
      );
    const u = setup(() => [Show(() => !big(), text(10, 200)), Show(big, text(20, 600))]);
    big.set(true);
    u.frames(1, 1e-6);
    const r = u.ui.rectOf(title);
    expect([r.x, r.y].map(Math.round)).toEqual([40, 30]);
  });

  test("closed halfway, it turns where it is and goes back the same way", () => {
    let detail!: UiNode;
    const t = listAndDetail(
      () =>
        (detail = Box({ ...square, position: "absolute", left: 600, top: 300, sharedId: "egg" })),
    );
    t.open.set(true);
    t.frames(1, 1e-6);
    expect(t.ui.rectOf(detail).x).toBeCloseTo(200, 1);
    t.frames(5);
    const turn = t.ui.rectOf(detail);
    expect(turn.x).toBeGreaterThan(220);
    expect(turn.x).toBeLessThan(580);
    t.open.set(false);
    t.frames(1, 1e-6);
    expect(t.ui.rectOf(t.card).x).toBeCloseTo(turn.x, 1);
    for (let i = 0; i < 60; i++) {
      t.frames();
      const { x, y } = t.ui.rectOf(t.card);
      // On the line between both places.
      expect(Math.abs(y - ((x - 200) / 400) * 300)).toBeLessThan(0.5);
    }
    expect(t.ui.rectOf(t.card)).toEqual({ x: 200, y: 0, width: 100, height: 100 });
  });

  test("when its screen goes in mid-flight it goes with it", () => {
    const page = signal<"list" | "detail" | "other">("list");
    const egg = (left: number) => () => Box({ ...square, marginLeft: left, sharedId: "egg" });
    const { ui, frames } = setup(() =>
      Screens(page, { list: egg(0), detail: egg(500), other: () => Box() }),
    );
    page.set("detail");
    frames(3);
    expect(ui.shared.flying.size).toBe(1);
    page.set("other");
    frames();
    expect(ui.shared.flying.size).toBe(0);
  });

  test("shared element keeps source screen dimensions on frame 1 under an anisotropic destination ancestor", () => {
    const open = signal(false);
    let dest!: UiNode;
    const t = setup(() => [
      Box({ position: "absolute", left: 0, top: 0, width: 100, height: 100, sharedId: "egg" }),
      Show(open, () =>
        Box(
          { position: "absolute", left: 200, top: 100, width: 100, height: 100, scaleX: 2 },
          (dest = Box({ width: 40, height: 50, sharedId: "egg" })),
        ),
      ),
    ]);
    open.set(true);
    t.frames(1, 1e-6);
    const takeoff = t.ui.rectOf(dest);
    expect([takeoff.x, takeoff.y, takeoff.width, takeoff.height].map(Math.round)).toEqual([
      0, 0, 100, 100,
    ]);
    t.frames(60);
    const landed = t.ui.rectOf(dest);
    // Parent box (100x100) at (200, 100) with scaleX=2 has left edge at 200 + 50 - 100 = 150, child width 40*2 = 80.
    expect([landed.x, landed.y, landed.width, landed.height].map(Math.round)).toEqual([
      150, 100, 80, 50,
    ]);
  });

  test("shared element keeps source screen dimensions on frame 1 when destination node also scales", () => {
    const open = signal(false);
    let dest!: UiNode;
    const t = setup(() => [
      Box({ position: "absolute", left: 20, top: 20, width: 100, height: 100, sharedId: "egg" }),
      Show(open, () =>
        Box(
          { position: "absolute", left: 200, top: 100, width: 100, height: 100, scaleX: 2 },
          (dest = Box({ width: 40, height: 60, scaleX: 1.5, scaleY: 0.5, sharedId: "egg" })),
        ),
      ),
    ]);
    open.set(true);
    t.frames(1, 1e-6);
    const takeoff = t.ui.rectOf(dest);
    expect([takeoff.x, takeoff.y, takeoff.width, takeoff.height].map(Math.round)).toEqual([
      20, 20, 100, 100,
    ]);
    t.frames(60);
    const landed = t.ui.rectOf(dest);
    expect([landed.x, landed.y, landed.width, landed.height].map(Math.round)).toEqual([
      130, 115, 120, 30,
    ]);
  });

  test("shared element flies cleanly via skewX when destination ancestor rotates with anisotropic scale", () => {
    const open = signal(false);
    let src!: UiNode;
    let dest!: UiNode;
    const t = setup(() => [
      (src = Box({
        position: "absolute",
        left: 20,
        top: 20,
        width: 100,
        height: 100,
        sharedId: "egg",
      })),
      Show(open, () =>
        Box(
          {
            position: "absolute",
            left: 200,
            top: 100,
            width: 100,
            height: 100,
            scaleX: 2,
            rotate: Math.PI / 4,
          },
          (dest = Box({ width: 40, height: 50, sharedId: "egg" })),
        ),
      ),
    ]);
    const expected = screenCorners(src);
    open.set(true);
    t.frames(1, 1e-6);
    expect(t.ui.shared.flying.has(dest)).toBe(true);
    expect(maxCornerError(screenCorners(dest), expected)).toBeLessThan(0.5);
    t.frames(90);
    expect(t.ui.shared.flying.has(dest)).toBe(false);
    expect(dest.paint.skewX).toBeCloseTo(0, 4);
  });

  test("shared element keeps source screen dimensions on frame 1 when parent and destination rotations cancel", () => {
    const open = signal(false);
    let dest!: UiNode;
    const t = setup(() => [
      Box({ position: "absolute", left: 20, top: 20, width: 100, height: 100, sharedId: "egg" }),
      Show(open, () =>
        Box(
          {
            position: "absolute",
            left: 200,
            top: 100,
            width: 100,
            height: 100,
            rotate: Math.PI / 4,
          },
          (dest = Box({ width: 40, height: 60, rotate: -Math.PI / 4, sharedId: "egg" })),
        ),
      ),
    ]);
    open.set(true);
    t.frames(1, 1e-6);
    expect(t.ui.shared.flying.has(dest)).toBe(true);
    const takeoff = t.ui.rectOf(dest);
    expect(takeoff.x).toBeCloseTo(20, 4);
    expect(takeoff.y).toBeCloseTo(20, 4);
    expect(takeoff.width).toBeCloseTo(100, 4);
    expect(takeoff.height).toBeCloseTo(100, 4);

    t.frames(60);
    const landed = t.ui.rectOf(dest);
    expect(landed.x).toBeCloseTo(222.9289, 3);
    expect(landed.y).toBeCloseTo(84.6447, 3);
    expect(landed.width).toBeCloseTo(40, 4);
    expect(landed.height).toBeCloseTo(60, 4);
  });

  test("shared text preserves mirrored alignment anchor on frame 1 under canceling rotations", () => {
    const firstLine = (node: UiNode) => screenRect(node, textLayoutOf(node).lines[0]!);
    for (const textAlign of ["start", "end"] as const) {
      const open = signal(false);
      let src!: UiNode;
      let dest!: UiNode;
      const t = setup(() => [
        Show(
          () => !open(),
          () =>
            (src = Text("Egg", {
              position: "absolute",
              left: 20,
              top: 20,
              width: 160,
              fontSize: 10,
              scaleX: -1,
              textAlign,
              sharedId: `mirrored-text-${textAlign}`,
              exit: false,
            })),
        ),
        Show(open, () =>
          Box(
            {
              position: "absolute",
              left: 200,
              top: 100,
              width: 200,
              height: 40,
              rotate: Math.PI / 4,
            },
            (dest = Text("Egg", {
              width: 200,
              fontSize: 10,
              scaleX: -1,
              rotate: -Math.PI / 4,
              textAlign,
              sharedId: `mirrored-text-${textAlign}`,
            })),
          ),
        ),
      ]);
      const sourceLine = firstLine(src);
      open.set(true);
      t.frames(1, 1e-6);
      expect(t.ui.shared.flying.has(dest)).toBe(true);
      const takeoffLine = firstLine(dest);
      expect(takeoffLine.x).toBeCloseTo(sourceLine.x, 3);
      expect(takeoffLine.y).toBeCloseTo(sourceLine.y, 3);
      expect(takeoffLine.width).toBeCloseTo(sourceLine.width, 3);
      expect(takeoffLine.height).toBeCloseTo(sourceLine.height, 3);

      t.frames(60);
      expect(t.ui.shared.flying.has(dest)).toBe(false);
      const settled = t.ui.rectOf(dest);
      expect(settled.width).toBeCloseTo(200, 4);
    }
  });

  test("shared text skips flight when axis orientation changes between source and destination", () => {
    const firstLine = (node: UiNode) => screenRect(node, textLayoutOf(node).lines[0]!);
    const open = signal(false);
    let dest!: UiNode;
    const t = setup(() => [
      Show(
        () => !open(),
        () =>
          Text("Egg", {
            position: "absolute",
            left: 20,
            top: 20,
            width: 160,
            fontSize: 10,
            sharedId: "flip-text",
            exit: false,
          }),
      ),
      Show(open, () =>
        Box(
          {
            position: "absolute",
            left: 200,
            top: 100,
            width: 200,
            height: 40,
            rotate: Math.PI / 4,
          },
          (dest = Text("Egg", {
            width: 200,
            fontSize: 10,
            scaleX: -1,
            rotate: -Math.PI / 4,
            sharedId: "flip-text",
          })),
        ),
      ),
    ]);
    open.set(true);
    t.frames(1, 1e-6);
    expect(t.ui.shared.flying.has(dest)).toBe(false);
    const frame1 = firstLine(dest);
    t.frames(60);
    const settled = firstLine(dest);
    expect(frame1.x).toBeCloseTo(settled.x, 4);
    expect(frame1.y).toBeCloseTo(settled.y, 4);
    expect(frame1.width).toBeCloseTo(settled.width, 4);
    expect(frame1.height).toBeCloseTo(settled.height, 4);
  });

  test("shared text flies cleanly with full-affine scaling when axis scale ratios differ without compressing frame-1 height", () => {
    const firstLine = (node: UiNode) => screenRect(node, textLayoutOf(node).lines[0]!);
    const open = signal(false);
    let src!: UiNode;
    let dest!: UiNode;
    const t = setup(() => [
      Show(
        () => !open(),
        () =>
          (src = Text("Egg", {
            position: "absolute",
            left: 20,
            top: 20,
            width: 160,
            fontSize: 10,
            sharedId: "aniso-mismatch-text",
            exit: false,
          })),
      ),
      Show(open, () =>
        Box(
          {
            position: "absolute",
            left: 200,
            top: 100,
            width: 200,
            height: 40,
            rotate: Math.PI / 4,
          },
          (dest = Text("Egg", {
            width: 200,
            fontSize: 20,
            scaleX: 1.5,
            scaleY: 0.5,
            rotate: -Math.PI / 4,
            sharedId: "aniso-mismatch-text",
          })),
        ),
      ),
    ]);
    const sourceLine = firstLine(src);
    open.set(true);
    t.frames(1, 1e-6);
    expect(t.ui.shared.flying.has(dest)).toBe(true);
    const frame1 = firstLine(dest);
    expect(frame1.x).toBeCloseTo(sourceLine.x, 3);
    expect(frame1.y).toBeCloseTo(sourceLine.y, 3);
    expect(frame1.width).toBeCloseTo(sourceLine.width, 3);
    expect(frame1.height).toBeCloseTo(sourceLine.height, 3);
    t.frames(60);
    expect(t.ui.shared.flying.has(dest)).toBe(false);
    const settled = firstLine(dest);
    expect(frame1.height).toBeCloseTo(settled.height, 3);
  });

  test("shared text flies smoothly when source and destination share matching unequal axis scales", () => {
    const firstLine = (node: UiNode) => screenRect(node, textLayoutOf(node).lines[0]!);
    const open = signal(false);
    let src!: UiNode;
    let dest!: UiNode;
    const t = setup(() => [
      Show(
        () => !open(),
        () =>
          (src = Text("Egg", {
            position: "absolute",
            left: 20,
            top: 20,
            width: 160,
            fontSize: 10,
            scaleX: 1.5,
            scaleY: 0.5,
            sharedId: "aniso-match-text",
            exit: false,
          })),
      ),
      Show(open, () =>
        Box(
          {
            position: "absolute",
            left: 200,
            top: 100,
            width: 200,
            height: 40,
            rotate: Math.PI / 4,
          },
          (dest = Text("Egg", {
            width: 200,
            fontSize: 20,
            scaleX: 1.5,
            scaleY: 0.5,
            rotate: -Math.PI / 4,
            sharedId: "aniso-match-text",
          })),
        ),
      ),
    ]);
    const sourceLine = firstLine(src);
    open.set(true);
    t.frames(1, 1e-6);
    expect(t.ui.shared.flying.has(dest)).toBe(true);
    const takeoffLine = firstLine(dest);
    expect(takeoffLine.x).toBeCloseTo(sourceLine.x, 3);
    expect(takeoffLine.y).toBeCloseTo(sourceLine.y, 3);
    expect(takeoffLine.width).toBeCloseTo(sourceLine.width, 3);
    expect(takeoffLine.height).toBeCloseTo(sourceLine.height, 3);

    t.frames(60);
    expect(t.ui.shared.flying.has(dest)).toBe(false);
  });
});

describe("pan", () => {
  test("it follows the finger that took it, and lets go when it is disabled", () => {
    const off = signal(false);
    let node!: UiNode;
    const settled: number[] = [];
    const t = setup(
      () =>
        (node = pan(Box({ ...square, disabled: off }), {
          axis: "x",
          settle: (r) => void settled.push(r.x),
        })),
    );
    t.pointer("down", 50, 50);
    t.pointer("move", 70, 50);
    t.pointer("move", 110, 50);
    expect(node.paint.x).toBe(40);
    t.pointer("down", 100, 50, 2);
    t.pointer("move", 130, 50, 2);
    t.pointer("up", 130, 50, 2);
    expect([node.paint.x, settled.length]).toEqual([40, 0]);
    off.set(true);
    expect(settled).toEqual([40]);
  });

  test("a throw goes on with the speed of the finger, and a touch catches it", () => {
    let node!: UiNode;
    const thrown: number[] = [];
    const t = setup(
      () =>
        (node = pan(Box(square), {
          axis: "x",
          bounds: { left: 0, right: 500 },
          settle(r) {
            thrown.push(r.thrownX);
            return { x: r.thrownX > 150 ? 500 : 0 };
          },
        })),
    );
    t.pointer("down", 50, 50);
    for (let i = 1; i <= 6; i++) {
      t.pointer("move", 50 + i * 15, 50);
      t.frames();
    }
    const held = node.paint.x;
    expect(held).toBe(75);
    t.pointer("up", 140, 50);
    t.frames();
    // 15 units per frame, not from a standstill.
    expect(node.paint.x - held).toBeGreaterThan(12);
    expect(thrown[0]).toBeGreaterThan(150);
    t.frames(3);
    const x = node.paint.x;
    t.pointer("down", x + 50, 50);
    t.frames(10);
    expect(node.paint.x).toBeCloseTo(x, 5);
    t.pointer("up", x + 50, 50);
    t.frames(90);
    expect(node.paint.x).toBe(x > 150 ? 500 : 0);
  });
});

function screenCorners(node: UiNode): readonly { readonly x: number; readonly y: number }[] {
  const w = drawnWidth(node);
  const h = drawnHeight(node);
  const pts = [
    { x: 0, y: 0 },
    { x: w, y: 0 },
    { x: w, y: h },
    { x: 0, y: h },
  ];
  return pts.map((pt) => {
    let x = pt.x;
    let y = pt.y;
    for (let n: UiNode | null = node; n; n = n.parent) {
      const o = originInParent(n);
      const sx = drawnScaleX(n);
      const sy = drawnScaleY(n);
      const rot = drawnRotation(n);
      const skew = n.paint.skewX;
      const cx = drawnWidth(n) * 0.5;
      const cy = drawnHeight(n) * 0.5;
      const cos = rot === 0 ? 1 : Math.cos(rot);
      const sin = rot === 0 ? 0 : Math.sin(rot);
      const cSin = skew === 0 ? sin : Math.sin(rot - skew);
      const cCos = skew === 0 ? cos : Math.cos(rot - skew);
      const dx = (x - cx) * sx;
      const dy = (y - cy) * sy;
      x = o.x + cx + dx * cos - dy * cSin;
      y = o.y + cy + dx * sin + dy * cCos;
    }
    return { x, y };
  });
}

function maxCornerError(
  a: readonly { readonly x: number; readonly y: number }[],
  b: readonly { readonly x: number; readonly y: number }[],
): number {
  let max = 0;
  for (let i = 0; i < 4; i++) {
    const err = Math.hypot(a[i]!.x - b[i]!.x, a[i]!.y - b[i]!.y);
    if (err > max) max = err;
  }
  return max;
}

describe("Phase U2-b motionPool, playback, juice, and full-affine FLIP", () => {
  test("zero-GC motion gate: 500 concurrent tracks and timeline step allocate 0 Promises/Sets/Maps when .finished is unread", async () => {
    const nodes: UiNode[] = [];
    const { frames } = setup(() =>
      Box(
        { width: 800, height: 600 },
        Array.from({ length: 100 }, (_, i) => {
          const n = Box({
            width: 20,
            height: 20,
            background: "#ff0000",
            borderColor: "#00ff00",
            opacity: 1,
          });
          nodes[i] = n;
          return n;
        }),
      ),
    );

    const OrigPromise = globalThis.Promise;
    const OrigSet = globalThis.Set;
    const OrigMap = globalThis.Map;
    let promiseCount = 0;
    let setCount = 0;
    let mapCount = 0;

    function TrackedPromise<T>(
      executor: (resolve: (v: T | PromiseLike<T>) => void, reject: (r?: unknown) => void) => void,
    ) {
      promiseCount++;
      return new OrigPromise(executor);
    }
    TrackedPromise.resolve = <T>(v?: T | PromiseLike<T>) => {
      promiseCount++;
      return OrigPromise.resolve(v as T);
    };
    TrackedPromise.reject = (r?: unknown) => {
      promiseCount++;
      return OrigPromise.reject(r);
    };
    TrackedPromise.all = OrigPromise.all.bind(OrigPromise);
    TrackedPromise.race = OrigPromise.race.bind(OrigPromise);
    TrackedPromise.allSettled = OrigPromise.allSettled.bind(OrigPromise);
    TrackedPromise.any = OrigPromise.any.bind(OrigPromise);

    function TrackedSet<T>(values?: Iterable<T> | null) {
      setCount++;
      return new OrigSet(values);
    }
    function TrackedMap<K, V>(entries?: Iterable<readonly [K, V]> | null) {
      mapCount++;
      return new OrigMap(entries);
    }

    // Start 500+ concurrent tracks (5 tracks per node across 100 nodes: x, scaleX, rotate, background, opacity).
    const playbacks = nodes.map((n, i) =>
      n.animate(
        {
          x: i * 2 + 40,
          scaleX: 1.5,
          rotate: 0.8,
          background: "#0088ff",
          opacity: 0.5,
        },
        { duration: 1.0, ease: "linear" },
      ),
    );
    const tl = timeline([
      [nodes[0]!, { y: 50 }, { duration: 0.4, ease: "linear" }],
      [nodes[1]!, { y: 80 }, { duration: 0.4, ease: "linear" }],
    ]);

    // Warm up one frame so initial timeline cue starts cleanly.
    frames(1);

    globalThis.Promise = TrackedPromise as unknown as PromiseConstructor;
    globalThis.Set = TrackedSet as unknown as SetConstructor;
    globalThis.Map = TrackedMap as unknown as MapConstructor;
    try {
      frames(20);
    } finally {
      globalThis.Promise = OrigPromise;
      globalThis.Set = OrigSet;
      globalThis.Map = OrigMap;
    }

    expect(promiseCount).toBe(0);
    expect(setCount).toBe(0);
    expect(mapCount).toBe(0);
    expect(nodes[0]!.paint.x).toBeGreaterThan(0);

    // Lazy .finished allocates on first access and resolves on completion.
    frames(50);
    expect(await playbacks[0]!.finished).toBe(true);
    expect(await tl.finished).toBe(true);
  });

  test("interruptibility gate: retargeting an active spring 10x mid-flight preserves C1 velocity continuity", async () => {
    const { node, frames } = one();
    const targets = [200, -120, 350, 40, -240, 180, -90, 310, 60, 150];
    const instant = 1e-6;
    let maxDeltaV = 0;

    let playback = node.animate({ x: targets[0] }, "bouncy");
    for (let i = 1; i < targets.length; i++) {
      frames(3);
      const vBefore = velocityOf(node, "x");
      const turnPos = node.paint.x;
      playback = node.animate({ x: targets[i] }, "bouncy");
      expect(node.paint.x).toBe(turnPos);
      const vAfter = velocityOf(node, "x");

      const deltaV = Math.abs(vAfter - vBefore);
      if (deltaV > maxDeltaV) maxDeltaV = deltaV;

      // Also verify finite-difference slope on the next instant matches the preserved velocity.
      frames(1, instant);
      const slopeAfter = (node.paint.x - turnPos) / instant;
      expect(Math.abs(slopeAfter - vBefore)).toBeLessThan(0.1);
    }
    expect(maxDeltaV).toBeLessThan(1e-6);

    // Also verify all accelerations settle at the final target.
    frames(180);
    expect(node.paint.x).toBe(150);
    expect(await playback.finished).toBe(true);
  });

  test("Playback controls: pause, resume, setSpeed, seek, reverse, and cancel work on node.animate, animate, and timeline", async () => {
    const { node: n1, frames: f1 } = one();
    const p1 = n1.animate({ x: 100 }, { duration: 1.0, ease: "linear" });
    f1(15); // 0.25s -> x = 25
    expect(n1.paint.x).toBeCloseTo(25, 4);

    p1.pause();
    f1(15);
    expect(n1.paint.x).toBeCloseTo(25, 4);

    p1.resume();
    p1.setSpeed(2);
    f1(15); // 0.25s * 2 = +0.5s -> 0.75s -> x = 75
    expect(n1.paint.x).toBeCloseTo(75, 4);

    p1.seek(-1);
    expect(n1.paint.x).toBe(0);
    p1.seek(5);
    expect(n1.paint.x).toBe(100);
    p1.seek(0.5);
    expect(n1.paint.x).toBeCloseTo(50, 4);

    p1.reverse();
    p1.setSpeed(1);
    f1(15); // 0.5 - 0.25 = 0.25 -> x = 25
    expect(n1.paint.x).toBeCloseTo(25, 4);
    f1(20); // crosses 0 -> settles at 0
    expect(n1.paint.x).toBe(0);
    expect(await p1.finished).toBe(true);

    // reverse() from rest at t = 0 settles cleanly without abrupt jump
    const fromRest = n1.animate({ x: [10, 110] }, { duration: 0.4, ease: "linear" });
    fromRest.reverse();
    f1(1);
    expect(n1.paint.x).toBe(10);
    expect(await fromRest.finished).toBe(true);

    expect(() => n1.animate({ x: 50 }, "fast").setSpeed(-1)).toThrow();
    expect(() => n1.animate({ x: 50 }, "fast").seek(Number.NaN)).toThrow();

    // Multi-node animate() playback controls + cancel
    const nodes: UiNode[] = [];
    const multi = setup(() => [(nodes[0] = Box(square)), (nodes[1] = Box(square))]);
    const pm = animate(nodes, { x: 100 }, { duration: 1.0, ease: "linear" });
    pm.seek(0.4);
    expect(nodes[0]!.paint.x).toBeCloseTo(40, 4);
    expect(nodes[1]!.paint.x).toBeCloseTo(40, 4);
    pm.pause();
    multi.frames(10);
    expect(nodes[0]!.paint.x).toBeCloseTo(40, 4);
    pm.resume();
    pm.cancel();
    expect(await pm.finished).toBe(false);
    const frozen = nodes[0]!.paint.x;
    multi.frames(10);
    expect(nodes[0]!.paint.x).toBeCloseTo(frozen, 4);

    // Timeline playback controls: pause, resume, setSpeed, seek forward/backward, reverse across cues
    const tlNodes: UiNode[] = [];
    const tlApp = setup(() => [(tlNodes[0] = Box(square)), (tlNodes[1] = Box(square))]);
    const [a, b] = tlNodes as [UiNode, UiNode];
    const tl = timeline([
      [a, { x: [0, 100] }, { duration: 0.5, ease: "linear" }],
      [b, { y: [0, 200] }, { duration: 0.5, ease: "linear" }],
    ]);
    tl.seek(0.75);
    expect(a.paint.x).toBeCloseTo(100, 4);
    expect(b.paint.y).toBeCloseTo(100, 4);
    tl.seek(0.25);
    expect(a.paint.x).toBeCloseTo(50, 4);
    expect(b.paint.y).toBe(0);
    tl.pause();
    tlApp.frames(10);
    expect(a.paint.x).toBeCloseTo(50, 4);
    tl.resume();
    tl.setSpeed(2);
    tlApp.frames(15); // 0.25 + 0.25*2 = 0.75
    expect(a.paint.x).toBeCloseTo(100, 4);
    expect(b.paint.y).toBeCloseTo(100, 4);
    tl.reverse();
    tl.setSpeed(1);
    tlApp.frames(30); // 0.75 - 0.5 = 0.25 -> crosses 0.5 back into cue 0
    expect(b.paint.y).toBeCloseTo(0, 4);
    expect(a.paint.x).toBeLessThan(80);
    expect(a.paint.x).toBeGreaterThan(20);
    tlApp.frames(20);
    expect(a.paint.x).toBe(0);
    expect(await tl.finished).toBe(true);
  });

  test("juice presets: pop anisotropic scaleX/scaleY and volume-preserving squashPop", async () => {
    const { node, frames } = one({ scale: 2 });
    const p = pop(node, {
      scaleX: 1.4,
      scaleY: 0.7,
      duration: 0.3,
      spring: { frequency: 4, damping: 0.5 },
    });
    expect(node.paint.scaleX).toBeCloseTo(1.4, 5);
    expect(node.paint.scaleY).toBeCloseTo(0.7, 5);
    frames(120);
    expect(node.paint.scaleX).toBe(1);
    expect(node.paint.scaleY).toBe(1);
    expect(await p.finished).toBe(true);

    // squashPop volume preservation across frames + composability + clean cancel
    const sq = squashPop(node, { amount: 0.25, duration: 0.35, bounce: 0.5 });
    expect(node.paint.scaleX).toBeCloseTo(1.25, 5);
    expect(node.paint.scaleY).toBeCloseTo(0.8, 5);
    expect(node.paint.scaleX * node.paint.scaleY).toBeCloseTo(1, 5);
    for (let i = 0; i < 10; i++) {
      frames(1);
      expect(node.paint.scaleX * node.paint.scaleY).toBeCloseTo(1, 5);
    }
    sq.cancel();
    expect(node.paint.scaleX).toBe(1);
    expect(node.paint.scaleY).toBe(1);
    expect(await sq.finished).toBe(false);
  });

  test("full-affine SharedElements FLIP: rotated, anisotropic, mirrored, per-corner radii, border/opacity, and crossfade", () => {
    // 1. Rotated (45deg) + anisotropically scaled + mirrored + border/radius/opacity morph
    const open = signal(false);
    let src!: UiNode;
    let dest!: UiNode;
    const t = setup(() => [
      Show(
        () => !open(),
        () =>
          (src = Box({
            position: "absolute",
            left: 60,
            top: 80,
            width: 100,
            height: 80,
            rotate: Math.PI / 4,
            scaleX: -1.5,
            scaleY: 0.7,
            radius: [20, 4, 12, 8],
            borderWidth: [4, 2, 6, 1],
            borderColor: "#ff0000",
            background: "#00ff00",
            opacity: 0.4,
            sharedId: "affine-card",
            exit: false,
          })),
      ),
      Show(
        open,
        () =>
          (dest = Box({
            position: "absolute",
            left: 340,
            top: 220,
            width: 180,
            height: 120,
            rotate: 0,
            scaleX: 1,
            scaleY: 1,
            radius: [0, 16, 24, 6],
            borderWidth: [1, 3, 1, 2],
            borderColor: "#0000ff",
            background: "#ffffff",
            opacity: 0.9,
            sharedId: "affine-card",
          })),
      ),
    ]);

    const expectedCorners = screenCorners(src);
    open.set(true);
    t.frames(1, 1e-6);

    expect(t.ui.shared.flying.has(dest)).toBe(true);
    const frame1Corners = screenCorners(dest);
    expect(maxCornerError(frame1Corners, expectedCorners)).toBeLessThan(0.5);
    expect(dest.paint.radiusTopLeft).toBeCloseTo(20, 1);
    expect(dest.paint.radiusTopRight).toBeCloseTo(4, 1);
    expect(dest.paint.radiusBottomRight).toBeCloseTo(12, 1);
    expect(dest.paint.radiusBottomLeft).toBeCloseTo(8, 1);
    expect(dest.paint.borderTopWidth).toBeCloseTo(4, 1);
    expect(dest.paint.borderRightWidth).toBeCloseTo(2, 1);
    expect(dest.paint.borderBottomWidth).toBeCloseTo(6, 1);
    expect(dest.paint.borderLeftWidth).toBeCloseTo(1, 1);
    expect(dest.paint.borderColor[0]).toBeGreaterThan(250);
    expect(dest.paint.opacity).toBeCloseTo(0.4, 2);

    t.frames(90);
    expect(t.ui.shared.flying.has(dest)).toBe(false);
    expect(dest.paint.rotate).toBeCloseTo(0, 4);
    expect(dest.paint.scaleX).toBeCloseTo(1, 4);
    expect(dest.paint.scaleY).toBeCloseTo(1, 4);
    expect(dest.paint.radiusTopLeft).toBeCloseTo(0, 2);
    expect(dest.paint.radiusTopRight).toBeCloseTo(16, 2);
    expect(dest.paint.radiusBottomRight).toBeCloseTo(24, 2);
    expect(dest.paint.radiusBottomLeft).toBeCloseTo(6, 2);
    expect(dest.paint.borderColor[2]).toBeCloseTo(255, 0);
    expect(dest.paint.opacity).toBeCloseTo(0.9, 3);

    // 2. Dual-holder crossfade: true, including completion and mid-flight interruption
    const detailOpen = signal(false);
    let cardA!: UiNode;
    let cardB!: UiNode;
    const cf = setup(() => [
      (cardA = Box({
        position: "absolute",
        left: 30,
        top: 40,
        width: 100,
        height: 60,
        rotate: Math.PI / 6,
        opacity: 0.8,
        sharedId: "cf-card",
      })),
      Show(
        detailOpen,
        () =>
          (cardB = Box({
            position: "absolute",
            left: 300,
            top: 200,
            width: 200,
            height: 140,
            opacity: 1,
            sharedId: "cf-card",
            crossfade: true,
          })),
      ),
    ]);

    const srcCorners = screenCorners(cardA);
    detailOpen.set(true);
    cf.frames(1, 1e-6);

    expect(cf.ui.shared.flying.has(cardB)).toBe(true);
    expect(maxCornerError(screenCorners(cardB), srcCorners)).toBeLessThan(0.5);
    expect(cardA.concealed).toBe(false);
    expect(cardB.concealed).toBe(false);
    expect(cardB.paint.opacity).toBeLessThan(0.1);
    expect(cardA.paint.opacity).toBeGreaterThan(0.7);

    // Mid-flight interruption restores cardA seamlessly and cleans flying
    cf.frames(5);
    expect(cardA.paint.opacity).toBeLessThan(0.8);
    expect(cardB.paint.opacity).toBeGreaterThan(0.05);
    detailOpen.set(false);
    cf.frames(1, 1e-6);
    expect(cardA.concealed).toBe(false);
    cf.frames(90);
    expect(cf.ui.shared.flying.size).toBe(0);
    expect(cardA.concealed).toBe(false);
    expect(cardA.paint.opacity).toBeCloseTo(0.8, 3);

    // Full completion conceals cardA and restores its opacity target
    detailOpen.set(true);
    cf.frames(90);
    expect(cf.ui.shared.flying.size).toBe(0);
    expect(cardA.concealed).toBe(true);
    expect(cardA.paint.opacity).toBeCloseTo(0.8, 3);
    expect(cardB.paint.opacity).toBeCloseTo(1, 3);
  });

  test("MF-1..MF-3: retargeted & reversed springs, paused unmount cleanup, large spring seek, and delayed pose", async () => {
    // MF-1: reactive spring retarget updates final target (100 -> 200) and reversed spring ends at start (10)
    const rx = signal(0);
    const reactiveApp = one({ x: rx, transition: { duration: 0.4, bounce: 0.25 } });
    rx.set(100);
    reactiveApp.frames(6);
    rx.set(200);
    reactiveApp.frames(240);
    expect(reactiveApp.node.paint.x).toBeCloseTo(200, 4);

    const revSpring = one();
    const pr = revSpring.node.animate({ x: [10, 100] }, { duration: 0.5, bounce: 0.35 });
    revSpring.frames(11);
    pr.reverse();
    revSpring.frames(240);
    expect(revSpring.node.paint.x).toBeCloseTo(10, 4);
    expect(await pr.finished).toBe(true);

    // MF-2: paused run on conditional unmount with default exit immediately frees slot & does not stall leaving
    const open = signal(true);
    let leavingNode!: UiNode;
    const unm = setup(() => Show(open, () => (leavingNode = Box({ width: 100, height: 100 }))));
    const pausedRun = leavingNode.animate({ x: 100 }, { duration: 1, ease: "linear" });
    pausedRun.pause();
    open.set(false);
    for (let i = 0; i < 60; i++) unm.frames(1);
    expect(unm.ui.motionPool.activeCount).toBe(0);
    expect(unm.ui.leaving.has(leavingNode)).toBe(false);
    expect(await pausedRun.finished).toBe(false);

    // MF-3: spring seek(100) avoids RangeError, reverse()->seek(0) returns 0, delayed pop seek holds 1
    const sp = one();
    const ps = sp.node.animate({ x: [0, 100] }, { duration: 0.5, bounce: 0.25, delay: 0.2 });
    ps.seek(100);
    expect(sp.node.paint.x).toBeCloseTo(100, 4);
    ps.reverse();
    ps.seek(0);
    expect(sp.node.paint.x).toBe(0);

    const dp = pop(sp.node, {
      scaleX: 1.6,
      scaleY: 0.7,
      delay: 0.5,
      duration: 1,
      ease: "linear",
      spring: false,
    });
    sp.frames(12);
    expect(sp.node.paint.scaleX).toBe(1);
    dp.seek(0.2);
    expect(sp.node.paint.scaleX).toBe(1);
  });

  test("MF-4..MF-7 & SF-1..SF-4: timeline rewind, sheared affine FLIP, crossfade ownership, clamped radii, squashPop, animated fps, terminal reverse", async () => {
    // MF-4: timeline rewind across sequential implicit-start cues & immutable color snapshot
    const tApp = one({ background: "#ff0000" });
    tApp.node.animate({ background: "#0000ff" }, { duration: 1, ease: "linear" });
    tApp.frames(15); // 0.25s
    const c = tApp.node.paint.background;
    const colorAtCreation = [c[0], c[1], c[2], c[3]] as const;
    const tlColor = timeline([
      [tApp.node, { background: "#00ff00" }, { duration: 1, ease: "linear", at: 0.5 }],
    ]);
    tApp.frames(15);
    tlColor.seek(0);
    expect(tApp.node.paint.background).toEqual(colorAtCreation);

    const tlSeqApp = one();
    const tlSeq = timeline([
      [tlSeqApp.node, { x: 100 }, { duration: 1, ease: "linear" }],
      [tlSeqApp.node, { x: 200 }, { duration: 1, ease: "linear" }],
    ]);
    tlSeq.seek(9);
    expect(tlSeqApp.node.paint.x).toBe(200);
    tlSeq.reverse();
    tlSeq.seek(2);
    tlSeqApp.ui.update(0.5);
    expect(tlSeqApp.node.paint.x).toBeCloseTo(150, 4);
    tlSeqApp.ui.update(0.75);
    expect(tlSeqApp.node.paint.x).toBeCloseTo(75, 4);
    tlSeqApp.ui.update(0.75);
    tlSeqApp.ui.update(0.01);
    expect(tlSeqApp.node.paint.x).toBeCloseTo(0, 4);
    expect(await tlSeq.finished).toBe(true);

    // MF-5: sheared nested affine FLIP + signed scale(-1) + real 60 Hz frame 1
    const shearOpen = signal(false);
    let sSrc!: UiNode;
    let sDest!: UiNode;
    const shApp = setup(() => [
      Box(
        {
          position: "absolute",
          width: 360,
          height: 350,
          rotate: (10 * Math.PI) / 180,
          scaleX: 1.5,
          scaleY: 0.7,
        },
        (sSrc = Box({
          position: "absolute",
          left: 35,
          top: 70,
          width: 113,
          height: 79,
          rotate: Math.PI / 4,
          sharedId: "shear-card",
          exit: false,
          transition: { duration: 1, ease: "linear" },
        })),
      ),
      Show(shearOpen, () =>
        Box(
          {
            position: "absolute",
            width: 360,
            height: 350,
            rotate: (-30 * Math.PI) / 180,
            scaleX: 0.8,
            scaleY: 1.4,
          },
          (sDest = Box({
            position: "absolute",
            left: 245,
            top: 135,
            width: 87,
            height: 95,
            scale: -1,
            sharedId: "shear-card",
            enter: false,
            transition: { duration: 1, ease: "linear" },
          })),
        ),
      ),
    ]);
    const expectedShearCorners = screenCorners(sSrc);
    shearOpen.set(true);
    shApp.frames(1, 1 / 60);
    expect(shApp.ui.shared.flying.has(sDest)).toBe(true);
    expect(maxCornerError(screenCorners(sDest), expectedShearCorners)).toBeLessThan(0.5);

    // MF-6: interrupted crossfade preserves authored source opacity & landing restores flight opacity target
    const cfOpen = signal(true);
    const cfDestOpen = signal(false);
    let cfA!: UiNode;
    let cfB!: UiNode;
    const cfApp = setup(() => [
      Show(
        cfOpen,
        () =>
          (cfA = Box({
            position: "absolute",
            left: 10,
            width: 100,
            height: 100,
            opacity: 0.8,
            sharedId: "cf-own",
            crossfade: true,
            transition: { duration: 1, ease: "linear" },
          })),
      ),
      Show(
        cfDestOpen,
        () =>
          (cfB = Box({
            position: "absolute",
            left: 200,
            width: 100,
            height: 100,
            opacity: 0.9,
            sharedId: "cf-own",
            crossfade: true,
            enter: false,
            transition: { duration: 1, ease: "linear" },
          })),
      ),
    ]);
    cfDestOpen.set(true);
    cfApp.ui.update(0);
    cfApp.ui.update(0.3);
    cfA.animate({ opacity: 0.25 }, { duration: 2, ease: "linear" });
    cfApp.ui.update(0.2);
    const priorOpacity = cfA.paint.opacity;
    cfDestOpen.set(false);
    expect(cfA.paint.opacity).toBeCloseTo(priorOpacity, 5);
    cfApp.ui.update(2.1);
    expect(cfA.paint.opacity).toBeCloseTo(0.25, 4);

    cfDestOpen.set(true);
    cfApp.ui.update(0);
    cfApp.ui.update(0.3);
    for (const tr of cfB.tracks.slice()) removeTrack(cfB, tr, false);
    cfApp.ui.update(0);
    expect(cfApp.ui.shared.flying.size).toBe(0);
    expect(cfB.paint.opacity).toBeCloseTo(0.9, 4);

    // MF-7: mixed corner radii & full radius endpoints use adjacent-edge clamping
    const radOpen = signal(false);
    let radDest!: UiNode;
    const radApp = setup(() => [
      Box({
        position: "absolute",
        width: 113,
        height: 79,
        radius: [65, 0, 0, 0],
        sharedId: "rad",
        exit: false,
      }),
      Show(
        radOpen,
        () =>
          (radDest = Box({
            position: "absolute",
            left: 150,
            width: 87,
            height: 95,
            radius: "full",
            sharedId: "rad",
            enter: false,
            transition: { duration: 1, ease: "linear" },
          })),
      ),
    ]);
    radOpen.set(true);
    radApp.ui.update(0);
    expect(radDest.paint.radiusTopLeft).toBeCloseTo(65, 4);
    expect(radDest.paint.radiusTopRight).toBeCloseTo(0, 4);
    radApp.ui.update(0.5);
    // Target clamps 9999 to 43.5 on 87x95, so midpoint is (65 + 43.5)/2 = 54.25 and (0 + 43.5)/2 = 21.75
    expect(radDest.paint.radiusTopLeft).toBeCloseTo(54.25, 3);
    expect(radDest.paint.radiusTopRight).toBeCloseTo(21.75, 3);

    // SF-1: near -1 squashPop preserves exact volume product
    const sqApp = one();
    squashPop(sqApp.node, { amount: -0.98, duration: 1, ease: "linear", spring: false });
    sqApp.ui.update(0.01);
    expect(sqApp.node.paint.scaleX * sqApp.node.paint.scaleY).toBeCloseTo(1, 5);

    // SF-2: animated(..., { fps }) holds stepped poses
    const animSrc = signal(0);
    let shownVal!: () => number;
    const animApp = setup(() => {
      shownVal = animated(animSrc, { duration: 1, ease: "linear", fps: 4 });
      return Box();
    });
    animSrc.set(100);
    animApp.ui.update(0.01);
    expect(shownVal()).toBeCloseTo(25, 5);
    animApp.ui.update(0.01);
    expect(shownVal()).toBeCloseTo(25, 5);

    // SF-4: completed run reverse() is a no-op (terminal)
    const termApp = one();
    const termRun = termApp.node.animate({ x: [0, 100] }, { duration: 0.2, ease: "linear" });
    termApp.frames(20);
    expect(await termRun.finished).toBe(true);
    termRun.reverse();
    termApp.frames(10);
    expect(termApp.node.paint.x).toBe(100);
    expect(termApp.ui.motionPool.activeCount).toBe(0);
  });

  test("R2-MF-1..MF-5 & Q3: spring repeated seek, overlap/stagger seek, fps settlement, squashPop, and shared text shear", () => {
    // R2-MF-1: repeated numeric and color spring seeks after reverse use immutable original curve
    const sA = one({ width: 20, height: 20, background: "#ff0000" });
    const sRef = one({ width: 20, height: 20, background: "#ff0000" });
    const nodeA = sA.node;
    const nodeRef = sRef.node;
    const springOpts = { duration: 0.5, bounce: 0.35 };
    const pA = nodeA.animate({ x: 100, background: "#0000ff" }, springOpts);
    const pRef = nodeRef.animate({ x: 100, background: "#0000ff" }, springOpts);
    sA.frames(1, 0.2);
    pA.reverse();
    pA.seek(0);
    expect(nodeA.paint.x).toBeCloseTo(0, 6);
    expect(nodeA.paint.background).toEqual([255, 0, 0, 1]);
    pA.seek(0.1);
    pRef.seek(0.1);
    expect(nodeA.paint.x).toBeCloseTo(nodeRef.paint.x, 5);
    expect(nodeA.paint.background[0]).toBeCloseTo(nodeRef.paint.background[0], 4);
    expect(nodeA.paint.background[2]).toBeCloseTo(nodeRef.paint.background[2], 4);

    // R2-MF-2: overlapping cues sample handoff point and staggered cues control all targets
    const ovApp = one();
    const ovTl = timeline([
      [ovApp.node, { x: 100 }, { duration: 2, ease: "linear" }],
      [ovApp.node, { x: 200 }, { duration: 1, ease: "linear", at: 1 }],
    ]);
    ovTl.seek(1.5);
    expect(ovApp.node.paint.x).toBeCloseTo(125, 4);

    let stA!: UiNode;
    let stB!: UiNode;
    const stApp = setup(() => [
      (stA = Box({ width: 20, height: 20 })),
      (stB = Box({ width: 20, height: 20 })),
    ]);
    const stTl = timeline([
      [[stA, stB], { x: 100 }, { duration: 1, ease: "linear", stagger: 0.5 }],
    ]);
    stTl.seek(0.75);
    expect(stA.paint.x).toBeCloseTo(75, 4);
    expect(stB.paint.x).toBeCloseTo(25, 4);
    stTl.reverse();
    stApp.ui.update(0.1);
    expect(stA.paint.x).toBeCloseTo(65, 4);
    expect(stB.paint.x).toBeCloseTo(15, 4);

    // R2-MF-4: stepped animated number spring always commits exact goal on settlement
    const stepSig = signal(0);
    let shown!: () => number;
    const stepApp = setup(() => {
      shown = animated(stepSig, { duration: 0.25, bounce: 0, fps: 1 });
      return Box();
    });
    stepSig.set(100);
    for (let i = 0; i < 180; i++) stepApp.ui.update(1 / 60);
    expect(stepApp.ui.motionPool.activeCount).toBe(0);
    expect(shown()).toBeCloseTo(100, 6);

    // R2-MF-5: underdamped squashPop conserves product until simultaneous settlement
    let worstDrift = 0;
    for (const amount of [-0.98, 0.4, 3]) {
      const spApp = one();
      squashPop(spApp.node, { amount, spring: { frequency: 5, damping: 0.12 } });
      for (let i = 0; i < 600; i++) {
        spApp.ui.update(1 / 120);
        const drift = Math.abs(spApp.node.paint.scaleX * spApp.node.paint.scaleY - 1);
        if (drift > worstDrift) worstDrift = drift;
      }
      expect(spApp.ui.motionPool.activeCount).toBe(0);
      expect(spApp.node.paint.scaleX).toBe(1);
      expect(spApp.node.paint.scaleY).toBe(1);
    }
    expect(worstDrift).toBeLessThan(1e-12);

    // Q3: direct shared Text starts full-affine flight under sheared parent transforms
    const txtOpen = signal(false);
    let txtSrc!: UiNode;
    let txtDest!: UiNode;
    const txtShared = {
      sharedId: "shear-text",
      transition: { duration: 1, ease: "linear" },
      exit: false,
      enter: false,
    } as const;
    const txtApp = setup(() => [
      Box(
        {
          position: "absolute",
          width: 360,
          height: 350,
          rotate: Math.PI / 18,
          scaleX: 1.5,
          scaleY: 0.7,
        },
        (txtSrc = Text("Card", { ...txtShared, rotate: Math.PI / 4 })),
      ),
      Box(
        {
          position: "absolute",
          left: 240,
          width: 360,
          height: 350,
          rotate: -Math.PI / 6,
          scaleX: 0.8,
          scaleY: 1.4,
        },
        Show(txtOpen, () => (txtDest = Text("Card", txtShared))),
      ),
    ]);
    const srcLineRect = screenRect(txtSrc, textLayoutOf(txtSrc).lines[0]!);
    txtOpen.set(true);
    txtApp.ui.update(0);
    expect(txtApp.ui.shared.flying.has(txtDest)).toBe(true);
    const destLineRect = screenRect(txtDest, textLayoutOf(txtDest).lines[0]!);
    expect(destLineRect.x).toBeCloseTo(srcLineRect.x, 2);
    expect(destLineRect.y).toBeCloseTo(srcLineRect.y, 2);
    expect(destLineRect.width).toBeCloseTo(srcLineRect.width, 2);
    expect(destLineRect.height).toBeCloseTo(srcLineRect.height, 2);
  });

  test("R3-MF-1..MF-4: reverse overlap ownership, exact boundary reversal, staggered handoff, and squashPop seek", () => {
    // R3-MF-1: reverse inside overlapping cues preserves later cue ownership until crossing back past its start
    const ovApp = one();
    const ovTl = timeline([
      [ovApp.node, { x: 100 }, { duration: 2, ease: "linear" }],
      [ovApp.node, { x: 200 }, { duration: 1, ease: "linear", at: 1 }],
    ]);
    ovTl.seek(1.5);
    expect(ovApp.node.paint.x).toBeCloseTo(125, 5);
    ovTl.reverse();
    ovApp.ui.update(0.25);
    expect(ovApp.node.paint.x).toBeCloseTo(87.5, 5);
    ovApp.ui.update(0.5);
    expect(ovApp.node.paint.x).toBeCloseTo(37.5, 5);

    // R3-MF-2: exact boundary reversal fires callbacks in reverse and reverts instantaneous state without double-firing
    const boundApp = one();
    const seen: string[] = [];
    const boundTl = timeline([
      [boundApp.node, { x: 100 }, { duration: 1, ease: "linear" }],
      [() => seen.push("A"), { at: 0.5 }],
      [() => seen.push("B"), { at: 0.5 }],
      [boundApp.node, { y: 25 }, { at: 0.5, duration: 0 }],
    ]);
    boundApp.ui.update(0.5);
    expect(seen).toEqual(["A", "B"]);
    expect(boundApp.node.paint.y).toBe(25);
    boundTl.pause();
    boundTl.resume();
    boundApp.ui.update(0);
    expect(seen).toEqual(["A", "B"]);
    boundTl.reverse();
    boundApp.ui.update(0.125);
    expect(seen).toEqual(["A", "B", "B", "A"]);
    expect(boundApp.node.paint.y).toBe(0);

    // seek(0.5) -> reverse() -> step to 0.375 also reverts zero-duration state cleanly
    const scrubApp = one();
    const scrubTl = timeline([
      [scrubApp.node, { x: 100 }, { duration: 1, ease: "linear" }],
      [scrubApp.node, { y: 25 }, { at: 0.5, duration: 0 }],
    ]);
    scrubTl.seek(0.5);
    expect(scrubApp.node.paint.y).toBe(25);
    scrubTl.reverse();
    scrubApp.ui.update(0.125);
    expect(scrubApp.node.paint.y).toBe(0);

    // R3-MF-3: staggered group hands off each node at its actual stagger start time in live stepping and seek()
    const makeStagger = () => {
      let a!: UiNode;
      let b!: UiNode;
      const app = setup(() => [
        (a = Box({ width: 20, height: 20 })),
        (b = Box({ width: 20, height: 20 })),
      ]);
      const tl = timeline([
        [b, { x: 100 }, { duration: 2, ease: "linear" }],
        [[a, b], { x: 200 }, { duration: 1, ease: "linear", at: 0.5, stagger: 0.5 }],
      ]);
      return { app, tl, a, b };
    };
    const live = makeStagger();
    const scrub = makeStagger();
    for (let i = 0; i < 12; i++) live.app.ui.update(0.125);
    scrub.tl.seek(1.5);
    expect(live.b.paint.x).toBeCloseTo(125, 5);
    expect(scrub.b.paint.x).toBeCloseTo(125, 5);

    // R3-MF-4: squashPop spring seek preserves exact reciprocal scale area immediately
    const sqApp = one();
    const sqRun = squashPop(sqApp.node, { amount: 0.5, spring: { frequency: 3, damping: 0.25 } });
    sqRun.seek(0.04);
    expect(sqApp.node.paint.scaleX * sqApp.node.paint.scaleY).toBeCloseTo(1, 12);
  });

  test("R4-MF-1 & R4-MF-2: grouped rewind keeps later sibling ownership and clamped stagger computes group end", () => {
    // R4-MF-1: grouped [A, B] rewind does not overwrite B's later cue
    let grpA!: UiNode;
    let grpB!: UiNode;
    const grpApp = setup(() => [
      (grpA = Box({ width: 20, height: 20 })),
      (grpB = Box({ width: 20, height: 20 })),
    ]);
    const grpTl = timeline([
      [[grpA, grpB], { x: 200 }, { duration: 2, ease: "linear" }],
      [grpB, { x: 400 }, { duration: 2, ease: "linear", at: 1 }],
    ]);
    grpTl.seek(2.5);
    expect(grpA.paint.x).toBeCloseTo(200, 5);
    expect(grpB.paint.x).toBeCloseTo(325, 5);
    grpTl.reverse();
    grpApp.ui.update(0.75);
    expect(grpA.paint.x).toBeCloseTo(175, 5);
    expect(grpB.paint.x).toBeCloseTo(212.5, 5);

    // R4-MF-2: clamped negative stagger computes following cue start from clamped group end
    const buildClamped = () => {
      let a!: UiNode;
      let b!: UiNode;
      const app = setup(() => [
        (a = Box({ width: 20, height: 20 })),
        (b = Box({ width: 20, height: 20 })),
      ]);
      const tl = timeline([
        [[a, b], { x: 100 }, { duration: 1, ease: "linear", stagger: () => -0.5 }],
        [b, { y: 100 }, { duration: 1, ease: "linear" }],
      ]);
      return { app, tl, a, b };
    };
    const clLive = buildClamped();
    const clScrub = buildClamped();
    for (let i = 0; i < 6; i++) clLive.app.ui.update(0.125);
    clScrub.tl.seek(0.75);
    expect(clLive.b.paint.x).toBeCloseTo(75, 5);
    expect(clLive.b.paint.y).toBe(0);
    expect(clScrub.b.paint.x).toBeCloseTo(75, 5);
    expect(clScrub.b.paint.y).toBe(0);
    clLive.app.ui.update(0.5);
    expect(clLive.b.paint.y).toBeCloseTo(25, 5);
  });

  test("R5-MF-1: fully advanced staggered group computes groupStart and groupEnd from emitted cues across implicit, relative, and with successors", () => {
    const buildAdvanced = (followAt?: "+0.25" | "-0.25" | "with") => {
      let a!: UiNode;
      let b!: UiNode;
      const app = setup(() => [
        (a = Box({ width: 20, height: 20 })),
        (b = Box({ width: 20, height: 20 })),
      ]);
      const followOpts =
        followAt === undefined
          ? { duration: 1, ease: "linear" as const }
          : { duration: 1, ease: "linear" as const, at: followAt };
      const tl = timeline([
        [
          [a, b],
          { x: 100 },
          {
            duration: 1,
            ease: "linear",
            at: 2,
            stagger: (index) => (index === 0 ? -2.5 : -1.75),
          },
        ],
        [b, { y: 100 }, followOpts],
      ]);
      return { app, tl, a, b };
    };

    const cases: readonly {
      readonly at: "+0.25" | "-0.25" | "with" | undefined;
      readonly start: number;
    }[] = [
      { at: undefined, start: 1.25 },
      { at: "+0.25", start: 1.5 },
      { at: "-0.25", start: 1.0 },
      { at: "with", start: 0 },
    ];
    for (const c of cases) {
      const live = buildAdvanced(c.at);
      const scrub = buildAdvanced(c.at);
      const sampleAt = c.start + 0.125;
      let elapsed = 0;
      while (elapsed < sampleAt) {
        live.app.ui.update(0.125);
        elapsed += 0.125;
      }
      scrub.tl.seek(sampleAt);
      expect(live.b.paint.y).toBeCloseTo(12.5, 5);
      expect(scrub.b.paint.y).toBeCloseTo(12.5, 5);
    }
  });
});
