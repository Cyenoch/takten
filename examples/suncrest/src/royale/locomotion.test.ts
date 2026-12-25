import { beforeAll, expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest, buildTestApp } from "@takten/core/testing";
import { NULL_ENTITY, type ComponentInit, type EntityId } from "@takten/ecs";
import { inputPlugin, readInput } from "@takten/input";
import { detCos, detSin, detHypot } from "@takten/math";
import {
  CharacterController3D,
  CharacterMotor3D,
  claimMotor3D,
  Collider3D,
  Physics3D,
  RigidBody3D,
  physics3dPlugin,
  type QueryPose3D,
} from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { headlessForTests } from "@takten/platform/testing";
import { Tables } from "@takten/tables";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { Action, Aim, Intent, Motion, OperatorView, buttons } from "./control";
import { coverPose, type VaultLink } from "./vault";
import { Life, Member } from "./match";
import { onTouchdown } from "./contact";
import { flightCourse, type FlightProfile } from "./skydive";
import {
  driveOperator,
  groundStep,
  operatorMotor,
  movementActions,
  movementInput,
  type MotionProfile,
} from "./locomotion";

let Weapon: typeof import("./items").Weapon;
let earth: import("@project/tables").SurfacesRow;
let water: typeof earth;
let hard: typeof earth;
let profile: MotionProfile;
let flight: FlightProfile;
beforeAll(async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const tables = game.app.get(Tables);
    const refs = await import("@project/tables");
    Weapon = (await import("./items")).Weapon;
    earth = tables.get(refs.surfaces, "earth");
    water = tables.get(refs.surfaces, "water");
    hard = tables.get(refs.surfaces, "hard");
    profile = tables.get(refs.motion, "operator");
    flight = tables.get(refs.flight, "skydive");
  } finally {
    await game.close();
  }
}, 30000);

function solid({ world }: App, pose: QueryPose3D, shape: ComponentInit<typeof Collider3D.schema>) {
  const id = world.spawn();
  addTransform3D(world, id, pose);
  world.add(id, RigidBody3D, { type: "fixed" });
  world.add(id, Collider3D, shape);
  return id;
}

const origin = { x: 0, y: 0.836, z: 0 };
function course(run: (app: App, id: EntityId) => void, pose: QueryPose3D = origin) {
  return runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ maxEntities: 64, rollback: true, deterministic: true })
          .use(transformPlugin)
          .use(
            physics3dPlugin({
              backend: rapierPhysics3d(),
              motors: true,
              settings: { gravityY: profile.gravity },
            }),
          )
          .use({
            name: "operators",
            build(b) {
              b.component(Member, Motion, Action, Intent, Aim, Life, Weapon);
            },
          }),
      );
      const { world } = app;
      solid(app, { x: 0, y: -0.5, z: 0 }, { hx: pose.y > 100 ? 256 : 32, hz: 16 });
      const id = solid(app, pose, {
        shape: "capsule",
        radius: profile.radius,
        halfHeight: profile.standingHalfHeight,
        membership: 2,
        filter: 1,
      });
      world.setField(id, RigidBody3D, "type", "kinematic");
      world.add(id, CharacterController3D, { skin: 0.016, snap: 0.12 });
      world.add(id, CharacterMotor3D, operatorMotor(profile));
      world.add(id, Motion, { phase: pose.y > 1 ? "descending" : "walking", yaw: -Math.PI / 2 });
      world.add(id, Intent, { moveX: 32767 });
      world.add(id, Action);
      world.add(id, Aim);
      world.add(id, Life);
      world.add(id, Member, { actor: 1 });
      world.add(id, Weapon, { loaded: 30 });
      run(app, id);
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
}

function runner(app: App, id: EntityId) {
  const { world } = app;
  const physics = app.get(Physics3D);
  const motor = physics.staticMotor(id);
  const generation = world.getField(id, CharacterMotor3D, "generation");
  function commit(control: Parameters<typeof driveOperator>[6]) {
    const result = driveOperator(world, id, generation, physics, motor, profile, control);
    if (!result) throw new Error("Operator lost its motor claim");
    return result;
  }
  function fly(pitch: number) {
    world.setField(id, Intent, "pitch", pitch);
    const result = commit({ course: flightCourse(world, id), flight });
    app.step();
    expect(motor.checkpoint()).toEqual(result.next);
    return result.next;
  }
  return { fly, commit, physics, motor };
}

test("a dive builds speed, leveling extends glide, and a restored flare lands once", () =>
  course(
    (app, id) => {
      const { world } = app;
      app.step();
      const saved = world.snapshot();
      function descend(level: boolean) {
        const { fly } = runner(app, id);
        let state = fly(32767);
        for (let i = 1; i < 60; i++) state = fly(32767);
        expect(state.velocity.x).toBeCloseTo(32);
        expect(state.velocity.y).toBeCloseTo(-38);
        const pitch = level ? 0 : 32767;
        for (let i = 0; i < 900 && world.getField(id, Motion, "phase") === "descending"; i++)
          state = fly(pitch);
        expect(world.get(id, Motion)).toMatchObject({ phase: "braking", follow: NULL_ENTITY });
        const height = world.getField(id, Motion, "flareY") - 0.82;
        expect(height).toBeGreaterThanOrEqual(23.99);
        expect(height).toBeLessThan(24.65);
        const checkpoint = world.snapshot();
        const landings: number[] = [];
        const detach = onTouchdown(app, (e) => landings.push(e.y));
        function land() {
          const replay = runner(app, id);
          let current = replay.fly(pitch);
          for (let i = 0; i < 500 && !current.grounded; i++) current = replay.fly(pitch);
          expect(current.grounded).toBe(true);
          expect(current.source).toBe("velocity");
          expect(Math.abs(current.achievedVelocity.y)).toBeLessThanOrEqual(4);
          expect(world.get(id, Motion)).toMatchObject({ phase: "touchdown", landedAt: world.tick });
          return { current, hash: world.stateHash(), tick: world.tick };
        }
        const landing = land();
        app.frame(0);
        expect(landings).toHaveLength(1);
        expect(landings[0]).toBeCloseTo(0.016, 2);
        world.restore(checkpoint);
        expect(land()).toEqual(landing);
        app.frame(0);
        expect(landings).toHaveLength(1);
        detach();
        return landing.current.center.x;
      }
      const dive = descend(false);
      world.restore(saved);
      expect(descend(true)).toBeGreaterThan(dive + 50);
    },
    { x: -200, y: 200, z: 0 },
  ));

