import { systemFont } from "@takten/text";
import {
  Box,
  Image,
  Text,
  Vector,
  Show,
  signal,
  setConcealed,
  inspectVectorGeometry,
  UiApi,
  type BoxProps,
  type UiNode,
} from "@takten/ui";
import { Effect } from "effect";

import { PixiText } from "../src/text";
import { withInterface } from "./checks";
import { check, close, shots } from "./report";

const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLACK = [0, 0, 0];

type Point = readonly [what: string, x: number, y: number, color: readonly number[]];

/** A box at a fixed place in its parent. */
const at = (
  left: number,
  top: number,
  width: number,
  height: number,
  look: BoxProps,
  children: UiNode[] = [],
) => Box({ position: "absolute", left, top, width, height, ...look }, children);

/** Draws a view on black and compares the colours of single points, at two pixel ratios. */
async function compare(name: string, view: () => UiNode[], points: readonly Point[]) {
  for (const dpr of [1, 2]) {
    const s = await withInterface(dpr);
    s.app.get(UiApi).mount(view);
    await Effect.runPromise(s.assets.whenLoaded());
    s.frame();
    s.frame();
    const shot = await s.pixels();
    shots[`${name}-${dpr}x`] = shot.png;
    const wrong = points
      .map(([what, x, y, color]) => ({ what, color, drawn: shot.at(x, y) }))
      .filter(({ color, drawn }) => !close([[...color]], [drawn]));
    check(`${name} at pixel ratio ${dpr}`, wrong.length === 0, wrong);
    s.dispose();
  }
}

const clipping = () =>
  compare(
    "ui-clip",
    () => [
      at(20, 20, 80, 80, { overflow: "hidden" }, [
        at(-10, -10, 200, 50, { background: "#ff0000" }),
      ]),
      at(120, 20, 80, 80, { overflow: "hidden", radius: 40 }, [
        at(-10, -10, 200, 200, { background: "#ff0000" }),
      ]),
      // The inner one reaches out of the outer one on the right and below.
      at(220, 20, 80, 80, { overflow: "hidden", radius: 20 }, [
        at(40, 40, 80, 80, { overflow: "hidden", radius: 20 }, [
          at(-40, -40, 300, 300, { background: "#ff0000" }),
        ]),
        at(0, 0, 20, 80, { background: "#00ff00" }),
      ]),
      at(20, 120, 80, 80, { overflow: "hidden" }, [
        Image({
          src: "white" as never,
          position: "absolute",
          left: 40,
          top: 40,
          width: 80,
          height: 80,
        }),
      ]),
      at(104, 24, 10, 10, { background: "#00ff00" }),
    ],
    [
      ["inside", 60, 40, RED],
      ["inside, at the corner", 22, 22, RED],
      ["left of it", 16, 40, BLACK],
      ["above it", 60, 16, BLACK],
      ["right of it", 103, 50, BLACK],
      ["the clip without content", 60, 80, BLACK],
      ["round: the middle", 160, 60, RED],
      ["round: its edge", 123, 60, RED],
      ["round: the corner", 126, 26, BLACK],
      ["round: the opposite corner", 194, 94, BLACK],
      ["nested: inside both", 280, 80, RED],
      ["nested: the corner of the inner one", 262, 62, BLACK],
      ["nested: the corner of the outer one", 298, 98, BLACK],
      ["nested: inside the inner one only", 310, 80, BLACK],
      ["nested: beside the inner one", 230, 60, GREEN],
      ["nested: the outer corner over a later child", 222, 22, BLACK],
      ["image: inside", 80, 180, [255, 255, 255]],
      ["image: cut off", 104, 180, BLACK],
      ["what comes after a clip is whole", 109, 29, GREEN],
    ],
  );

