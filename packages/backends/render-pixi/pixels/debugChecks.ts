import { Camera2D } from "@takten/camera";
import { Render } from "@takten/render";
import { addTransform } from "@takten/transform";

import { check, close, median, shots } from "./report";
import { makeApp } from "./scene";

const SHAPES = 5000;

/** Boxes, circles and lines as the collider view draws them. */
async function manyShapes() {
  const s = await makeApp(800, 600);
  const { debug } = s.render;
  const style = { color: 0x5fe08c };
  let submitMs = 0;
  s.app.frame(0);
  const submit = () => {
    const start = performance.now();
    for (let i = 0; i < SHAPES; i++) {
      const x = 10 + (i % 100) * 7.8;
      const y = 10 + Math.floor(i / 100) * 11;
      if (i % 3 === 0) debug.rect(x, y, 6, 6, style);
      else if (i % 3 === 1) debug.circle(x, y, 4, style);
      else debug.line(x, y, x + 6, y + 6, style);
    }
    submitMs += performance.now() - start;
  };
  s.app.setProfiler(() => performance.now());
  const draw = s.app.frames.find((f) => f.name === "render.draw");
  if (!draw) throw new Error("[pixels] no render.draw frame callback");
  let drawMs = 0;
  const frames = 100;
  for (let i = 0; i < 130; i++) {
    if (i === 30) submitMs = drawMs = 0;
    submit();
    s.frame();
    if (i >= 30) drawMs += draw.lastMs;
  }
  const result = { submitMs: submitMs / frames, drawMs: drawMs / frames };
  check(`${SHAPES} debug shapes take at most 1 ms`, result.submitMs + result.drawMs <= 1, result);
  const capture = async (color: number) => {
    s.render.requestFrameDiagnostic();
    submit();
    debug.rect(400, 580, 12, 12, { color, fill: true });
    s.frame();
    const upload = s.render.consumeFrameDiagnostic()!.stats.uploadBytes;
    const pixels = await s.pixels("display");
    return { upload, color: pixels.at(406, 586) };
  };
  await capture(0x00ff00);
  const stable = await capture(0x00ff00);
  const last = await capture(0x0000ff);
  style.color = 0xff0000;
  const changed = await capture(0xff0000);
  check(
    "debug shapes upload only the changed range, including the last instance",
    last.upload === stable.upload + Float32Array.BYTES_PER_ELEMENT &&
      last.upload < changed.upload &&
      close(
        [stable.color, last.color, changed.color],
        [
          [0, 255, 0],
          [0, 0, 255],
          [255, 0, 0],
        ],
      ),
    { stable, last, changed },
  );
  debug.rect(10, 10, 8, 8, { color: 0xffffff, fill: true });
  s.frame();
  const hidden = (await s.pixels("display")).at(406, 586);
  const visible = await capture(0xff0000);
  check(
    "a smaller instance count hides the tail and a larger one draws it again",
    close(
      [hidden, visible.color],
      [
        [0, 0, 0],
        [255, 0, 0],
      ],
    ),
    { hidden, visible },
  );
  s.dispose();
}

/** Every kind of shape, in the world at zoom 2 and on the screen. */
async function kinds() {
  const s = await makeApp(400, 300);
  const { debug } = s.render;
  // The middle of the screen is 200, 150 in the world, and one unit is two pixels.
  s.world.setField(s.camera, Camera2D, "zoom", 2);
  s.frame();
  const red = { color: 0xff0000 };
  debug.rect(110, 85, 20, 20, { ...red, fill: true }); // 20..60, 20..60 on the screen
  debug.circle(150, 95, 10, { color: 0x00ff00, fill: true }); // around 100, 40
  debug.circle(190, 95, 10, { color: 0x00ff00, width: 4 }); // around 180, 40, radius 20
  debug.line(110, 125, 130, 125, { color: 0x0000ff, width: 6 }); // 20..60 at y 100, 6 pixels
  // An L, which is not convex: 100..140, 80..120 without its upper right quarter.
  debug.path([150, 115, 160, 115, 160, 125, 170, 125, 170, 135, 150, 135], true, {
    ...red,
    fill: true,
  });
  debug.rect(200, 80, 40, 40, { color: 0xffffff, fill: true, screen: true });
  debug.text(20, 160, "Seen\n0 of 3", { color: 0xffff00, size: 24, screen: true });
  debug.text(110, 190, "\u6728 gyq", { size: 24 }); // 20, 230 on the screen
  s.frame();
  const { at, png, all } = await s.pixels();
  shots["debug-kinds"] = png;
  const black = [0, 0, 0];
  const green = [0, 255, 0];
  const expected: [x: number, y: number, color: number[]][] = [
    [40, 40, [255, 0, 0]],
    [100, 40, green],
    [180, 40, black],
    [199, 40, green],
    [40, 100, [0, 0, 255]],
    [40, 106, black],
    [110, 90, [255, 0, 0]],
    [130, 90, black],
    [130, 110, [255, 0, 0]],
    [220, 100, [255, 255, 255]],
  ];
  const seen = expected.map(([x, y]) => at(x, y));
  check(
    "debug shapes are where they belong, also zoomed",
    close(
      seen,
      expected.map(([, , color]) => color),
    ),
    seen,
  );
  const pixels = all();
  const yellow = (top: number, bottom: number) => {
    let count = 0;
    for (let i = top * 400 * 4; i < bottom * 400 * 4; i += 4) {
      const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]] as [number, number, number];
      if (r > 200 && g > 200 && b < 50) count++;
    }
    return count;
  };
  const lines = [yellow(160, 188), yellow(190, 218)];
  check("debug text is drawn on two lines", Math.min(...lines) > 50, lines);
  s.dispose();
}