function walk(app: App, id: EntityId, armed = true) {
  const { world } = app;
  const { motor, commit, physics } = runner(app, id);
  const gun = {
    id,
    weapon: world.get(id, Weapon),
    stats: { interval: 5, automatic: false, strafe: 0.55 },
  };
  const operator = {
    motion: world.get(id, Motion),
    life: world.get(id, Life),
    aim: world.get(id, Aim),
    action: world.get(id, Action),
  };
  const input = world.get(id, Intent);
  const frame = {
    input,
    step: 0,
    sequence: 0,
    generation: 1,
    view: { tick: 0, fraction: 0 },
    controlled: true,
    canFire: true,
    gun: armed ? gun : undefined,
    surface: earth,
  };
  function advance(levels: number, link?: VaultLink) {
    input.levels = levels;
    frame.step = world.tick + 1;
    frame.sequence = frame.step + 100;
    frame.view = { tick: frame.step - 1, fraction: frame.step % 256 };
    world.set(id, Action, operator.action);
    world.set(id, Life, operator.life);
    world.set(id, Weapon, gun.weapon);
    const predictedOperator = structuredClone(operator);
    const predictedFrame = structuredClone(frame);
    const predicted = groundStep(
      predictedOperator,
      predictedFrame,
      motor,
      motor.checkpoint(),
      profile,
      physics,
      link,
    );
    const result = world.mutate(id, Weapon, (weapon) => {
      const equipped = frame.gun ? { ...frame.gun, weapon } : undefined;
      return commit({ frame: { ...frame, gun: equipped }, link });
    });
    app.step();
    expect(motor.checkpoint()).toEqual(result.next);
    expect(result).toEqual(predicted);
    operator.motion = world.get(id, Motion);
    operator.action = world.get(id, Action);
    operator.aim = world.get(id, Aim);
    operator.life = world.get(id, Life);
    gun.weapon = world.get(id, Weapon);
    expect(operator).toEqual(predictedOperator);
    if (predictedFrame.gun) expect(gun.weapon).toEqual(predictedFrame.gun.weapon);
    return result;
  }
  return { operator, frame, gun, input, advance, motor, physics };
}

const { sprint, jump, crouch, fire, ads } = buttons;
test("full input reaches both sprint caps from rest and crouch, preserving analog pace", () =>
  course((app, id) => {
    app.step();
    const saved = app.world.snapshot();
    for (const armed of [true, false]) {
      for (const low of [true, false]) {
        app.world.restore(saved);
        const { advance, input } = walk(app, id, armed);
        if (low) {
          input.moveX = 0;
          expect(advance(crouch).next.halfHeight).toBeCloseTo(0.1);
          input.moveX = 32767;
        }
        const steps = armed ? 6 : 4;
        for (let i = 1; i <= steps; i++) {
          expect(advance(sprint).next.achievedVelocity.x).toBeCloseTo(i * (armed ? 1.25 : 2.25), 3);
        }
        expect(advance(0).next.achievedVelocity.x).toBeCloseTo(6.4, 3);
        input.moveX = 16384;
        for (let i = 0; i < 4; i++) advance(0);
        expect(advance(0).next.achievedVelocity.x).toBeCloseTo(3.2, 3);
      }
    }
  }));

test("a holstered fire press leaves sprint at full speed", () =>
  course((app, id) => {
    app.step();
    const { advance, operator } = walk(app, id, false);
    for (let i = 0; i < 4; i++) advance(sprint);
    const result = advance(sprint | fire);
    expect(result.shot).toBeUndefined();
    expect(operator.motion.phase).toBe("sprinting");
    expect(result.next.achievedVelocity.x).toBeCloseTo(9, 3);
  }));

test("simultaneous crouch and jump take off at running speed without spending the boost", () =>
  course((app, id) => {
    app.step();
    const { advance, operator } = walk(app, id);
    for (let i = 0; i < 6; i++) advance(sprint);
    const { next } = advance(sprint | crouch | jump);
    expect(next.takeoff).toBe(true);
    expect(next.achievedVelocity.x).toBeCloseTo(7.5, 3);
    expect(operator.motion.phase).toBe("jumping");
    expect(operator.motion.boostReadyAt).toBe(0);
  }));

for (const posture of ["standing", "crouching"]) {
  test("buffered " + posture + " takeoff carries slide speed without another burst", () =>
    course((app, id) => {
      app.step();
      const { advance, operator } = walk(app, id);
      for (let i = 0; i < 6; i++) advance(sprint);
      for (let i = 0; i < 12; i++) advance(sprint | crouch);
      const deadline = operator.motion.boostReadyAt;
      let state = advance(jump).next;
      expect(state.takeoff).toBe(true);
      for (let i = 0; i < 60 && !state.grounded; i++) {
        const nearFloor = state.velocity.y < 0 && state.center.y < 1.15;
        state = advance(nearFloor ? jump : 0).next;
      }
      expect(state.landed).toBe(true);
      expect(state.buffered).toBeGreaterThan(0);
      expect(app.world.tick + 1).toBeGreaterThanOrEqual(deadline);
      expect(state.achievedVelocity.x).toBeGreaterThan(9);
      const { next } = advance(posture === "standing" ? sprint : sprint | crouch);
      expect(next.takeoff).toBe(true);
      expect(next.achievedVelocity.x).toBeCloseTo(state.achievedVelocity.x, 2);
      expect(operator.motion.phase).toBe("jumping");
      expect(operator.motion.boostReadyAt).toBe(deadline);
    }),
  );
}

test("slide on step one, jump on seven and aim in flight travel farther than 120 sprint steps", () =>
  course((app, id) => {
    app.step();
    const start = walk(app, id);
    for (let i = 0; i < 6; i++) start.advance(sprint);
    const x = start.motor.checkpoint().center.x;
    const saved = app.world.snapshot();
    for (let i = 0; i < 120; i++) start.advance(sprint);
    const plain = start.motor.checkpoint().center.x - x;
    expect(plain).toBeCloseTo(15, 2);
    app.world.restore(saved);
    const { operator, advance, motor } = walk(app, id);
    let launches = 0;
    let landings = 0;
    for (let i = 1; i <= 120; i++) {
      const { next, shot } = advance(
        i < 7 ? sprint | crouch : i === 8 ? jump | ads : jump | sprint,
      );
      if (i === 1) {
        expect(next.halfHeight).toBeCloseTo(0.1);
        expect(next.achievedVelocity.x).toBeGreaterThan(10.8);
      }
      if (i === 7) {
        expect(next.takeoff).toBe(true);
        expect(operator.motion.phase).toBe("slide_jump");
      }
      if (i === 8) expect(operator.aim.ads).toBe(true);
      expect(shot).toBeUndefined();
      if (next.takeoff) launches++;
      if (next.landed) landings++;
    }
    expect([launches, landings]).toEqual([1, 1]);
    expect(motor.checkpoint().center.x - x).toBeGreaterThanOrEqual(plain * 1.1);
  }));

test("the shot preserves its press identity, spends one round at T+9 and samples that step's view", () =>
  course((app, id) => {
    app.step();
    const { world } = app;
    const player = walk(app, id);
    for (let i = 0; i < 6; i++) player.advance(sprint);
    const t = world.tick + 1;
    const first = player.advance(sprint | fire);
    expect(first.weaponPhase).toBe("raising");
    expect(first.shot).toBeUndefined();
    expect(first.next.achievedVelocity.x).toBeCloseTo(6.4);
    for (let i = 1; i <= 4; i++) expect(player.advance(i === 3 ? fire : 0).shot).toBeUndefined();
    expect(player.gun.weapon.loaded).toBe(30);
    const checkpoint = world.snapshot();
    function finish() {
      const restored = walk(app, id);
      for (let i = 5; i < 9; i++) expect(restored.advance(sprint).shot).toBeUndefined();
      const result = restored.advance(sprint);
      expect(result.shot).toEqual({
        step: t + 9,
        sequence: t + 100,
        gun: id,
        generation: 1,
        view: { tick: t + 8, fraction: t + 9 },
      });
      expect(restored.gun.weapon.loaded).toBe(29);
      expect(world.getField(id, Weapon, "loaded")).toBe(29);
      expect(restored.advance(0).shot).toBeUndefined();
      return world.stateHash();
    }
    const hash = finish();
    world.restore(checkpoint);
    expect(finish()).toBe(hash);
    for (const reason of [
      "control",
      "aim",
      "generation",
      "swap",
      "holster",
      "reload",
      "capture",
      "down",
      "empty",
      "cooldown",
    ]) {
      world.restore(checkpoint);
      const { advance, operator, frame, gun } = walk(app, id);
      if (reason === "control") frame.controlled = false;
      if (reason === "aim") frame.canFire = false;
      if (reason === "generation") frame.generation++;
      if (reason === "swap") gun.id = world.spawn();
      if (reason === "holster") frame.gun = undefined;
      if (reason === "reload") operator.action.kind = "reloading";
      if (reason === "capture") operator.action.suppressedLevels = fire;
      if (reason === "down") operator.life.phase = "downed";
      if (reason === "empty") gun.weapon.loaded = 0;
      if (reason === "cooldown") gun.weapon.nextShot = t + 12;
      const rounds = gun.weapon.loaded;
      for (let i = 5; i <= 15; i++) expect(advance(i === 5 ? fire : 0).shot).toBeUndefined();
      expect(gun.weapon.loaded).toBe(rounds);
    }
  }));