const opacity = () =>
  compare(
    "ui-opacity",
    () => [
      at(20, 20, 80, 80, { opacity: 0.5, background: "#ff0000" }, [
        at(20, 20, 40, 40, { background: "#00ff00" }),
      ]),
      at(120, 20, 80, 80, { opacity: 0.5, background: "#ff0000" }, [
        at(20, 20, 40, 40, { opacity: 0.5, background: "#00ff00" }, [
          at(0, 0, 20, 40, { background: "#0000ff" }),
        ]),
      ]),
      // Cut inside, and cut from outside.
      at(220, 20, 80, 80, { overflow: "hidden", radius: 40 }, [
        at(0, 0, 80, 80, { opacity: 0.5, background: "#ff0000", overflow: "hidden" }, [
          at(40, 40, 100, 100, { background: "#00ff00" }),
        ]),
      ]),
      at(20, 120, 80, 80, { background: "#0000ff" }),
      at(40, 140, 80, 80, { opacity: 0.5, background: "#ff0000" }, [
        at(10, 10, 60, 60, { background: "#00ff00" }),
      ]),
      at(140, 120, 80, 80, { opacity: 0, background: "#ff0000" }, [
        at(10, 10, 60, 60, { background: "#00ff00" }),
      ]),
    ],
    [
      ["the box", 30, 30, [128, 0, 0]],
      ["a child hides what is behind it in the group", 60, 60, [0, 128, 0]],
      ["nested: the outer box", 130, 30, [128, 0, 0]],
      ["nested: the inner box", 170, 60, [64, 64, 0]],
      ["nested: a child of the inner box", 150, 60, [64, 0, 64]],
      ["clip: the box", 250, 50, [128, 0, 0]],
      ["clip: the child", 270, 70, [0, 128, 0]],
      ["clip: the round corner", 294, 94, BLACK],
      ["clip: outside", 304, 70, BLACK],
      ["over another box", 45, 145, [128, 0, 128]],
      ["a child over another box", 70, 170, [0, 128, 128]],
      ["a child beside the other box", 106, 206, [0, 128, 0]],
      ["opacity 0", 180, 160, BLACK],
    ],
  );

const wash = () =>
  compare(
    "ui-wash",
    () => [
      at(20, 20, 80, 80, { wash: "#0000ff80", background: "#ff0000" }, [
        at(20, 20, 40, 40, { background: "#00ff00" }),
      ]),
      at(120, 20, 80, 80, { wash: "#0000ff80" }, [
        Image({ src: "white" as never, width: 40, height: 80 }),
      ]),
      at(220, 20, 80, 80, { wash: "#0000ff80", opacity: 0.5, background: "#ff0000" }, [
        at(20, 20, 40, 40, { background: "#00ff00" }),
      ]),
      at(20, 120, 80, 80, { wash: "#0000ff", background: "#ff0000", radius: 40 }),
      at(120, 120, 80, 80, { background: "#ff0000" }),
    ],
    [
      ["the box", 30, 30, [127, 0, 128]],
      ["a child", 60, 60, [0, 127, 128]],
      ["an image", 140, 60, [127, 127, 255]],
      ["where the box has nothing", 180, 60, BLACK],
      ["faded: the box", 230, 30, [64, 0, 64]],
      ["faded: a child", 260, 60, [0, 64, 64]],
      ["an opaque wash", 60, 160, [0, 0, 255]],
      ["an opaque wash keeps the shape", 26, 126, BLACK],
      ["the next box has none", 160, 160, RED],
    ],
  );

async function sharedVisibility() {
  const scene = await withInterface();
  const ui = scene.app.get(UiApi);
  const open = signal(false);
  let group!: UiNode;
  let target!: UiNode;
  ui.mount(() => [
    at(20, 30, 45, 45, { sharedId: "token", background: "#00ff00" }),
    Show(open, () => {
      target = at(20, 20, 45, 45, { sharedId: "token", background: "#00ff00", hit: "block" });
      group = at(260, 100, 120, 100, { overflow: "hidden", opacity: 0.25 }, [
        at(0, 0, 120, 100, {}, [target]),
      ]);
      return group;
    }),
  ]);
  await Effect.runPromise(scene.assets.whenLoaded());
  const frame = () => scene.app.frame(1 / 60);
  frame();
  frame();
  open.set(true);
  for (let i = 0; i < 5; i++) frame();
  for (const hidden of [false, true, false]) {
    setConcealed(group, hidden);
    frame();
    const rect = ui.rectOf(target);
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    const pixel = (await scene.pixels()).at(x, y);
    check(
      "transitioning child under " + (hidden ? "hidden" : "visible") + " ancestor",
      close([hidden ? BLACK : GREEN], [pixel]) && (!hidden || !ui.hitTest(x, y)),
      { pixel, x, y },
    );
  }
  scene.dispose();
}