/** A small view in the corner of a large one. */
async function overlappingViews() {
  const s = await makeApp(400, 300);
  const { debug } = s.render;
  const inset = s.world.spawn();
  addTransform(s.world, inset, { x: 1000, y: 0 });
  s.world.add(inset, Camera2D, {
    order: 1,
    viewportX: 0.5,
    viewportWidth: 0.5,
    viewportHeight: 0.5,
    clearColor: 0x0000ff,
  });
  s.frame();
  debug.rect(0, 0, 400, 20, { color: 0xffffff, alpha: 0.5, fill: true, screen: true });
  debug.circle(1000, 0, 10, { color: 0x00ff00, fill: true }); // in the middle of the inset
  debug.circle(100, 150, 10, { color: 0xff0000, fill: true }); // only in the large view
  s.frame();
  const { at } = await s.pixels();
  const seen = [at(100, 10), at(300, 10), at(300, 75), at(100, 150)];
  const expected = [
    [128, 128, 128],
    [128, 128, 255],
    [0, 255, 0],
    [255, 0, 0],
  ];
  check(
    "each view has its debug shapes, and those on the screen are drawn once",
    close(seen, expected),
    seen,
  );
  s.dispose();
}

/** How much black is to the left of a letter on white, for letters of any size. */
async function textBorder() {
  const s = await makeApp(400, 120);
  const { debug } = s.render;
  const sizes = [8, 12, 24, 48];
  s.world.setField(s.camera, Camera2D, "clearColor", 0xffffff);
  s.frame();
  sizes.forEach((size, i) =>
    debug.text(10 + i * 95, 20, "I", { size, color: 0xff0000, screen: true }),
  );
  s.frame();
  const { all, png } = await s.pixels();
  shots["debug-border"] = png;
  const pixels = all();
  const borders = sizes.map((_, i) => {
    const rows: number[] = [];
    for (let y = 0; y < 120; y++) {
      let black = 0;
      for (let x = 5 + i * 95; x < 95 + i * 95; x++) {
        const at = 4 * (y * 400 + x);
        const [r, g] = [pixels[at] as number, pixels[at + 1] as number];
        if (r > 128 && g < 64) {
          rows.push(black);
          break;
        }
        black += 1 - r / 255;
      }
    }
    return +median(rows).toFixed(2);
  });
  check(
    "the border of debug text is as wide at every size",
    borders.every((b) => b >= 0.5 && b <= 2),
    borders,
  );
  s.dispose();
}

/** A shape with `seconds` stays while zero-time frames draw it, then ends once its duration passes. */
async function beforeReady() {
  const s = await makeApp(100, 100);
  const { debug } = s.app.get(Render);
  debug.circle(50, 50, 20, { color: 0xff0000, fill: true, screen: true, seconds: 0.05 });
  for (let i = 0; i < 5; i++) s.app.frame(0);
  s.frame();
  const seen = (await s.pixels()).at(50, 50);
  s.app.frame(0.1);
  s.frame();
  const later = (await s.pixels()).at(50, 50);
  const expected = [
    [255, 0, 0],
    [0, 0, 0],
  ];
  check("a debug shape waits for its duration, then ends", close([seen, later], expected), [
    seen,
    later,
  ]);
  s.dispose();
}

export const DEBUG_SUITES: Record<string, () => Promise<unknown>> = {
  "debug-border": textBorder,
  "debug-early": beforeReady,
  "debug-views": overlappingViews,
  "debug-kinds": kinds,
  "debug-many": manyShapes,
};