test("Shift release starts recovery once and automatic fire uses the ordinary interval", () =>
  course((app, id) => {
    app.step();
    const { advance, gun } = walk(app, id);
    gun.stats.automatic = true;
    expect(advance(fire).shot).toBeDefined();
    for (let i = 0; i < 6; i++) advance(sprint);
    expect(advance(0).weaponPhase).toBe("raising");
    const fired = [];
    for (let i = 1; i <= 20; i++) if (advance(sprint | fire).shot) fired.push(i);
    expect(fired).toEqual([9, 14, 19]);
    expect(gun.weapon.loaded).toBe(26);
  }));

test("keyboard, touch and standard pads resolve the same movement, sight and detach levels", () => {
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const app = buildTestApp(createApp().use(inputPlugin(movementActions, platform.input)));
  const input = readInput(app, movementActions);
  platform.input.emit({ type: "keydown", code: "KeyG" });
  platform.input.setGamepads([
    {
      index: 0,
      id: "pad",
      axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: i === 3, value: 0 })),
    },
  ]);
  app.step();
  expect(movementInput(input).levels & buttons.detach).toBe(0);
  platform.input.emit({ type: "keyup", code: "KeyG" });
  platform.input.setGamepads([]);
  app.step();
  for (const [name, code, pad, x, y] of [
    ["sprint", "ShiftLeft", 10, 550, 344],
    ["crouch", "ControlLeft", 1, 620, 344],
    ["crouch", "KeyC", 1, 620, 344],
    ["jump", "Space", 0, 690, 344],
    ["ads", "", 6, 620, 272],
    ["detach", "KeyZ", 11, 550, 272],
  ] as const) {
    for (const on of [true, false]) {
      if (code) platform.input.emit({ type: on ? "keydown" : "keyup", code });
      else
        platform.input.emit({
          type: on ? "pointerdown" : "pointerup",
          x: 400,
          y: 200,
          id: 1,
          buttons: on ? 2 : 0,
          pointerType: "mouse",
        });
      app.step();
      expect(movementInput(input).levels).toBe(on ? buttons[name] : 0);
      expect(input.pressed("fire")).toBe(false);
    }
    for (const on of [true, false]) {
      platform.input.setGamepads([
        {
          index: 0,
          id: "pad",
          axes: [0, 0, 0, 0],
          buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: on && i === pad, value: 0 })),
        },
      ]);
      app.step();
      expect(movementInput(input).levels).toBe(on ? buttons[name] : 0);
    }
    for (const on of [true, false]) {
      platform.input.emit({
        type: on ? "pointerdown" : "pointerup",
        id: 2,
        x,
        y,
        buttons: on ? 1 : 0,
        pointerType: "touch",
      });
      app.step();
      expect(movementInput(input).levels).toBe(on ? buttons[name] : 0);
    }
  }
});

test("only clear approaches predict a tucked vault with the bot's landing endpoint", () =>
  course((app, id) => {
    const takeoffX = 0.4375;
    const wall = solid(app, { x: takeoffX + 2.9, y: 0.65, z: 0 }, { hx: 0.4, hy: 0.65, hz: 2 });
    app.step();
    const { world } = app;
    const run = walk(app, id);
    for (let i = 0; i < 6; i++) run.advance(sprint);
    const saved = world.snapshot();
    const start = run.motor.checkpoint();
    expect(start.center.x).toBeCloseTo(takeoffX, 3);
    expect(start.achievedVelocity.x).toBeCloseTo(7.5, 3);
    const plan = run.advance(sprint | jump).vault;
    expect(plan?.obstacle).toBe(wall);
    expect(run.operator.motion.phase).toBe("vaulting");
    for (let i = 0; i < 65 && !run.motor.checkpoint().grounded; i++) run.advance(sprint | jump);
    expect(run.motor.checkpoint().landed).toBe(true);
    expect(run.motor.checkpoint().center.x).toBeGreaterThan(4);
    expect(app.world.tick).toBe(plan!.landingStep);
    expect(run.motor.checkpoint().center).toEqual(plan!.landing.center);
    const hash = world.stateHash();
    world.restore(saved);
    const bot = walk(app, id);
    const link: VaultLink = {
      name: "cover",
      action: "vault",
      start: { point: [takeoffX, 0, 0], horizontal: 0.1, vertical: 0.1 },
      end: { point: [takeoffX + 6.4, 0, 0], horizontal: 0.25, vertical: 0.1 },
    } as const;
    expect(bot.advance(jump | sprint, link).vault).toEqual(plan);
    while (world.tick < plan!.landingStep) bot.advance(sprint | jump);
    expect(world.stateHash()).toEqual(hash);
  }));

for (const obstacle of ["ceiling", "tall", "deep", "exit", "late"]) {
  test("physical vault rejects " + obstacle, () =>
    course(
      (app, id) => {
        const height = obstacle === "tall" ? 2.1 : 1.3;
        const depth = obstacle === "deep" ? 1.2 : 0.8;
        solid(
          app,
          { x: (obstacle === "late" ? 1 : 2.5) + depth / 2, y: height / 2, z: 0 },
          { hx: depth / 2, hy: height / 2, hz: 2 },
        );
        if (obstacle === "ceiling") solid(app, { x: 2, y: 2.3, z: 0 }, { hx: 2, hy: 0.1, hz: 2 });
        if (obstacle === "exit") solid(app, { x: 4.5, y: 1.5, z: 0 }, { hx: 0.25, hy: 1.5, hz: 2 });
        app.step();
        const { advance, motor, operator } = walk(app, id);
        for (let i = 0; i < 6; i++) advance(sprint);
        expect(advance(sprint | jump).vault).toBeUndefined();
        expect(operator.motion.phase).not.toBe("vaulting");
        let max = 0;
        for (let i = 0; i < 62; i++) {
          const result = advance(sprint | jump);
          max = Math.max(max, result.next.center.y);
          expect(result.next.takeoff).toBe(false);
        }
        if (obstacle === "ceiling") expect(max).toBeLessThan(1.5);
        if (obstacle === "ceiling" || obstacle === "exit") {
          expect(motor.checkpoint().center.x).toBeLessThan(4.1);
        }
      },
      { ...origin, x: -0.4375 },
    ),
  );
}

