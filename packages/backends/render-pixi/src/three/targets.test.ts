import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import { view2D, view3D, type TargetView } from "@takten/render";
import { checkTargetOrder } from "../targetOrder";

test("a mixed target chain must have one earlier producer per read, excluding self", () => {
  const common = { viewport: { x: 0, y: 0, width: 32, height: 32 }, clearColor: 0 };
  const flat = view2D({ ...common, x: 0, y: 0, zoom: 1, rotation: 0 });
  const space = view3D({
    ...common,
    pose: affine3D.identity(),
    projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
  });
  const a: TargetView = { texture: 7, view: flat, clearAlpha: 0, everyFrames: 4 };
  const b: TargetView = { ...a, texture: 8, view: space };
  const reads = (view: TargetView["view"]) => (view.kind === "3d" ? [7, 8, 99] : [7]);
  checkTargetOrder([a, b], reads);
  const material = (view: TargetView["view"]) =>
    view.kind === "3d" ? "lens.shader.wgsl (transparent -> opaque, map)" : undefined;
  expect(() => checkTargetOrder([b], reads, material)).toThrow(
    /cycle.*target 8.*lens.shader.wgsl.*opaque.*itself/,
  );
  expect(() => checkTargetOrder([b, a], () => [7], material)).toThrow(
    /target 8.*lens.shader.wgsl.*later.*target 7/,
  );
  expect(() =>
    checkTargetOrder([a, b], (view) => (view.kind === "3d" ? [7] : [8]), material),
  ).toThrow(/cycle.*target 7.*target 8.*lens.shader.wgsl.*target 7/);
  expect(() => checkTargetOrder([b, a], reads)).toThrow(/3d camera.*target 8.*later.*target 7/);
  expect(() => checkTargetOrder([a, { ...b, texture: 7 }], reads)).toThrow(
    /duplicate.*2d camera.*3d camera/,
  );
  expect(() => checkTargetOrder([a, b], () => [7, 8])).toThrow(
    /cycle.*target 7.*target 8.*target 7/,
  );
});