async function retainedHud() {
  await sharedVisibility();
  for (const dpr of [1, 2]) {
    const scene = await withInterface(dpr, {}, true);
    const ui = scene.app.get(UiApi);
    const ring = (left: number, sweep: number, color: number) =>
      Vector({
        position: "absolute",
        left,
        top: 10,
        width: 60,
        height: 60,
        color,
        shape: { kind: "arc", cx: 30, cy: 30, inner: 15, outer: 25, start: 0, sweep },
      });
    const label = () =>
      Text("H", {
        position: "absolute",
        left: 6,
        top: 4,
        fontSize: 32,
        color: "#ff3030",
        textShadow: { x: 2, y: 2, color: "#ffffffcc" },
      });
    const pair = (y: number, bg: number | "transparent") =>
      at(0, y, 180, 50, { background: bg }, [
        at(0, 0, 60, 50, { opacity: 0.5 }, [label()]),
        at(80, 0, 60, 50, { opacity: 0.5 }, [label(), at(50, 0, 2, 2, { background: 1 })]),
      ]);
    const phase = signal(0);
    let clipped!: UiNode;
    ui.mount(() => [
      ring(0, 0, 0xff0000),
      ring(70, 2 * Math.PI, 0xff0000),
      ring(140, Math.PI / 2, 0x00ff00),
      // The last ring is in a later instance chunk and must cover all earlier rings.
      ...Array.from({ length: 1025 }, (_, i) =>
        ring(320, 2 * Math.PI, i === 1024 ? 0x00ff00 : 0xff0000),
      ),
      pair(100, 0),
      pair(160, 0xffffff),
      pair(220, "transparent"),
      Vector({
        position: "absolute",
        left: 220,
        top: 10,
        color: 0xff0000,
        dash: [12, 12],
        dashOffset: phase,
        shape: { kind: "arc", cx: 30, cy: 30, inner: 15, outer: 25, start: 0, sweep: 2 * Math.PI },
      }),
      at(220, 90, 100, 100, { overflow: "hidden", radius: 50 }, [
        at(0, 0, 100, 100, { overflow: "hidden", radius: 20 }, [
          (clipped = Vector({ color: 0xff0000, d: "M0 0H100V100H0Z" })),
        ]),
      ]),
    ]);
    await Effect.runPromise(scene.assets.whenLoaded());
    scene.frame();
    scene.frame();
    const groups = ui.diagnostics.groups;
    const shot = await scene.pixels();
    const points: Point[] = [
      ["empty", 50, 40, BLACK],
      ["hole", 100, 40, BLACK],
      ["full", 120, 40, RED],
      ["after split", 370, 40, GREEN],
      ["clockwise", 184, 54, GREEN],
      ["outside sweep", 184, 26, BLACK],
      ["corner", 223, 93, BLACK],
      ["inside clip", 270, 140, RED],
    ];
    const geometry = inspectVectorGeometry(clipped)!;
    check(
      "inspected rounded clip at " + dpr + "x",
      geometry.containsPoint(270, 140) &&
        !geometry.containsPoint(223, 93) &&
        geometry.triangles.length > 0,
      geometry.clippedBounds,
    );
    const failures = points.filter(
      ([, x, y, expected]) => !close([[...expected]], [shot.at(x, y)]),
    );
    check(
      "retained vector coverage at " + dpr + "x",
      failures.length === 0,
      failures.map(([name, x, y]) => [name, shot.at(x, y)]),
    );
    const pixels = shot.all();
    let error = 0,
      ink = 0;
    for (const y0 of [100, 160, 220])
      for (let y = y0; y < y0 + 50; y++)
        for (let x = 0; x < 45; x++) {
          const i = (400 * y + x) * 4;
          if (pixels[i]! > pixels[i + 1]! + 30) ink++;
          const other = i + 80 * 4;
          for (let c = 0; c < 4; c++) {
            const channel = (base: number) =>
              pixels[base + c]! * (c === 3 ? 1 : pixels[base + 3]! / 255);
            error = Math.max(error, Math.abs(channel(i) - channel(other)));
          }
        }
    check(
      "ancestor fade matches isolated RT at " + dpr + "x",
      ink > 20 && error <= 2 && groups.length === 3 && pixels[4 * (225 * 400 + 1) + 3] === 0,
      { ink, error, groups },
    );
    shots["ui-hud-" + dpr + "x"] = shot.png;
    const dashBefore = shot.at(269, 46);
    phase.set(12);
    scene.frame();
    const shifted = await scene.pixels();
    check("dash phase at " + dpr + "x", dashBefore[0]! > 240 && shifted.at(269, 46)[0]! < 10, [
      dashBefore,
      shifted.at(269, 46),
    ]);
    for (const hidden of [true, false]) {
      setConcealed(clipped, hidden);
      scene.frame();
      const drawn = (await scene.pixels()).at(270, 140);
      check(
        (hidden ? "conceal" : "restore") + " inside static clips at " + dpr + "x",
        close([hidden ? BLACK : RED], [drawn]),
        drawn,
      );
    }
    scene.dispose();
  }
}