test("a blocked stand keeps the crouched head and muzzle down until the upper cap clears", () =>
  course((app, id) => {
    const wall = solid(app, { x: 1.3, y: 0.65, z: 0 }, { hx: 0.4, hy: 0.65, hz: 8 });
    solid(app, { x: 0, y: 1.38, z: 2.5 }, { hx: 0.6, hy: 0.1, hz: 1 });
    app.step();
    const { advance, input, operator, physics } = walk(app, id);
    input.moveX = 0;
    input.moveZ = 32767;
    const low = advance(crouch | ads).next;
    const pose = coverPose(low, profile);
    expect(pose.foot).toBeCloseTo(0.016, 3);
    expect(pose.top - pose.foot).toBeCloseTo(1.08);
    for (const y of [pose.head, pose.muzzle]) {
      expect(
        physics.ray({ ...low.center, y }, { x: 1, y: 0, z: 0 }, 2, { layers: 1 })[0]?.collider,
      ).toBe(wall);
    }
    expect(
      physics.ray({ x: -2, y: 1.38, z: low.center.z }, { x: 1, y: 0, z: 0 }, 3, { layers: 2 }),
    ).toHaveLength(0);
    for (let i = 0; i < 45; i++) advance(crouch | ads);
    const blocked = advance(sprint).next;
    expect(blocked.halfHeight).toBeCloseTo(0.1);
    expect(operator.motion.phase).toBe("crouching");
    expect(operator.life.segment).toBe(1);
    let clear = blocked;
    for (let i = 0; i < 50; i++) clear = advance(sprint).next;
    expect(coverPose(clear, profile).head).toBeGreaterThan(1.3);
    expect(clear.halfHeight).toBeCloseTo(0.38);
    expect(operator.life.segment).toBe(2);
    expect(
      physics.ray({ x: -2, y: 1.38, z: clear.center.z }, { x: 1, y: 0, z: 0 }, 3, { layers: 2 })[0]
        ?.collider,
    ).toBe(id);
  }));

test("a ski slope sustains a bounded slide, and crouch edges cannot buy a second burst", () =>
  course(
    (app, id) => {
      const angle = -0.4;
      const ramp = solid(
        app,
        {
          x: 16,
          y: 40 + (16 * detSin(angle)) / detCos(angle),
          z: 0,
          qz: detSin(angle / 2),
          qw: detCos(angle / 2),
        },
        { hx: 22, hy: 0.5, hz: 3 },
      );
      app.world.setField(id, Motion, "phase", "falling");
      app.step();
      const { advance, operator, motor } = walk(app, id);
      for (let i = 0; i < 60 && !motor.checkpoint().grounded; i++) advance(0);
      expect(motor.checkpoint().support).toBe(ramp);
      for (let i = 0; i < 10; i++) advance(sprint);
      const first = advance(sprint | crouch).next;
      const deadline = operator.motion.boostReadyAt;
      expect(deadline).toBe(app.world.tick + 60);
      let fastest = 0;
      for (let i = 0; i < 150; i++) {
        const { next } = advance(sprint | crouch);
        const v = next.achievedVelocity;
        const tangent = detHypot(detHypot(v.x, v.z), v.y);
        expect(tangent).toBeLessThanOrEqual(16);
        fastest = Math.max(fastest, tangent);
        expect(next.support).toBe(ramp);
      }
      expect(operator.motion.boostReadyAt).toBe(deadline);
      expect(fastest).toBeGreaterThan(15.9);
      expect(motor.checkpoint().achievedVelocity.x).toBeGreaterThan(first.achievedVelocity.x);
    },
    { x: 0, y: 42, z: 0 },
  ));

test("the slide surface follows the same table row as achieved friction", () =>
  course((app, id) => {
    app.step();
    const { advance, frame, operator } = walk(app, id);
    for (let i = 0; i < 6; i++) advance(sprint);
    advance(sprint | crouch);
    for (const surface of [water, hard, earth]) {
      const speed = operator.motion.tangentSpeed;
      frame.surface = surface;
      advance(sprint | crouch);
      expect(operator.motion.surface).toBe(surface.id);
      expect(operator.motion.tangentSpeed).toBeCloseTo(speed - surface.friction / 60, 2);
    }
  }));

test("boost requires achieved speed, a fresh press and sixty steps even across repeated sprint starts", () =>
  course((app, id) => {
    app.step();
    const { advance, input, operator } = walk(app, id);
    input.moveX = 0;
    expect(advance(crouch | sprint).next.achievedVelocity.x).toBe(0);
    input.moveX = 32767;
    for (let i = 0; i < 6; i++) advance(sprint);
    advance(sprint | crouch);
    const nextBoost = app.world.tick + 60;
    expect(operator.motion.boostReadyAt).toBe(nextBoost);
    for (let i = 1; i < 60; i++) {
      advance(i % 10 === 0 ? sprint | crouch : sprint);
      expect(operator.motion.boostReadyAt).toBe(nextBoost);
    }
    advance(crouch | sprint);
    expect(operator.motion.boostReadyAt).toBe(nextBoost + 60);
  }));

for (const target of ["edge", "roof", "slope"]) {
  test("braking latches over " + target + " and hands held movement to the next motor step", () =>
    course(
      (app, id) => {
        const angle = target === "slope" ? -0.25 : 0;
        const roof = solid(
          app,
          {
            x: target === "edge" ? -9 : 0,
            y: 9.5,
            z: 0,
            qz: detSin(angle / 2),
            qw: detCos(angle / 2),
          },
          { hx: target === "edge" ? 10 : 25, hy: 0.5, hz: 10 },
        );
        const { world } = app;
        world.setField(id, Intent, "levels", jump | fire);
        app.step();
        const { fly } = runner(app, id);
        let state = fly(0);
        const entered = world.getField(id, Motion, "since");
        expect(world.getField(id, Motion, "phase")).toBe("braking");
        for (let i = 0; i < 700 && !state.grounded; i++) {
          expect(world.getField(id, Motion, "since")).toBe(entered);
          const prior = -state.velocity.y;
          state = fly(0);
          expect(-state.velocity.y).toBeLessThanOrEqual(prior + 0.00001);
        }
        expect(state.grounded).toBe(true);
        expect(state.support === roof).toBe(target !== "edge");
        expect(Math.abs(state.achievedVelocity.y)).toBeLessThanOrEqual(4);
        if (target === "slope") expect(state.supportNormal.x).toBeGreaterThan(0.2);
        const { advance } = walk(app, id);
        const ground = advance(jump | fire);
        expect(ground.next.source).toBe("motor");
        expect(ground.next.takeoff).toBe(false);
        expect(ground.shot).toBeUndefined();
        expect(ground.next.achievedVelocity.x).toBeGreaterThan(0);
        advance(0);
        expect(advance(jump).next.takeoff).toBe(true);
      },
      { x: 0, y: 34.82, z: 0 },
    ),
  );
}

test("a free jump peaks above cover and cannot repeat until Space is released", () =>
  course((app, id) => {
    app.step();
    const { advance } = walk(app, id);
    const launch = advance(jump);
    expect(launch.next.takeoff).toBe(true);
    expect(launch.vault).toBeUndefined();
    let peak = launch.next.center.y;
    let landed = 0;
    for (let i = 0; i < 90; i++) {
      const state = advance(jump).next;
      expect(state.takeoff).toBe(false);
      if (state.landed) landed++;
      peak = Math.max(peak, state.center.y);
    }
    expect(peak - origin.y).toBeGreaterThan(1.5);
    expect(landed).toBe(1);
    advance(0);
    expect(advance(jump).next.takeoff).toBe(true);
  }));

