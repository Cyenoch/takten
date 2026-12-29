import { expect, test } from "bun:test";
import { LightFrustum } from "./index";

test("finite lights keep tangent faces and corners at both clip distances", () => {
  const view = new LightFrustum();
  view.begin(true, 1, 10, 1, 1);
  expect(view.intersects(1.6, 1.8, 10, 1)).toBe(true);
  expect(view.intersects(1.6, 1.8, 10.01, 1)).toBe(false);
  expect(view.intersects(0, 0, -9, 10, 0, 0, 1, 0.1)).toBe(true);
  expect(view.intersects(0, 0, -9, 10, 0, 0, -1, 0.1)).toBe(false);
  expect(view.intersects(0, 0, -9, 0, 0, 0, -1, 0.1)).toBe(true);
  expect(view.intersects(1 + Math.sin(1.1), 0, 3, 1, 0, 0, 1, 1.1)).toBe(true);
  expect(view.intersects(1.9, 0, 3, 1, 0, 0, 1, 1.1)).toBe(false);
});

test("narrow spotlights must reach both sides of a view corner at the same point", () => {
  const view = new LightFrustum();
  view.begin(true, 1, 10, 1, 1);
  for (const angle of [0.1, 0.0001, 1e-7, 1e-9]) {
    const rim = Math.sin(angle) / Math.SQRT2;
    expect(view.intersects(1 + rim, 1 + rim, 1, 1, 0, 0, 1, angle)).toBe(true);
    expect(view.intersects(1 + 1.1 * rim, 1 + rim, 1, 1, 0, 0, 1, angle)).toBe(false);
  }
  expect(view.intersects(1 + 1e-7, 0, 2, 1e8, 1, 0, 0, 0.01)).toBe(false);
});

test("depth cannot inflate a distant light across an orthographic side plane", () => {
  const view = new LightFrustum();
  view.begin(true, 0.1, 1e9, 1, 1);
  expect(view.intersects(1 + 1.1e-5, 0, 1e8, 1e-5)).toBe(false);
  expect(view.intersects(1 + 1e-5, 0, 1e8, 1e-5)).toBe(true);
  expect(view.intersects(1 + 5e-7, 0, 1e8, 1, 0, 0, 1, 1e-7)).toBe(false);
  expect(view.intersects(1 + 5e-8, 0, 1e8, 1, 0, 0, 1, 1e-7)).toBe(true);
  view.begin(true, 0.1, 1e8 + 0.5, 1, 1);
  expect(view.intersects(1 + 5e-7, 0, 1e8, 1, 0, 0, 1, 1e-7)).toBe(false);
  expect(view.intersects(1 + 6e-8, 0, 1e8, 1, 0, 0, 1, 1e-7)).toBe(false);
  expect(view.intersects(1 + 5e-8, 0, 1e8, 1, 0, 0, 1, 1e-7)).toBe(true);
});

test("a tangent spot just inside the end of a long clipped edge stays visible", () => {
  const view = new LightFrustum();
  view.begin(true, 1, 2, 2e-12, 1, 1, 1);
  // The rim reaches the near top edge at x + 0.6. The edge ends at zero.
  const y = 0.8 / Math.SQRT2;
  const tilt = Math.asin(0.6) + 0.1;
  const d = Math.cos(tilt) / Math.SQRT2;
  const reaches = (x: number) => view.intersects(x, y, 1 - y, 1, Math.sin(tilt), -d, d, 0.1);
  expect(reaches(-0.60001)).toBe(true);
  expect(reaches(-0.59999)).toBe(false);
});

test("a wide backward-facing spotlight can just reach the near plane with its rim", () => {
  const view = new LightFrustum();
  view.begin(true, 1, 10, 1, 1);
  const slope = 1e-5;
  const angle = Math.PI / 2 - 1e-7;
  const tilt = slope + 1e-7;
  const contact = 1 - Math.sin(slope);
  const reaches = (z: number) =>
    view.intersects(Math.cos(slope), 0, z, 1, -Math.sin(tilt), 0, -Math.cos(tilt), angle);
  expect(reaches(contact)).toBe(true);
  expect(reaches(contact - 1e-7)).toBe(false);
});

test("a shifted and reflected lens clips the light volume in the current view", () => {
  const view = new LightFrustum();
  // X in [depth, 3*depth], Y in [-depth, depth].
  view.begin(false, 1, 1e12, -1, 1, 2);
  expect(view.intersects(0, 0, 4, 1)).toBe(false);
  expect(view.intersects(4, 4, 4, 1)).toBe(true);
  expect(view.intersects(3, 5, 4, Math.SQRT2)).toBe(true);
  expect(view.intersects(3, 5, 4, 1.4)).toBe(false);
  view.begin(true, 1, 10, 1, 1, -3, 0);
  expect(view.intersects(4, 4, 4, 1)).toBe(false);
  expect(view.intersects(1, 0, 4, 1, 1, 0, 0, 0.001)).toBe(true);
});
