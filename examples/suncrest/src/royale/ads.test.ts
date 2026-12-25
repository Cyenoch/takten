import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { createWorld } from "@takten/ecs";
import {
  defineActions,
  inputPlugin,
  playerInput,
  readInput,
  readInputBlock,
  virtualButton,
} from "@takten/input";
import { affine3D } from "@takten/math";
import { Collider3D, Physics3D, RigidBody3D, physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render, view3D } from "@takten/render";
import { Tables } from "@takten/tables";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect, Layer } from "effect";
import { Action, Aim, Motion, OperatorView, bindings, buttons } from "./control";
import { Life, Member } from "./match";
import { Hitboxes, bindHitboxes } from "./hitboxes";
import { recordedAim, resolveAim, reticles } from "./aim";
import { adsFovFromSight, stepRecoilView } from "./ads";

test("RMB, trigger and touch levels share one ADS transition and release guard", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { stepAds, sightBindings } = await import("./ads");
    const touch = virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -60, y: -60 } });
    const actions = defineActions(sightBindings(touch), { worldPointer3D: true });
    const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
    const app = buildTestApp(createApp().use(inputPlugin(actions, platform.input)));
    const input = readInput(app, actions);
    for (const pointerType of ["mouse", "touch"] as const) {
      const event = { id: 1, x: 740, y: 540, pointerType };
      platform.input.emit({
        ...event,
        type: "pointerdown",
        buttons: pointerType === "mouse" ? 2 : 1,
      });
      app.step();
      expect(input.pressed("ads")).toBe(true);
      expect(input.pressed("fire")).toBe(false);
      platform.input.emit({ ...event, type: "pointerup", buttons: 0 });
      app.step();
      expect(input.pressed("ads")).toBe(false);
    }
    platform.input.setGamepads([
      {
        index: 0,
        axes: [],
        buttons: Array.from({ length: 8 }, (_, i) => ({
          pressed: i === 6,
          value: i === 6 ? 1 : 0,
        })),
      },
    ]);
    app.step();
    expect(input.pressed("ads")).toBe(true);
    expect(input.pressed("fire")).toBe(false);
    const { attachments, weapons } = await import("@project/tables");
    const tables = game.app.get(Tables);
    const gun = tables.get(weapons, "kite");
    const optic = tables.get(attachments, "optic-4x-8x");
    const barrel = tables.get(attachments, "stabilizer-3");
    const world = createWorld({ components: [Action, Aim] });
    const scoped = world.spawn();
    world.add(scoped, Aim);
    world.add(scoped, Action);
    const rifle = tables.get(weapons, "summit-bolt");
    const focus = (zoom: number, ownership: "play" | "captured" | "closing" = "play") =>
      world.mutate(scoped, Action, (action) =>
        world.mutate(scoped, Aim, (aim) =>
          stepAds(
            tables,
            aim,
            action,
            { gun: rifle, optic: zoom === 1 ? undefined : optic },
            { levels: buttons.ads, mode: "hold", ownership, allowed: true, zoom },
          ),
        ),
      );
    for (let i = 0; i < 11; i++) focus(1);
    expect(focus(1)).toMatchObject({ height: 20, cone: 90, reach: 32, fov: 48 });
    expect(focus(4)).toMatchObject({ height: 9, cone: 44, reach: 90, fov: 19 });
    expect(focus(8)).toMatchObject({ height: 5, cone: 22, reach: 135, fov: 11 });
    expect(adsFovFromSight(24)).toBeCloseTo(60, 5);
    expect(adsFovFromSight(18)).toBeCloseTo(44, 5);
    expect(adsFovFromSight(14)).toBeCloseTo(34, 5);
    expect(adsFovFromSight(11)).toBeCloseTo(24, 5);
    for (const owner of ["captured", "closing"] as const) {
      focus(4, owner);
      expect(world.getField(scoped, Aim, "zoom")).toBe(8);
    }
    focus(1, "captured");
    expect(world.getField(scoped, Aim, "zoom")).toBe(1);
    for (const [tier, duration] of [12, 11, 10, 9].entries()) {
      const actor = world.spawn();
      world.add(actor, Aim);
      world.add(actor, Action);
      const stock = tables
        .all(attachments)
        .find((part) => part.socket === "stock" && part.level === tier);
      const tick = (
        levels: number,
        ownership: "play" | "captured" | "closing" = "play",
        mode: "hold" | "toggle" = "hold",
        zoom = 4,
      ) =>
        world.mutate(actor, Action, (action) =>
          world.mutate(actor, Aim, (aim) =>
            stepAds(
              tables,
              aim,
              action,
              { gun, optic, stock, barrel },
              { levels, ownership, mode, zoom, allowed: true },
            ),
          ),
        );
      expect(tick(0)).toMatchObject({ height: 24, cone: 120, reach: 24, spread: 2, strafe: 1 });
      for (let i = 1; i < duration; i++) {
        const transition = tick(buttons.ads);
        expect(transition.blend).toBeCloseTo(i / duration, 5);
        if (i * 2 === duration) expect(transition.reach).toBeCloseTo(51);
      }
      const aimed = tick(buttons.ads);
      expect(aimed).toMatchObject({ blend: 1, height: 9, cone: 44, reach: 78 });
      expect(aimed.spread).toBeCloseTo(0.9);
      expect(aimed.strafe).toBeCloseTo([0.55, 0.5775, 0.605, 0.6325][tier]!);
      expect(aimed.verticalKick).toBeCloseTo(1.2 * 0.7 * 0.7);
      expect(tick(buttons.ads, "play", "hold", 8)).toMatchObject({
        height: 5,
        cone: 22,
        reach: 78,
      });
      tick(0);
      expect(world.getField(actor, Aim, "ads")).toBe(false);
      tick(buttons.ads, "play", "toggle");
      tick(0, "play", "toggle");
      expect(world.getField(actor, Aim, "ads")).toBe(true);
      tick(buttons.ads, "play", "toggle");
      expect(world.getField(actor, Aim, "ads")).toBe(false);
      const both = buttons.ads | buttons.fire;
      for (const owner of ["captured", "closing", "play"] as const) {
        expect(tick(both, owner)).toMatchObject({ fire: false, blend: 0 });
      }
      expect(tick(0)).toMatchObject({ fire: false, blend: 0 });
      expect(tick(both).fire).toBe(true);
      expect(world.getField(actor, Aim, "ads")).toBe(true);
      expect(tick(0, "closing")).toMatchObject({ fire: false, firePressed: false, blend: 0 });
      expect(tick(both).firePressed).toBe(true);
      // RMB ADS overrides held sprint cleanly rather than silently refusing to ADS.
      expect(tick(buttons.ads | buttons.sprint).blend).toBeGreaterThan(0);
      expect(world.getField(actor, Aim, "ads")).toBe(true);
      tick(0);
      expect(world.getField(actor, Aim, "ads")).toBe(false);
      expect(tick(buttons.ads | buttons.sprint).blend).toBeGreaterThan(0);
    }

    // Recoil kick and smooth deterministic recovery on OperatorView
    const recoilView = { recoilPitch: 0, recoilYaw: 0 };
    stepRecoilView(recoilView, 6, 1.5, 0.8, true, 1);
    expect(recoilView.recoilPitch).toBeCloseTo(0.021, 5);
    expect(recoilView.recoilYaw).toBeCloseTo(0.0072, 5);
    stepRecoilView(recoilView, 6, 1.5, 0.8, false, 2);
    expect(recoilView.recoilPitch).toBeCloseTo(0.021 * (5 / 6), 5);
    expect(recoilView.recoilYaw).toBeCloseTo(0.0072 * (5 / 6), 5);
  } finally {
    await game.close();
  }
}, 30000);