test("a wall clips a slide jump and held sprint cannot bank a fresh boost into it", () =>
  course((app, id) => {
    solid(app, { x: 3.5, y: 3, z: 0 }, { hx: 0.5, hy: 3, hz: 3 });
    app.step();
    const { advance, operator } = walk(app, id);
    for (let i = 0; i < 6; i++) advance(sprint);
    for (let i = 0; i < 6; i++) advance(sprint | crouch);
    const deadline = operator.motion.boostReadyAt;
    expect(advance(jump).next.takeoff).toBe(true);
    for (let i = 0; i < 80; i++) expect(advance(sprint | jump).next.center.x).toBeLessThan(2.57);
    expect(advance(crouch).next.achievedVelocity.x).toBeLessThan(0.1);
    expect(operator.motion.boostReadyAt).toBe(deadline);
  }));

test("healing, sights, slow and knockdown constrain travel and a holstered third step permits a slide", () =>
  course((app, id) => {
    app.step();
    const saved = app.world.snapshot();
    const { advance, operator } = walk(app, id);
    for (let i = 0; i < 6; i++) advance(0);
    expect(advance(ads).next.achievedVelocity.x).toBeCloseTo(6.4 * 0.55, 2);
    operator.action.kind = "using";
    for (let i = 0; i < 4; i++) advance(sprint);
    expect(advance(sprint).next.achievedVelocity.x).toBeCloseTo(6.4 * 0.6, 2);
    operator.action.kind = "idle";
    operator.life.slowedUntil = app.world.tick + 120;
    expect(advance(0).next.achievedVelocity.x).toBeCloseTo(6.4 * 0.65, 2);
    operator.life.phase = "downed";
    operator.life.slowedUntil = 0;
    expect(advance(sprint | jump | fire).next.achievedVelocity.x).toBeCloseTo(1.2, 2);
    expect(operator.motion.phase).toBe("crawling");
    app.world.restore(saved);
    const fast = walk(app, id, false);
    for (let i = 0; i < 3; i++) fast.advance(sprint);
    fast.advance(crouch);
    expect(fast.operator.motion.phase).toBe("sliding");
  }));

test("a revoked motor claim cannot publish a shot or update a posture", () =>
  course((app, id) => {
    app.step();
    const { world } = app;
    const generation = world.getField(id, CharacterMotor3D, "generation");
    claimMotor3D(world, id, 3);
    app.step();
    const { physics, motor, frame } = walk(app, id);
    frame.step = world.tick + 1;
    frame.input.levels = fire | crouch;
    const saved = world.stateHash();
    expect(
      driveOperator(world, id, generation, physics, motor, profile, { frame }),
    ).toBeUndefined();
    expect(frame.gun?.weapon.loaded).toBe(30);
    expect(world.stateHash()).toBe(saved);
  }));

test("Apex keymap is collision-free, mouse look drives OTS heading/pitch without overloading dive pitch, and air-strafe steers velocity", async () => {
  const { controls } = await import("../input");
  const { playerInput } = await import("./player");
  const { orderLayout } = await import("./orders");
  const platform = headlessForTests({ viewport: { width: 1280, height: 720 } });
  const app = buildTestApp(
    createApp({ maxEntities: 16 })
      .component(OperatorView)
      .use(inputPlugin(controls, platform.input)),
  );
  const actor = app.world.spawn();
  app.world.add(actor, OperatorView);
  const read = playerInput(app);
  const neutralOrder = orderLayout.substitute();

  // Verify non-overlapping Apex key bindings resolve cleanly
  const checks: readonly [string, string][] = [
    ["take", "KeyE"],
    ["shoulderSwap", "KeyQ"],
    ["grenade", "KeyG"],
    ["quickHeal", "Digit4"],
    ["quickHeal", "KeyH"],
    ["wheel", "KeyV"],
    ["ping", "KeyF"],
    ["fireMode", "KeyB"],
    ["dive", "KeyX"],
    ["detach", "KeyZ"],
    ["toggleSight", "KeyT"],
    ["bag", "Tab"],
  ];
  const reader = readInput(app, controls);
  for (const [action, code] of checks) {
    platform.input.emit({ type: "keydown", code });
    app.step();
    expect(reader.pressed(action as Parameters<typeof reader.pressed>[0]), code).toBe(true);
    platform.input.emit({ type: "keyup", code });
    app.step();
  }
  // Tab-only bag must leave KeyB collision-free for fireMode
  platform.input.emit({ type: "keydown", code: "KeyB" });
  app.step();
  expect(reader.pressed("bag")).toBe(false);
  expect(reader.pressed("fireMode")).toBe(true);
  platform.input.emit({ type: "keyup", code: "KeyB" });
  app.step();

  // Mouse look delta updates OperatorView.heading & clamped OperatorView.pitch while Intent.pitch stays 0 unless diving
  const { getMouseSensitivity, setMouseSensitivity } = await import("./player");
  expect(getMouseSensitivity()).toBe(1);
  platform.input.emit({
    type: "pointermove",
    id: 1,
    pointerType: "mouse",
    x: 640,
    y: 360,
    dx: 100,
    dy: -120,
    buttons: 0,
  });
  app.step();
  const intentLook = read(actor, neutralOrder);
  expect(app.world.getField(actor, OperatorView, "heading")).toBeCloseTo(-0.075, 4);
  expect(app.world.getField(actor, OperatorView, "pitch")).toBeCloseTo(0.09, 4);
  expect(intentLook.pitch).toBe(0);
  expect(intentLook.dirY).toBeCloseTo(detSin(0.09), 4);

  // User sensitivity scale adjusts look response smoothly and clamps to [0.3, 2.5]
  expect(setMouseSensitivity(2.0)).toBe(2.0);
  platform.input.emit({
    type: "pointermove",
    id: 1,
    pointerType: "mouse",
    x: 640,
    y: 360,
    dx: 100,
    dy: 0,
    buttons: 0,
  });
  app.step();
  read(actor, neutralOrder);
  expect(app.world.getField(actor, OperatorView, "heading")).toBeCloseTo(-0.225, 4);
  expect(setMouseSensitivity(1.0)).toBe(1.0);

  // KeyX sets Intent.pitch = 32767 exclusively for skydive dive intensity
  platform.input.emit({ type: "keydown", code: "KeyX" });
  app.step();
  expect(read(actor, neutralOrder).pitch).toBe(32767);
  platform.input.emit({ type: "keyup", code: "KeyX" });

  // Moving jump + steady air-strafe (no lurch) turns smoothly at profile.turn * dt
  await course((moveApp, id) => {
    moveApp.step();
    const { advance, input } = walk(moveApp, id);
    for (let i = 0; i < 6; i++) advance(sprint);
    const takeoff = advance(sprint | jump);
    expect(takeoff.next.takeoff).toBe(true);
    // Smooth incremental steer (dot > 0.85 per step) -> gentle air-strafe without lurch snap
    input.moveX = 28000;
    input.moveZ = 16000;
    let airborne = takeoff.next;
    for (let i = 0; i < 10 && !airborne.grounded; i++) airborne = advance(0).next;
    expect(airborne.achievedVelocity.z).toBeGreaterThan(1.0);
  });
});