async function glyphBudget() {
  const scene = await withInterface(1, { defaultFont: systemFont("system-ui, sans-serif") });
  const label = (value: string, top: number) =>
    Text(value, {
      position: "absolute",
      left: 16,
      top,
      width: 362,
      fontSize: 24,
      color: 0xffffff,
      markup: true,
    });
  // The first row consumes the upload budget and shares the last glyph of the next label.
  const busy = "炮弹火力增强穿透装甲命中目标后减速并引发连环爆炸";
  scene.app
    .get(UiApi)
    .mount(() => [label(busy, 8), label("磁轨炮", 114), label("保留原武器[icon=check]", 197)]);
  async function read(name: string) {
    scene.frame();
    const pixels = await scene.pixels("display");
    shots["ui-glyph-" + name] = pixels.png;
    const data = pixels.all();
    const ink = (top: number, count: number) =>
      Array.from({ length: count }, (_, column) => {
        let painted = 0;
        for (let y = top; y < top + 40; y++)
          for (let x = 19 + column * 24; x < 37 + column * 24; x++)
            if (data[4 * (y * 400 + x)]! > 80) painted++;
        return painted;
      });
    return { name, waiting: scene.render.pending, weapon: ink(114, 3), button: ink(197, 6) };
  }
  const visible = (pixels: number) => pixels > 8;
  try {
    await Effect.runPromise(scene.assets.whenLoaded());
    const initial = await read("cold");
    check(
      "a cold label shows the entire word and its inline icon together",
      initial.waiting &&
        [initial.weapon, initial.button].every(
          (row) => row.every(visible) || row.every((n) => n === 0),
        ),
      initial,
    );
    const warm = await read("warm");
    check(
      "all UI glyphs appear when the atlas catches up",
      !warm.waiting && warm.weapon.every(visible) && warm.button.every(visible),
      warm,
    );
    scene.assets.byPath("font", systemFont("Georgia, serif"));
    await Effect.runPromise(scene.assets.whenLoaded());
    const loaded = await read("unrelated-font");
    check(
      "loading an unrelated font keeps the current HUD visible on the first frame",
      !loaded.waiting && loaded.weapon.every(visible) && loaded.button.every(visible),
      loaded,
    );
    scene.render.resize(400, 300, 2);
    const resized = await read("resized");
    check(
      "a density change keeps the complete labels during upload",
      resized.waiting && resized.weapon.every(visible) && resized.button.every(visible),
      resized,
    );
    const final = await read("settled");
    check(
      "both labels settle at the new density",
      !final.waiting && final.weapon.every(visible) && final.button.every(visible),
      final,
    );
  } finally {
    scene.dispose();
  }
}

async function warmUpWithHud() {
  const scene = await withInterface();
  try {
    scene.app.get(UiApi).mount(() => Text("准备 Ready 123", { fontSize: 26, color: 0xffffff }));
    const warm = Effect.runFork(scene.app.get(PixiText).warmUp("下一关", { font: 0, size: 16 }));
    scene.frame();
    const first = (await scene.pixels("display")).all();
    const pending = scene.render.pending;
    for (let i = 0; i < 12 && scene.render.pending; i++) scene.frame();
    const settled = (await scene.pixels("display")).all();
    const result = warm.pollUnsafe()?._tag;
    const hasText = settled.some((channel, i) => i % 4 === 0 && channel > 80);
    const diff = first.findIndex((channel, i) => channel !== settled[i]);
    check(
      "background warm-up leaves the first frame's glyph budget to the visible HUD",
      pending && !scene.render.pending && result === "Success" && hasText && diff === -1,
      { pending, result, hasText, diff },
    );
  } finally {
    scene.dispose();
  }
}

export const UI_SUITES = {
  "ui-glyph-budget": glyphBudget,
  "ui-glyph-warm-up": warmUpWithHud,
  "ui-hud": retainedHud,
  "ui-clip": clipping,
  "ui-opacity": opacity,
  "ui-wash": wash,
};