test("dual-reticle 3D aim has zero target-loss sticky snap and converges accurately above horizon", () =>
  runTest(
    Effect.gen(function* () {
      const platform = yield* Headless;
      const actions = defineActions(bindings, { worldPointer3D: true });
      const app = yield* buildApp(
        createApp({ rollback: true, deterministic: true, maxEntities: 64 })
          .component(Member, Life, Motion, Aim, OperatorView)
          .resource(Hitboxes)
          .use(transformPlugin)
          .use(
            physics3dPlugin({
              motors: true,
              backend: rapierPhysics3d(),
              settings: { gravityY: 0 },
            }),
          )
          .use(headlessRender({ platform }))
          .use(inputPlugin(actions, platform.input)),
      );
      const { world } = app;
      const spawnOp = (actor: number, x: number, y: number, z: number) => {
        const id = world.spawn();
        world.add(id, Member, { actor, squad: id });
        world.add(id, Life);
        world.add(id, Motion, { phase: "walking" });
        world.add(id, Aim);
        world.add(id, OperatorView);
        addTransform3D(world, id, { x, y, z });
        world.add(id, RigidBody3D, { type: "kinematic" });
        world.add(id, Collider3D, {
          shape: "capsule",
          radius: 0.44,
          halfHeight: 0.38,
          membership: 2,
        });
        return id;
      };
      const shooter = spawnOp(1, 0, 0.82, 0);
      const target = spawnOp(2, 0, 3.82, -10);
      const cover = world.spawn();
      addTransform3D(world, cover, { x: 20, y: 1.0, z: -4 });
      world.add(cover, RigidBody3D, { type: "fixed" });
      world.add(cover, Collider3D, { hx: 2, hy: 1.0, hz: 0.25 });

      const otsPose = affine3D.identity();
      otsPose.m03 = 0.62;
      otsPose.m13 = 1.55;
      otsPose.m23 = 3.8;
      const view = view3D({
        pose: otsPose,
        projection: { kind: "perspective", fovY: Math.PI / 3, near: 0.1, far: 300 },
        viewport: { x: 0, y: 0, width: 800, height: 600 },
        clearColor: 0,
      });
      app.get(Render).setViews([view]);
      app.frame(0);

      // 1. Above-horizon aim ray (no ground behind target!) acquires elevated target cleanly
      app.step();
      const physics = app.get(Physics3D);
      const targets = bindHitboxes(app);
      platform.input.emit({
        type: "pointermove",
        id: 1,
        pointerType: "mouse",
        x: 400,
        y: 300,
        buttons: 0,
      });
      app.step();
      const skyPointer = readInputBlock(actions, playerInput(app, actions, 0).slice()).pointer;
      const skySample = recordedAim(skyPointer, view.viewport);
      expect(skySample).toBeDefined();
      const skyAim = resolveAim(
        targets,
        shooter,
        { cone: 120, reach: 60, range: 80, spread: 0, recoilX: 0, recoilY: 0, visible: () => true },
        skySample,
        { kind: "server" },
      )!;
      expect(skyAim).toBeDefined();
      expect(skyAim.end.z).toBeLessThan(-70);

      // 2. Direct target hit -> moving target out of reticle drops Aim.target immediately on step 0!
      const dx = -0.62;
      const dy = 4.49 - 1.55;
      const dz = -13.8;
      const len = Math.hypot(dx, dy, dz);
      const rayToTarget = {
        origin: { x: 0.62, y: 1.55, z: 3.8 },
        direction: { x: dx / len, y: dy / len, z: dz / len },
        metres: 120,
        x: 400,
        y: 220,
        edge: 600,
      };
      const hitSolution = resolveAim(
        targets,
        shooter,
        { cone: 120, reach: 60, range: 80, spread: 0, recoilX: 0, recoilY: 0, visible: () => true },
        rayToTarget,
        { kind: "server" },
      )!;
      expect(world.getField(shooter, Aim, "target")).toBe(2);
      expect(hitSolution.end.z).toBeCloseTo(-9.85, 1);

      // Move target laterally 0.9 m out of the reticle -> step 0 MUST drop lock immediately (zero sticky pull!)
      physics.teleport(target, { x: -0.95, y: 3.82, z: -10 }, "clear");
      app.step();
      const missSolution = resolveAim(
        targets,
        shooter,
        { cone: 120, reach: 60, range: 80, spread: 0, recoilX: 0, recoilY: 0, visible: () => true },
        rayToTarget,
        { kind: "server" },
      )!;
      expect(world.getField(shooter, Aim, "target")).toBe(0);
      expect(world.getField(shooter, Aim, "contactStep")).toBe(0);
      // Actual muzzle endpoint continues past z = -10 toward range limit instead of snapping back to lost target
      expect(missSolution.end.z).toBeLessThan(-30);
      expect(reticles(view, missSolution).raw).toEqual({ x: 400, y: 220 });
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  ));

test("focal-length ADS sensitivity scales inversely with optic zoom and Shift toggles 4x <-> 8x while ADSing", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { adsMouseSensitivityScale, playerInput } = await import("./player");
    const { Inventory, Weapon } = await import("./items");
    const { stepAds } = await import("./ads");
    const { controls } = await import("../input");
    const { orderLayout } = await import("./orders");
    const { attachments, weapons } = await import("@project/tables");

    // 1. Focal-length sensitivity ratio tan(adsFov/2) / tan(60/2) decreases strictly across 1x -> 2x -> 3x -> 4x -> 8x
    const scales = [24, 18, 14, 11, 9, 5].map((h) => adsMouseSensitivityScale(h));
    expect(scales[0]).toBeCloseTo(1.0, 4);
    for (let i = 1; i < scales.length; i++) {
      expect(scales[i]!).toBeLessThan(scales[i - 1]!);
    }

    // 2. Shift (sprint) edge toggles 4x <-> 8x zoom while ADSing with a variable optic
    const tables = game.app.get(Tables);
    const platform = headlessForTests({ viewport: { width: 1280, height: 720 } });
    const app = buildTestApp(
      createApp({ maxEntities: 16 })
        .component(OperatorView, Aim, Action, Inventory, Weapon)
        .use({
          name: "tables",
          build(b) {
            b.provide(Tables, {
              backend: "test",
              capabilities: { deterministic: true, rollback: true },
              layer: Layer.succeed(Tables, tables),
            });
          },
        })
        .use(inputPlugin(controls, platform.input)),
    );
    const { world } = app;
    const gun = world.spawn();
    world.add(gun, Weapon, { gun: "summit-bolt", optic: "optic-4x-8x", loaded: 4 });
    const actor = world.spawn();
    world.add(actor, OperatorView);
    world.add(actor, Aim);
    world.add(actor, Action);
    world.add(actor, Inventory, { active: "primary", guns: [gun] });

    const read = playerInput(app);
    const baseOrder = orderLayout.substitute();
    const rifle = tables.get(weapons, "summit-bolt");
    const optic = tables.get(attachments, "optic-4x-8x");
    const advance = () => {
      app.step();
      const intent = read(actor, baseOrder);
      world.mutate(actor, Action, (action) =>
        world.mutate(actor, Aim, (aim) =>
          stepAds(
            tables,
            aim,
            action,
            { gun: rifle, optic },
            {
              levels: intent.levels,
              mode: "hold",
              ownership: "play",
              allowed: true,
              zoom: intent.zoom,
            },
          ),
        ),
      );
      return intent;
    };

    // Hold RMB ADS -> starts at 4x
    platform.input.emit({
      type: "pointerdown",
      id: 1,
      pointerType: "mouse",
      x: 640,
      y: 360,
      buttons: 2,
    });
    advance();
    expect(world.getField(actor, Aim, "ads")).toBe(true);
    expect(world.getField(actor, Aim, "zoom")).toBe(4);

    // Tap Shift while holding RMB -> switches to 8x and keeps ADS active
    platform.input.emit({ type: "keydown", code: "ShiftLeft" });
    const zoomIn = advance();
    expect(zoomIn.zoom).toBe(8);
    expect(world.getField(actor, Aim, "ads")).toBe(true);
    expect(world.getField(actor, Aim, "zoom")).toBe(8);
    platform.input.emit({ type: "keyup", code: "ShiftLeft" });
    advance();

    // Tap Shift again -> toggles back to 4x
    platform.input.emit({ type: "keydown", code: "ShiftLeft" });
    const zoomOut = advance();
    expect(zoomOut.zoom).toBe(4);
    expect(world.getField(actor, Aim, "ads")).toBe(true);
    expect(world.getField(actor, Aim, "zoom")).toBe(4);
  } finally {
    await game.close();
  }
}, 30000);