test("Apex Tap-Strafing (TS): wheel:up lurch & rapid W taps curve slide-jump >= 90 deg at >= 90% speed within 28 steps", async () => {
  const { controls } = await import("../input");
  const { playerInput } = await import("./player");
  const { orderLayout } = await import("./orders");
  const { detAtan2 } = await import("@takten/math");

  // 1. Verify wheel:up binds cleanly to lurch without breaking KeyV Heal Wheel, and injects forward impulse
  const platform = headlessForTests({ viewport: { width: 1280, height: 720 } });
  const inputApp = buildTestApp(
    createApp({ maxEntities: 16 })
      .component(OperatorView)
      .use(inputPlugin(controls, platform.input)),
  );
  const actor = inputApp.world.spawn();
  inputApp.world.add(actor, OperatorView);
  const read = playerInput(inputApp);
  const moveReader = readInput(inputApp, controls);
  const neutralOrder = orderLayout.substitute();

  platform.input.emit({ type: "keydown", code: "KeyA" });
  platform.input.emit({ type: "wheel", x: 640, y: 360, dx: 0, dy: -120 });
  inputApp.step();
  const tsIntent = read(actor, neutralOrder);
  expect(tsIntent.lurch).toBeGreaterThanOrEqual(1);
  expect(moveReader.pressed("wheel")).toBe(false);
  // Holding KeyA (-X) + wheel:up forward (-Z) yields combined forward-left vector (-X, -Z)
  expect(tsIntent.moveX).toBeLessThan(-18000);
  expect(tsIntent.moveZ).toBeLessThan(-18000);
  platform.input.emit({ type: "keyup", code: "KeyA" });

  // Also verify movementInput() directly with movementActions
  const mvPlatform = headlessForTests({ viewport: { width: 1280, height: 720 } });
  const mvApp = buildTestApp(createApp().use(inputPlugin(movementActions, mvPlatform.input)));
  const mvReader = readInput(mvApp, movementActions);
  mvPlatform.input.emit({ type: "keydown", code: "KeyA" });
  mvPlatform.input.emit({ type: "wheel", x: 640, y: 360, dx: 0, dy: -120 });
  mvApp.step();
  const mv = movementInput(mvReader);
  expect(mv.lurch).toBeGreaterThanOrEqual(1);
  expect(mv.moveX).toBeLessThan(-18000);
  expect(mv.moveZ).toBeLessThan(-18000);

  // 2. Slide-jump + wheel:up lurch notches curve >= 90 deg within 28 steps while keeping >= 90% speed
  await course((app, id) => {
    app.step();
    const { advance, input, operator } = walk(app, id);
    for (let i = 0; i < 6; i++) advance(sprint);
    for (let i = 0; i < 4; i++) advance(sprint | crouch);
    const launch = advance(jump);
    expect(launch.next.takeoff).toBe(true);
    expect(operator.motion.phase).toBe("slide_jump");
    const launchSpeed = detHypot(launch.next.achievedVelocity.x, launch.next.achievedVelocity.z);
    const launchHeading = detAtan2(launch.next.achievedVelocity.z, launch.next.achievedVelocity.x);
    expect(launchHeading).toBeCloseTo(0, 3); // +X

    // Scroll wheel:up across 4 steps while curving from +X -> +Z -> -X (> 90 deg!)
    let state = launch.next;
    for (let stepIdx = 0; stepIdx < 4; stepIdx++) {
      const targetAngle = ((stepIdx + 1) * Math.PI) / 6; // 30, 60, 90, 120 deg
      input.moveX = Math.round(detCos(targetAngle) * 32767);
      input.moveZ = Math.round(detSin(targetAngle) * 32767);
      input.lurch = 1;
      state = advance(0).next;
    }
    input.lurch = 0;
    const postSpeed = detHypot(state.achievedVelocity.x, state.achievedVelocity.z);
    const postHeading = detAtan2(state.achievedVelocity.z, state.achievedVelocity.x);
    expect(postHeading).toBeGreaterThanOrEqual(Math.PI / 2 - 0.05);
    expect(postSpeed).toBeGreaterThanOrEqual(launchSpeed * 0.9);
  });

  // 3. Rapid W rising-edge tap in lurch window snaps ~0.56 rad, whereas outside 28 steps only gentle profile.turn applies
  await course((app, id) => {
    app.step();
    const { advance, input } = walk(app, id);
    for (let i = 0; i < 6; i++) advance(sprint);
    const launch = advance(sprint | jump);
    expect(launch.next.takeoff).toBe(true);

    // Release movement for 1 step, then tap +Z (rising edge inside 28-step window)
    input.moveX = 0;
    input.moveZ = 0;
    advance(0);
    input.moveZ = 32767;
    const tapStep = advance(0).next;
    const tapHeading = detAtan2(tapStep.achievedVelocity.z, tapStep.achievedVelocity.x);
    expect(tapHeading).toBeCloseTo(0.56, 2);

    // Advance past 28-step lurch window (while still airborne within ~50-step jump arc) -> tap falls back to gentle turn
    input.moveX = 0;
    input.moveZ = 0;
    for (let i = 0; i < 28; i++) advance(0);
    const beforeLate = detAtan2(
      advance(0).next.achievedVelocity.z,
      advance(0).next.achievedVelocity.x,
    );
    input.moveX = 0;
    input.moveZ = 32767;
    const afterLate = advance(0).next;
    expect(afterLate.grounded).toBe(false);
    const lateDelta =
      detAtan2(afterLate.achievedVelocity.z, afterLate.achievedVelocity.x) - beforeLate;
    expect(lateDelta).toBeLessThan(0.05);
  });
});

test("Apex climb and mantle smoothly climbs a 2.8m wall, mantles onto the top without teleporting, and stows weapons briefly", () =>
  course(
    (app, id) => {
      // 2.8m tall wall with front face at x = 2.0, top y = 2.8, extending from x = 2.0..3.6
      solid(app, { x: 2.8, y: 1.4, z: 0 }, { hx: 0.8, hy: 1.4, hz: 2.5 });
      app.step();
      const { advance, gun, motor, operator } = walk(app, id);
      for (let i = 0; i < 6; i++) advance(sprint);
      const launch = advance(sprint | jump);
      expect(launch.vault).toBeUndefined();

      let sawClimbing = false;
      let sawMantle = false;
      let landedOnTop = false;
      let readyAtAfterLand = 0;
      let prevY = launch.next.center.y;
      let maxStepDy = 0;
      let maxStepDx = 0;
      let prevX = launch.next.center.x;
      const climbSpeeds: number[] = [];

      for (let i = 0; i < 95; i++) {
        const climbingOrMantle =
          operator.motion.phase === "climbing" ||
          (operator.motion.phase === "vaulting" && operator.motion.climbMantle);
        // Hold fire while climbing/mantling to verify weapon stays stowed
        const result = advance(climbingOrMantle ? sprint | fire : sprint);
        const phase = operator.motion.phase;
        maxStepDy = Math.max(maxStepDy, Math.abs(result.next.center.y - prevY));
        maxStepDx = Math.max(maxStepDx, Math.abs(result.next.center.x - prevX));
        prevY = result.next.center.y;
        prevX = result.next.center.x;

        if (phase === "climbing") {
          sawClimbing = true;
          climbSpeeds.push(result.next.achievedVelocity.y);
          expect(operator.aim.ads).toBe(false);
        }
        if (phase === "vaulting" && operator.motion.climbMantle) {
          sawMantle = true;
        }
        if (sawMantle && result.next.grounded && coverPose(result.next, profile).foot >= 2.75) {
          landedOnTop = true;
          readyAtAfterLand = operator.action.weaponReadyAt;
          expect(result.next.center.x).toBeGreaterThan(2.0 - profile.radius);
          for (let s = 0; s < 4; s++) advance(sprint);
          expect(motor.checkpoint().center.x).toBeGreaterThanOrEqual(2.0);
          break;
        }
      }

      expect(sawClimbing).toBe(true);
      expect(sawMantle).toBe(true);
      expect(landedOnTop).toBe(true);
      // Continuous physical motion without teleport spikes
      expect(maxStepDy).toBeLessThan(0.16);
      expect(maxStepDx).toBeLessThan(0.2);
      // Weapon did not fire while stowed and received raise delay on mantle completion
      expect(gun.weapon.loaded).toBe(30);
      expect(readyAtAfterLand).toBeGreaterThan(app.world.tick);
      // Decelerating climb curve: later climb steps rise slower than early climb steps
      expect(climbSpeeds.length).toBeGreaterThan(4);
      expect(climbSpeeds[climbSpeeds.length - 1]!).toBeLessThan(climbSpeeds[0]!);
    },
    { ...origin, x: -0.4 },
  ));

