import { symlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";
import { perceptionStats3D, Senses3D } from "@takten/ai/spatial";
import { createTestGame } from "@takten/build/testing";
import { NULL_ENTITY } from "@takten/ecs";
import { NavAgent3D, Navigation3D } from "@takten/navigation/spatial";
import { Collider3D, RigidBody3D } from "@takten/physics3d";
import type { PixiRender } from "@takten/render-pixi";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Color, LineSegments, Object3D, PerspectiveCamera, Scene } from "three";
import { writeHarborFixture } from "../../../../cli/tests/fixtures/harbor/writeHarborFixture";
import { ink } from "./physicsShapes";
import { inspectAgent, navigationMap, showNavigation } from "./navigationOverlay";

const repoNodeModules = resolve(import.meta.dir, "../../../node_modules");

async function createHarborFixture(): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), "takten-nav-overlay-"));
  symlinkSync(repoNodeModules, join(project, "node_modules"));
  await writeHarborFixture(project, "harbor-overlay");
  return project;
}

test("inspecting the paused harbor patrol follows rewind without changing the route or perception queues", async () => {
  const fixtureDir = await createHarborFixture();
  const game = await createTestGame(fixtureDir, { seed: 42, record: false });
  try {
    const { app } = game;
    const { world } = app;
    const nav = app.get(Navigation3D);
    const map = navigationMap(nav.asset);
    const beforeSpawn = world.snapshot();
    game.platform.input.emit({ type: "keydown", code: "KeyP" });
    game.step();
    game.platform.input.emit({ type: "keyup", code: "KeyP" });
    game.step();
    const agents = world.query(NavAgent3D);
    expect(agents.count()).toBe(32);
    const id = agents.seek(0);
    const state = () => ({
      hash: world.stateHash(),
      routes: nav.stats,
      senses: perceptionStats3D(world),
    });
    const pending = state();
    expect(pending.routes.waiting).toBeGreaterThan(0);
    const checkpoint = world.snapshot();
    const scene = new Scene();
    const other = new Object3D();
    scene.add(other);
    const camera = new PerspectiveCamera();
    const overlays = new Set<Parameters<PixiRender["addSpatialOverlay"]>[0]>();
    const render = {
      addSpatialOverlay(draw: Parameters<PixiRender["addSpatialOverlay"]>[0]) {
        overlays.add(draw);
        return () => overlays.delete(draw);
      },
    };
    const draw = () => {
      const before = state();
      const colors = new Set<number>();
      for (const overlay of overlays) {
        const remove = overlay(scene, camera);
        scene.traverse((object) => {
          if (!(object instanceof LineSegments)) return;
          const color = object.geometry.getAttribute("color");
          for (let i = 0; i < object.geometry.drawRange.count; i++)
            colors.add(new Color().fromBufferAttribute(color, i).getHex());
        });
        remove?.();
      }
      expect(scene.children).toEqual([other]);
      expect(state()).toEqual(before);
      return colors;
    };
    for (let i = 0; i < 12; i++) game.step();
    const uninterrupted = state();
    world.restore(checkpoint);
    const close = showNavigation(render, map, undefined, { kind: "play", app, nav, id });
    expect(inspectAgent(app, nav, id)?.senses).toMatchObject({ evidence: "noise", visible: false });
    expect(draw().has(ink.contact)).toBe(true);
    nav.setLink("lift", true);
    expect(draw().has(ink.contact)).toBe(false);
    world.restore(checkpoint);
    expect(draw().has(ink.contact)).toBe(true);
    expect(state()).toEqual(pending);
    for (let i = 0; i < 12; i++) {
      game.step();
      draw();
    }
    expect(state()).toEqual(uninterrupted);
    expect(inspectAgent(app, nav, id)?.agent.status).toBe("walking");
    expect(draw().has(ink.selected)).toBe(true);
    // Put a physical partition between the first two workers, then rewind past its creation.
    const { x, y, z } = world.get(id, Transform3D);
    const neighbor = world.get(agents.seek(1), Transform3D);
    const wall = world.spawn();
    addTransform3D(world, wall, { x: (x + neighbor.x) / 2, y, z });
    world.add(wall, RigidBody3D, { type: "fixed" });
    world.add(wall, Collider3D, { hx: 0.02, hy: 0.19, hz: 0.15, membership: 1 });
    world.set(id, Senses3D, { every: 1, lookX: neighbor.x - x, sightAngle: 0.2, sightRange: 0.65 });
    game.step();
    game.step();
    expect(inspectAgent(app, nav, id)?.senses).toMatchObject({ visible: false, blocker: wall });
    draw();
    world.restore(checkpoint);
    expect(inspectAgent(app, nav, id)?.senses?.blocker).toBe(NULL_ENTITY);
    expect(state()).toEqual(pending);
    world.restore(beforeSpawn);
    expect(inspectAgent(app, nav, id)).toBeUndefined();
    expect(draw().has(ink.selected)).toBe(false);
    close();
    expect(overlays.size).toBe(0);
  } finally {
    await game.close();
    await rm(fixtureDir, { recursive: true, force: true });
  }
}, 30000);
