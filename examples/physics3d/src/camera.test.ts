import { expect, spyOn, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Camera3D, CameraRig3D, cameraShot3D, LocalCamera, renderedView } from "@takten/camera";
import { Collider3D, RigidBody3D, Physics3D } from "@takten/physics3d";
import { Render, project3D } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { crossing, loading, play } from "../scripts/route";
import { Delivery } from "./harbor";
import { part } from "./rules";

for (const projection of ["perspective", "orthographic"] as const) {
  test(`${projection} guards the near corners of the blended view against committed solids`, async () => {
    const game = await createTestGame(import.meta.dir, { seed: 42 });
    try {
      const { app } = game;
      const { world, presentation } = app;
      const local = app.get(LocalCamera).presentation;
      const render = app.get(Render);
      const physics = app.get(Physics3D);
      const solid = (x: number, z: number, sensor = false) => {
        const e = world.spawn();
        addTransform3D(world, e, { x, y: 100, z });
        world.add(e, RigidBody3D, { type: "fixed" });
        world.add(e, Collider3D, { hx: 0.05, hy: 0.1, hz: 0.1, sensor });
        return e;
      };
      const player = solid(0, 0);
      solid(0, 1, true);
      const excluded = solid(0, 2);
      const door = solid(1.7, 3);
      function make() {
        const e = presentation.spawn();
        addTransform3D(presentation, e);
        presentation.add(e, Camera3D, { projection, near: 1, height: 2, fovY: Math.PI / 2 });
        presentation.add(e, CameraRig3D, {
          protect: true,
          margin: 0.05,
          offsetZ: 6,
          recovery: 0.5,
          clock: "real",
        });
        local.bind3D(e, { world, entity: player, exclude: [excluded] });
        return e;
      }
      const camera = make(),
        other = make();
      local.show(camera);
      const shot = () => {
        const view = renderedView(app, { world: presentation, camera: local.camera! });
        if (view?.kind !== "3d") throw Error("expected a displayed camera");
        return cameraShot3D(view)!;
      };
      render.resize(800, 400, 1);
      app.frame(0);
      expect(shot().status).toBe("uncommitted");
      game.step();
      const sweep = spyOn(physics, "sweepFirst");
      const overlap = spyOn(physics, "overlapInto");
      try {
        app.frame(0);
        expect(sweep).toHaveBeenCalledTimes(1);
        expect(overlap).toHaveBeenCalledTimes(0);
      } finally {
        sweep.mockRestore();
        overlap.mockRestore();
      }
      expect(shot()).toMatchObject({ status: "constrained", collider: door, step: 1 });
      expect(shot().distance).toBeCloseTo(2.85, 3);
      expect(
        physics.ray({ x: 0, y: 100, z: 0 }, { x: 0, y: 0, z: 1 }, 6, {
          exclude: [player, excluded],
        }),
      ).toHaveLength(0);
      const hold = app.time.hold(0);
      render.resize(400, 800, 1);
      app.frame(0.1);
      expect(shot().distance).toBeGreaterThan(2.85);
      expect(shot().distance).toBeLessThan(6);
      local.show(other, { seconds: 1 });
      app.frame(0);
      render.resize(800, 400, 1);
      app.frame(0.1);
      expect(shot().distance).toBeCloseTo(2.85, 3);
      world.set(door, Transform3D, { x: 10 });
      game.step();
      app.frame(0.1);
      expect(shot().distance).toBeGreaterThan(2.85);
      world.set(door, Transform3D, { x: 1.7 });
      game.step();
      app.frame(0);
      expect(shot().distance).toBeCloseTo(2.85, 3);
      const start = presentation.spawn();
      addTransform3D(presentation, start, { y: 100 });
      presentation.add(start, Camera3D, { projection });
      local.show(start);
      app.frame(0);
      local.show(camera, { seconds: 1 });
      const overlapOnly = spyOn(physics, "overlapInto");
      try {
        app.frame(0);
        expect(shot()).toMatchObject({ status: "clear", distance: 0 });
        expect(overlapOnly).toHaveBeenCalledTimes(1);
      } finally {
        overlapOnly.mockRestore();
      }
      const obstacle = solid(0, 0);
      game.step();
      app.frame(0);
      expect(shot()).toMatchObject({ status: "blocked-origin", collider: obstacle, distance: 0 });
      expect(shot().eye).toEqual({ x: 0, y: 100, z: 0 });
      hold.release();
    } finally {
      await game.close();
    }
  });
}

for (const viewport of [
  { width: 1280, height: 720 },
  { width: 390, height: 844 },
]) {
  test(`at ${viewport.width} px the courier reaches the gate, orbits and completes delivery`, async () => {
    const game = await createTestGame(import.meta.dir, { seed: 42, viewport });
    try {
      const { app, platform } = game;
      app.get(Render).resize(viewport.width, viewport.height, 1);
      const view = () => {
        const result = renderedView(app);
        if (result?.kind !== "3d") throw Error("expected harbor view");
        return result;
      };
      const toggle = () => {
        platform.input.emit({ type: "keydown", code: "KeyC" });
        platform.input.emit({ type: "keyup", code: "KeyC" });
        app.frame(0);
      };
      play(game, () => game.frame(), loading);
      const wide = view();
      expect(wide.projection).toMatchObject({
        kind: "orthographic",
        height: Math.max(9.65, (9.5 * viewport.height) / viewport.width),
      });
      expect(project3D(wide, cameraShot3D(wide)!.pivot).kind).toBe("visible");
      const hash = game.stateHash;
      toggle();
      const close = view();
      expect(close.projection.kind).toBe("perspective");
      expect(cameraShot3D(close)?.step).toBe(125);
      platform.input.emit({
        type: "pointermove",
        id: 1,
        pointerType: "mouse",
        x: viewport.width / 2,
        y: viewport.height / 2,
        dx: 80,
        dy: 10,
        buttons: 1,
      });
      app.frame(0);
      expect(view().pose.m02).not.toBeCloseTo(close.pose.m02);
      toggle();
      expect(view().pose).toEqual(wide.pose);
      expect(game.stateHash).toBe(hash);
      play(game, () => game.frame(), crossing);
      expect(app.world.getField(part(app.world, "courier"), Delivery, "phase")).toBe("lit");
    } finally {
      await game.close();
    }
  });
}