test("Apex climb rejects tiny curbs (< 0.45m), low ceilings, and overhanging upper lips", async () => {
  // 1. Tiny 0.3m curb should not trigger climbing
  await course(
    (app, id) => {
      solid(app, { x: 2.3, y: 0.15, z: 0 }, { hx: 0.5, hy: 0.15, hz: 2 });
      app.step();
      const { advance, operator } = walk(app, id);
      for (let i = 0; i < 6; i++) advance(sprint);
      advance(sprint | jump);
      for (let i = 0; i < 35; i++) {
        advance(sprint);
        expect(operator.motion.phase).not.toBe("climbing");
      }
    },
    { ...origin, x: -0.4 },
  );

  // 2. Low overhead ceiling blocks climbing
  await course(
    (app, id) => {
      solid(app, { x: 2.5, y: 1.4, z: 0 }, { hx: 0.5, hy: 1.4, hz: 2 });
      solid(app, { x: 1.5, y: 2.15, z: 0 }, { hx: 1.2, hy: 0.15, hz: 2 });
      app.step();
      const { advance, operator } = walk(app, id);
      for (let i = 0; i < 6; i++) advance(sprint);
      advance(sprint | jump);
      for (let i = 0; i < 40; i++) {
        advance(sprint);
        expect(operator.motion.phase).not.toBe("climbing");
      }
    },
    { ...origin, x: -0.4 },
  );

  // 3. Overhanging upper lip jutting forward rejects climbing
  await course(
    (app, id) => {
      solid(app, { x: 2.6, y: 1.4, z: 0 }, { hx: 0.5, hy: 1.4, hz: 2 });
      solid(app, { x: 1.85, y: 1.95, z: 0 }, { hx: 0.35, hy: 0.25, hz: 2 });
      app.step();
      const { advance, operator } = walk(app, id);
      for (let i = 0; i < 6; i++) advance(sprint);
      advance(sprint | jump);
      for (let i = 0; i < 40; i++) {
        advance(sprint);
        expect(operator.motion.phase).not.toBe("climbing");
      }
    },
    { ...origin, x: -0.4 },
  );
});

test("Apex climb exhausts stamina on a > 4.5m wall and releases cleanly into falling", () =>
  course(
    (app, id) => {
      // 5.6m tall wall exceeds max climb reach (~3.8-4.2m)
      solid(app, { x: 2.5, y: 2.8, z: 0 }, { hx: 0.5, hy: 2.8, hz: 2 });
      app.step();
      const { advance, operator } = walk(app, id);
      for (let i = 0; i < 6; i++) advance(sprint);
      advance(sprint | jump);

      let climbed = false;
      let peakY = 0;
      let releasedPhase = "";
      for (let i = 0; i < 90; i++) {
        const result = advance(sprint);
        peakY = Math.max(peakY, result.next.center.y);
        if (operator.motion.phase === "climbing") climbed = true;
        else if (climbed && !releasedPhase) {
          releasedPhase = operator.motion.phase;
        }
      }

      expect(climbed).toBe(true);
      expect(peakY).toBeGreaterThan(2.5);
      expect(peakY).toBeLessThan(5.6);
      expect(releasedPhase).toBe("falling");
    },
    { ...origin, x: -0.4 },
  ));

test("Apex climb supports crouch/pull-back cancel and jump wall-kick away from wall", () =>
  course(
    (app, id) => {
      solid(app, { x: 2.5, y: 2.8, z: 0 }, { hx: 0.5, hy: 2.8, hz: 2 });
      app.step();
      const saved = app.world.snapshot();

      // 1. Crouch cancels climbing into falling
      {
        const { advance, operator } = walk(app, id);
        for (let i = 0; i < 6; i++) advance(sprint);
        advance(sprint | jump);
        for (let i = 0; i < 16 && operator.motion.phase !== "climbing"; i++) advance(sprint);
        expect(operator.motion.phase).toBe("climbing");
        for (let i = 0; i < 4; i++) advance(sprint);
        const drop = advance(crouch).next;
        expect(operator.motion.phase).toBe("falling");
        expect(drop.achievedVelocity.x).toBeLessThan(0);
      }

      // 2. Pulling backward cancels climbing
      app.world.restore(saved);
      {
        const { advance, input, operator } = walk(app, id);
        for (let i = 0; i < 6; i++) advance(sprint);
        advance(sprint | jump);
        for (let i = 0; i < 16 && operator.motion.phase !== "climbing"; i++) advance(sprint);
        expect(operator.motion.phase).toBe("climbing");
        for (let i = 0; i < 4; i++) advance(sprint);
        input.moveX = -32767;
        const back = advance(0).next;
        expect(operator.motion.phase).toBe("falling");
        expect(back.achievedVelocity.x).toBeLessThan(-0.5);
      }

      // 3. Pressing jump while climbing performs a wall-kick up and away from climbNormal
      app.world.restore(saved);
      {
        const { advance, input, operator } = walk(app, id);
        for (let i = 0; i < 6; i++) advance(sprint);
        advance(sprint | jump);
        for (let i = 0; i < 16 && operator.motion.phase !== "climbing"; i++) advance(sprint);
        expect(operator.motion.phase).toBe("climbing");
        for (let i = 0; i < 4; i++) advance(sprint);
        input.moveX = 0;
        const kick = advance(jump).next;
        expect(operator.motion.phase).toBe("jumping");
        expect(kick.achievedVelocity.x).toBeLessThan(-4.5);
        expect(kick.achievedVelocity.y).toBeGreaterThan(4.5);
      }
    },
    { ...origin, x: -0.4 },
  ));

test("Apex climb never yo-yo re-grabs a thin windowed wall during a single falling sequence", () =>
  course(
    (app, id) => {
      app.world.set(id, CharacterController3D, {
        skin: 0.016,
        snap: 0.28,
        stepHeight: 0.33,
        stepWidth: 0.2,
      });
      // Thin exterior wall matching POI station-window.voxel (0..1.008 sill, 1.008..2.436 window gap, upper wall)
      solid(app, { x: 2.22, y: 0.504, z: 0 }, { hx: 0.22, hy: 0.504, hz: 2.0 });
      solid(app, { x: 2.22, y: 4.468, z: 0 }, { hx: 0.22, hy: 2.032, hz: 2.0 });
      app.step();
      const { advance, operator } = walk(app, id);
      for (let i = 0; i < 6; i++) advance(sprint);
      advance(sprint | jump);

      let climbTransitions = 0;
      let prev = operator.motion.phase;
      for (let i = 0; i < 90; i++) {
        advance(sprint);
        const ph = operator.motion.phase;
        if (ph === "climbing" && prev !== "climbing") climbTransitions++;
        prev = ph;
      }
      expect(climbTransitions).toBeLessThanOrEqual(1);
    },
    { ...origin, x: 0.5 },
  ));

