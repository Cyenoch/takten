import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { EntityId } from "@takten/ecs";

import {
  addTransform,
  ChildOf,
  GlobalTransform2D,
  Inherit2D,
  PrevGlobalTransform2D,
  Transform2D,
  transformPlugin,
} from "./index";

test("a child's global transform follows its parent's translation, rotation and scale", () => {
  const app = buildTestApp(createApp().use(transformPlugin));
  const w = app.world;
  const parent = w.spawn();
  addTransform(w, parent, { x: 100, y: 0, rotation: Math.PI / 2, scaleX: 2, scaleY: 2 });
  const child = w.spawn();
  addTransform(w, child, { x: 10, y: 0 });
  w.relate(child, ChildOf, parent);
  app.step();
  const g = w.get(child, GlobalTransform2D);
  // Rotating (10, 0) by 90° gives (0, 10); scale 2 gives (0, 20); then the parent's offset.
  expect(g.tx).toBeCloseTo(100);
  expect(g.ty).toBeCloseTo(20);
});

test("a newly spawned child starts where its parent puts it, so it is not drawn moving in", () => {
  const app = buildTestApp(createApp().use(transformPlugin));
  const w = app.world;
  const parent = w.spawn();
  addTransform(w, parent, { x: 100 });
  app.step();
  const child = w.spawn();
  addTransform(w, child, { x: 5 });
  w.relate(child, ChildOf, parent);
  app.step();
  expect(w.get(child, PrevGlobalTransform2D).tx).toBe(105);
  expect(w.get(child, GlobalTransform2D).tx).toBe(105);
});

test("a visual is where the game put it in the same frame, with its children, and steps do not move it", () => {
  const app = buildTestApp(createApp({ presentationEntities: 8 }).use(transformPlugin));
  const visuals = app.presentation;
  const [parent, child] = [visuals.spawn(), visuals.spawn()];
  addTransform(visuals, parent, { x: 10 });
  addTransform(visuals, child, { x: 5 });
  visuals.relate(child, ChildOf, parent);
  const placeOf = (e: EntityId) => visuals.get(e, GlobalTransform2D).tx;

  app.frame(0);
  expect([placeOf(parent), placeOf(child)]).toEqual([10, 15]);
  // Drawn with any share of a step, it is there and not on the way from where it was.
  visuals.setField(parent, Transform2D, "x", 100);
  app.frame(0.001);
  expect(visuals.get(child, PrevGlobalTransform2D).tx).toBe(105);

  visuals.setField(parent, Transform2D, "x", 30);
  app.step();
  expect(placeOf(child)).toBe(105);
});

test("a visual that does not take the rotation of its parent keeps its own, at the place the parent gives it", () => {
  const app = buildTestApp(createApp({ presentationEntities: 8 }).use(transformPlugin));
  const visuals = app.presentation;
  const [parent, child] = [visuals.spawn(), visuals.spawn()];
  addTransform(visuals, parent, { x: 10, rotation: Math.PI / 2 });
  addTransform(visuals, child, { x: 5 });
  visuals.relate(child, ChildOf, parent);
  visuals.add(child, Inherit2D, { rotation: false });
  app.frame(0);
  const { a, b, tx, ty } = visuals.get(child, GlobalTransform2D);
  expect([a, b, tx, ty].map((n) => Math.round(n * 1e6) / 1e6)).toEqual([1, 0, 10, 5]);
});
