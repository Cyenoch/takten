import { expect, test } from "bun:test";
import { createApp, FRAME_ORDER } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { affine3D } from "@takten/math";
import {
  addTransform3D,
  ChildOf,
  sampleTransform3D,
  setPresentationBasis3D,
  transform3D,
  transform3DRevision,
} from "@takten/transform";
import { SmoothCorrection3D } from "./index";

const point = (x: number) => ({ x, y: 0, z: 0 });
test("a second correction retains the shown pose, uses real-time half lives, clips at cover and snaps on cuts", () => {
  const correction = new SmoothCorrection3D();
  const out = point(0);
  correction.correct(point(0.2), point(0), "normal", Math.PI - 0.1, -Math.PI + 0.1);
  correction.sample(point(0), 0.02, out);
  expect(out.x).toBeCloseTo(0.14142136, 6);
  expect(correction.yawOffset).toBeCloseTo(-0.14142136, 6);
  correction.correct(point(0), point(-0.1), "normal", 0.001, 0);
  correction.sample(point(-0.1), 0, out);
  expect(out.x).toBeCloseTo(0.14142136, 6);
  correction.sample(point(-0.1), 0.04, out);
  expect(out.x).toBeCloseTo(0.02071068, 6);
  correction.reset();
  correction.correct(point(1.5), point(0), "normal");
  correction.sample(point(0), 0.025, out);
  expect(out.x).toBeCloseTo(0.75, 6);
  correction.sample(point(0), 0, out, (_, shown) => {
    shown.x = Math.min(shown.x, 0.25);
  });
  correction.sample(point(0), 0, out);
  expect(out.x).toBe(0.25);
  for (const reason of ["jump", "death", "baseline", "normal"] as const) {
    correction.correct(point(0.3), point(0), "normal");
    correction.correct(point(reason === "normal" ? 1.501 : 0.4), point(0), reason);
    correction.sample(point(0), 0, out);
    expect(out.x).toBe(0);
  }
});

test("one corrected basis feeds the root and its attachment without changing gameplay or retaining camera history after a cut", () => {
  const correction = new SmoothCorrection3D();
  const shown = point(0);
  const basis = affine3D.identity();
  const app = buildTestApp(
    createApp({ presentationEntities: 8 })
      .use(transform3D({ storage: "presentation" }))
      .presentationFrame(
        "sample",
        () =>
          ({ realDt }) => {
            correction.sample(point(1), realDt, shown);
            basis.m03 = shown.x;
            setPresentationBasis3D(app.presentation, root, basis, correction.snapped);
          },
        FRAME_ORDER.views - 3,
      ),
  );
  const w = app.presentation;
  const root = w.spawn(),
    child = w.spawn();
  addTransform3D(w, root);
  addTransform3D(w, child, { x: 2 });
  w.relate(child, ChildOf, root);
  app.frame(0);
  const hash = app.world.stateHash();
  const revision = transform3DRevision(w, root);
  correction.correct(point(1.2), point(1), "normal");
  app.frame(0);
  expect(sampleTransform3D(w, root, 0.5).m03).toBeCloseTo(1.2);
  expect(sampleTransform3D(w, child, 1).m03).toBeCloseTo(3.2);
  expect(transform3DRevision(w, root)).toBe(revision);
  correction.correct(point(1), point(1), "jump");
  app.frame(0);
  expect(sampleTransform3D(w, child, 1).m03).toBe(3);
  expect(transform3DRevision(w, root)).not.toBe(revision);
  expect(app.world.stateHash()).toBe(hash);
});