test("Apex mantle settles smoothly onto a 2.81m container ledge without corner-bevel falling bounces", () =>
  course(
    (app, id) => {
      app.world.set(id, CharacterController3D, {
        skin: 0.016,
        snap: 0.28,
        stepHeight: 0.33,
        stepWidth: 0.2,
      });
      // 2.81m container top matching Depot container-teal
      solid(app, { x: 3.2, y: 1.405, z: 0 }, { hx: 1.2, hy: 1.405, hz: 2.5 });
      app.step();
      const { advance, motor, operator } = walk(app, id);
      for (let i = 0; i < 6; i++) advance(sprint);
      advance(sprint | jump);

      let sawMantle = false;
      let postMantleFalls = 0;
      let settledOnTop = false;
      for (let i = 0; i < 85; i++) {
        const res = advance(sprint);
        const ph = operator.motion.phase;
        if (ph === "vaulting" && operator.motion.climbMantle) sawMantle = true;
        else if (sawMantle && ph === "falling") postMantleFalls++;
        if (
          sawMantle &&
          res.next.grounded &&
          coverPose(res.next, profile).foot >= 2.75 &&
          motor.checkpoint().center.x > 2.3
        ) {
          settledOnTop = true;
          break;
        }
      }
      expect(sawMantle).toBe(true);
      expect(settledOnTop).toBe(true);
      expect(postMantleFalls).toBe(0);
    },
    { ...origin, x: 0 },
  ));

test("Apex skydive (W + mouse pitch) steep-dives without KeyX, converts pull-up into wave-glide surge, and banks on A/D", async () => {
  const { playerInput } = await import("./player");
  const { orderLayout } = await import("./orders");
  const { controls } = await import("../input");
  const { skydiveTelemetry } = await import("./skydive");
  const platform = headlessForTests({ viewport: { width: 1280, height: 720 } });
  await runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ maxEntities: 64, rollback: true, deterministic: true })
          .use(transformPlugin)
          .use(
            physics3dPlugin({
              backend: rapierPhysics3d(),
              motors: true,
              settings: { gravityY: profile.gravity },
            }),
          )
          .use(inputPlugin(controls, platform.input))
          .use({
            name: "operators",
            build(b) {
              b.component(Member, Motion, Action, Intent, Aim, Life, Weapon, OperatorView);
            },
          }),
      );
      const { world } = app;
      solid(app, { x: 0, y: -0.5, z: 0 }, { hx: 256, hz: 256 });
      const id = solid(
        app,
        { x: 0, y: 200, z: 0 },
        {
          shape: "capsule",
          radius: profile.radius,
          halfHeight: profile.standingHalfHeight,
          membership: 2,
          filter: 1,
        },
      );
      world.setField(id, RigidBody3D, "type", "kinematic");
      world.add(id, CharacterController3D, { skin: 0.016, snap: 0.12 });
      world.add(id, CharacterMotor3D, operatorMotor(profile));
      world.add(id, Motion, { phase: "descending", yaw: 0 });
      world.add(id, Intent);
      world.add(id, Action);
      world.add(id, Aim);
      world.add(id, Life);
      world.add(id, OperatorView);
      world.add(id, Member, { actor: 1 });
      world.add(id, Weapon, { loaded: 30 });
      claimMotor3D(world, id, 1);
      app.step();

      const physics = app.get(Physics3D);
      const motor = physics.staticMotor(id);
      const gen = world.getField(id, CharacterMotor3D, "generation");
      const read = playerInput(app);
      const order = orderLayout.substitute();

      const flyStep = () => {
        const intent = read(id, order);
        world.set(id, Intent, intent);
        const res = driveOperator(world, id, gen, physics, motor, profile, {
          course: flightCourse(world, id),
          flight,
        });
        app.step();
        return res!.next;
      };

      // 1. Look steeply downward (dy > 0) + hold W (NO KeyX!) -> rapid dive & high airspeed
      platform.input.emit({
        type: "pointermove",
        id: 1,
        pointerType: "mouse",
        x: 640,
        y: 360,
        dx: 0,
        dy: 900,
        buttons: 0,
      });
      platform.input.emit({ type: "keydown", code: "KeyW" });
      let state = flyStep();
      for (let i = 0; i < 60; i++) state = flyStep();
      const diveTel = skydiveTelemetry(world.get(id, Motion), state.velocity.y);
      expect(world.getField(id, Motion, "pitch")).toBeGreaterThan(28000);
      expect(diveTel.steepDive).toBe(true);
      expect(diveTel.airspeed).toBeGreaterThan(44);
      expect(diveTel.descentRate).toBeGreaterThan(34);

      // 2. Pitch camera flat while holding W -> Apex wave-dive converts dive energy into > 32 m/s horizontal surge
      platform.input.emit({
        type: "pointermove",
        id: 1,
        pointerType: "mouse",
        x: 640,
        y: 360,
        dx: 0,
        dy: -950,
        buttons: 0,
      });
      let peakHoriz = 0;
      for (let i = 0; i < 30; i++) {
        state = flyStep();
        peakHoriz = Math.max(peakHoriz, detHypot(state.velocity.x, state.velocity.z));
      }
      expect(world.getField(id, Motion, "pitch")).toBe(0);
      expect(peakHoriz).toBeGreaterThan(32.5);

      // 3. Hold A -> lateral bank & carve left
      platform.input.emit({ type: "keyup", code: "KeyW" });
      platform.input.emit({ type: "keydown", code: "KeyA" });
      for (let i = 0; i < 15; i++) state = flyStep();
      expect(Math.abs(world.getField(id, Motion, "bank"))).toBeGreaterThan(0.4);
      expect(world.getField(id, Motion, "yaw")).toBeGreaterThan(0.2);
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
});

test("Apex climb catches cleanly at jump-apex fall (vy > -0.9) and mantles roofs without corner snag", () =>
  course(
    (app, id) => {
      // 1.4 m launch ledge ending at x = 1.1; 2.6 m roof wall starts at x = 2.0 (0.46 m capsule gap)
      solid(app, { x: 0.4, y: 0.7, z: 0 }, { hx: 0.7, hy: 0.7, hz: 2.5 });
      solid(app, { x: 2.8, y: 1.3, z: 0 }, { hx: 0.8, hy: 1.3, hz: 2.5 });
      app.world.setField(id, Motion, "phase", "walking");
      app.step();
      const { advance, operator } = walk(app, id);

      let caughtApexFall = false;
      let sawMantle = false;
      let landedCleanly = false;
      for (let i = 0; i < 80; i++) {
        const prevPhase = operator.motion.phase;
        const res = advance(sprint);
        if (!caughtApexFall && prevPhase === "falling" && operator.motion.phase === "climbing") {
          // Entered climbing from gentle falling (vy between -0.9 and 0) without needing -0.9 deadzone
          expect(res.next.achievedVelocity.y).toBeGreaterThan(2.0);
          caughtApexFall = true;
        }
        if (operator.motion.phase === "vaulting" && operator.motion.climbMantle) sawMantle = true;
        if (
          sawMantle &&
          res.next.grounded &&
          coverPose(res.next, profile).foot >= 2.57 &&
          res.next.center.x >= 2.0
        ) {
          landedCleanly = true;
          break;
        }
      }
      expect(caughtApexFall).toBe(true);
      expect(sawMantle).toBe(true);
      expect(landedCleanly).toBe(true);
    },
    { x: 0.6, y: 2.236, z: 0 },
  ));
