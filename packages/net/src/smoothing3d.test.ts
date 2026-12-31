import { expect, test } from "bun:test";
import { spatialAudio3D } from "@takten/audio/spatial3d";
import { camera3D, Camera3D, cameraPlugin } from "@takten/camera";
import { createApp, FRAME_ORDER } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { affine3D } from "@takten/math";
import { headlessRender, project3D, Render } from "@takten/render";
import {
  addTransform3D,
  ChildOf,
  sampleTransform3D,
  setPresentationBasis3D,
  transform3D,
  transform3DRevision,
  transformPlugin,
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
  correction.reset();
  correction.correct(point(0.009), point(0), "normal", Math.PI / 900, 0);
  correction.sample(point(0), 0, out);
  expect(out.x).toBe(0);
  expect(correction.yawOffset).toBe(0);
  for (const reason of ["jump", "death", "baseline", "observation", "normal"] as const) {
    correction.correct(point(0.3), point(0), "normal");
    correction.correct(point(reason === "normal" ? 1.501 : 0.4), point(0), reason);
    correction.sample(point(0), 0, out);
    expect(out.x).toBe(0);
  }
});

test("sampling in place preserves the uncorrected clip origin and the remaining displacement", () => {
  const correction = new SmoothCorrection3D();
  const position = { x: 1, y: 2, z: 3 };
  correction.correct({ x: 1.4, y: 2.6, z: 3.8 }, position, "normal");
  correction.sample(position, 0, position, (origin, shown) => {
    expect(origin).toEqual({ x: 1, y: 2, z: 3 });
    shown.x = Math.min(shown.x, origin.x + 0.2);
  });
  expect(position).toEqual({ x: 1.2, y: 2.6, z: 3.8 });
  correction.sample(point(0), 0.025, position);
  expect(position.x).toBeCloseTo(0.1);
  expect(position.y).toBeCloseTo(0.3);
  expect(position.z).toBeCloseTo(0.4);
});

test("one corrected root moves the attachment, camera, listener and HUD together without moving gameplay", () => {
  const correction = new SmoothCorrection3D();
  const shown = point(0);
  const basis = affine3D.identity();
  let actor = 1;
  const app = buildTestApp(
    createApp({ presentationEntities: 8 })
      .use(transformPlugin)
      .use(transform3D({ storage: "presentation" }))
      .use(cameraPlugin)
      .use(camera3D({ storage: "presentation" }))
      .use(headlessRender({ size: { width: 640, height: 360, pixelRatio: 1 } }))
      .presentationFrame(
        "sample",
        (app) => {
          let bound = actor;
          let restore = app.world.restoreCount;
          return ({ realDt }) => {
            if (bound !== actor || restore !== app.world.restoreCount) {
              correction.reset();
              bound = actor;
              restore = app.world.restoreCount;
            }
            correction.sample(point(actor), realDt, shown);
            basis.m03 = shown.x;
            setPresentationBasis3D(app.presentation, root, basis, correction.snapped);
          };
        },
        FRAME_ORDER.poseInput,
      ),
  );
  const w = app.presentation;
  const root = w.spawn(),
    child = w.spawn();
  addTransform3D(w, root);
  addTransform3D(w, child, { x: 2 });
  w.relate(child, ChildOf, root);
  const camera = w.spawn();
  addTransform3D(w, camera, { z: 5 });
  w.add(camera, Camera3D, { projection: "orthographic", height: 6, near: 0.1, far: 30 });
  w.relate(camera, ChildOf, root);
  function checkView(x: number) {
    const view = app.get(Render).views[0]!;
    if (view.kind !== "3d") throw new Error("Expected a spatial camera");
    expect(view.pose.m03).toBeCloseTo(x);
    const ear = spatialAudio3D.view(app, { world: "presentation", camera });
    expect(ear?.x).toBeCloseTo(x);
    expect(ear).toMatchObject({ z: 5 });
    const attachment = sampleTransform3D(w, child, 1);
    expect(attachment.m03).toBeCloseTo(x + 2);
    // At 60 pixels per metre the marker moves with the actor, the landmark stays put.
    const marker = project3D(view, point(attachment.m03));
    const landmark = project3D(view, point(0));
    if (marker.kind !== "visible" || landmark.kind !== "visible")
      throw new Error("Missing HUD target");
    expect(marker.x).toBeCloseTo(440);
    expect(landmark.x).toBeCloseTo(320 - 60 * x);
  }
  app.frame(0);
  checkView(1);
  const hash = app.world.stateHash();
  const revision = transform3DRevision(w, root);
  correction.correct(point(1.2), point(1), "normal");
  app.frame(0);
  expect(sampleTransform3D(w, root, 0.5).m03).toBeCloseTo(1.2);
  checkView(1.2);
  expect(transform3DRevision(w, root)).toBe(revision);
  correction.correct(point(1), point(1), "jump");
  app.frame(0);
  checkView(1);
  expect(transform3DRevision(w, root)).not.toBe(revision);
  const saved = app.world.snapshot();
  correction.correct(point(1.3), point(1), "normal");
  app.frame(0);
  checkView(1.3);
  app.world.restore(saved);
  app.frame(0);
  checkView(1);
  expect(correction.snapped).toBe(true);
  correction.correct(point(1.3), point(1), "normal");
  actor = 2;
  app.frame(0);
  checkView(2);
  expect(correction.snapped).toBe(true);
  expect(app.world.stateHash()).toBe(hash);
});
