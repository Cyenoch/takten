import { expect, test } from "bun:test";
import { Matrix, type Container } from "pixi.js";

import { cutQuads, type Cut } from "./cut";

const at = (world: Matrix): Container => ({ worldTransform: world }) as Container;
const quad = (x: number, y: number, w: number, h: number) => ({
  positions: [x, y, x + w, y, x + w, y + h, x, y + h],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1],
  start: 0,
  vertices: 4,
});
const cut = (
  container: Container,
  x: number,
  y: number,
  width: number,
  height: number,
  outer?: Cut,
) => ({ container, x, y, width, height, outer }) satisfies Cut;

/** What a point of the picture ends up at must not depend on the cut: only less of it is drawn. */
test("what is left of a quad shows the same part of its texture in the same place", () => {
  const world = new Matrix().scale(2, 2).rotate(0.3).translate(50, 20);
  const window = at(
    new Matrix().translate(-10, 5).scale(0.5, 0.5).append(new Matrix()).prepend(world),
  );
  const outer = cut(at(world), 0, 0, 100, 18);
  const r = cutQuads(quad(0, 10, 40, 20), cut(window, 30, 0, 40, 1000, outer), world);
  const [x0, y0] = [r.positions[0] as number, r.positions[1] as number];
  const [x1, y1] = [r.positions[4] as number, r.positions[5] as number];
  // The window starts at (30 - 10) / 2 = 10 and ends at 30; the one around it ends at 18.
  expect([x0, y0, x1, y1].map((v) => Math.round(v * 1e3) / 1e3)).toEqual([10, 10, 30, 18]);
  expect(Array.from(r.uvs.slice(0, 8)).map((v) => Math.round(v * 1e3) / 1e3)).toEqual([
    0.25, 0, 0.75, 0, 0.75, 0.4, 0.25, 0.4,
  ]);
});

test("a quad outside of the window takes no space", () => {
  const world = new Matrix();
  const r = cutQuads(quad(200, 0, 40, 20), cut(at(world), 0, 0, 100, 100), world);
  expect(r.positions[0]).toBe(r.positions[2] as number);
});
