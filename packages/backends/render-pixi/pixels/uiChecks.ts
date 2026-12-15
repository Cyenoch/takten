import { Box, Image, UiApi, type BoxProps, type UiNode } from "@takten/ui";
import { Effect } from "effect";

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

export const UI_SUITES = { "ui-clip": clipping, "ui-opacity": opacity, "ui-wash": wash };
