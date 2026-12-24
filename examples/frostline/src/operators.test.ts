import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import {
  animationLayers,
  onEntityMarker,
  SocketAttachment3D,
  modelAttachmentOf,
  modelSocketOf,
  AnimationStateMachine,
  modelPoseOf,
  presentationAnimation,
} from "@takten/animation";
import { Camera3D } from "@takten/camera";
import { Billboard3D, Model3D, Cutaway3D } from "@takten/graphics3d";
import { Render, RenderTarget2D } from "@takten/render";
import { recordingFromBytes, ReplayPlayer, replayPlugin } from "@takten/replay";
import { Transform3D } from "@takten/transform";
import { CharacterMotor3D } from "@takten/physics3d";
import { Effect } from "effect";
import { foregroundLayer, rangerLayer } from "./layers";
import { configure, inputs } from "./main";
import { Soldier, relayEntity } from "./state";

test("legs follow diagonal travel independently of mouse aim and camera rotation", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  try {
    const { platform, app } = game;
    const player = relayEntity(app.world, "player");
    const legs = app.presentation.query(Model3D, AnimationStateMachine, Transform3D);
    const key = (code: string, down = true) =>
      platform.input.emit({ type: down ? "keydown" : "keyup", code });
    key("Enter");
    game.frame();
    key("Enter", false);
    key("KeyS");
    key("KeyD");
    platform.input.emit({
      type: "pointermove",
      pointerType: "mouse",
      x: 840,
      y: 160,
      buttons: 0,
      id: 1,
    });
    function alignment() {
      const motor = app.world.get(player, CharacterMotor3D);
      const hero = app.world.get(player, Soldier);
      let facing = 0;
      legs.each((_, model, _clip, pose) => {
        if (model.layer !== rangerLayer) return;
        facing =
          (-2 * pose.qw * pose.qy * motor.relativeVx -
            (1 - 2 * pose.qy * pose.qy) * motor.relativeVz) /
          motor.gait;
      });
      return {
        facing,
        aim: (hero.aimX * motor.relativeVx + hero.aimZ * motor.relativeVz) / motor.gait,
      };
    }
    game.frame(20);
    expect(Math.abs(alignment().aim)).toBeLessThan(0.18);
    expect(alignment().facing).toBeGreaterThan(0.98);
    key("KeyE");
    game.frame();
    key("KeyE", false);
    game.frame(28);
    expect(alignment().facing).toBeGreaterThan(0.98);
    platform.input.emit({
      type: "pointermove",
      pointerType: "mouse",
      x: 440,
      y: 160,
      buttons: 0,
      id: 1,
    });
    game.frame(20);
    expect(alignment().aim).toBeLessThan(-0.96);
    expect(alignment().facing).toBeLessThan(-0.98);
    const target = presentationAnimation(app);
    const bodies: import("@takten/ecs").EntityId[] = [];
    legs.each((id, model) => {
      if (model.layer === rangerLayer) bodies.push(id);
    });
    expect(bodies).toHaveLength(1);
    const body = bodies[0]!;
    function samples() {
      const pose = modelPoseOf(target, body)!;
      return {
        shoulder: { ...pose.byId.get("shoulder.right")!.local },
        boot: { ...pose.byId.get("boot.L")!.global },
        tool: { ...pose.sockets.get("grip")! },
      };
    }
    const aiming = samples();
    const seen: string[] = [];
    onEntityMarker(target, body, (m) => seen.push(m.name));
    key("Space");
    game.frame();
    key("Space", false);
    expect(seen).toEqual(["fire"]);
    game.frame(2);
    const recoil = samples();
    expect(recoil.tool).not.toEqual(aiming.tool);
    key("KeyR");
    game.frame(6);
    key("KeyR", false);
    const out = { state: "", phase: 0, transition: 0, generation: 0, weight: 0 };
    expect(animationLayers(target).readLayer(body, "equipment", out)).toBe(true);
    expect(out.state).toBe("carbine/action");
    const reload = samples();
    expect(reload.shoulder).not.toEqual(recoil.shoulder);
    expect(reload.boot).not.toEqual(recoil.boot);
    const attached: string[] = [];
    app.presentation.query(SocketAttachment3D).each((id, item) => {
      if (item.actor !== body) return;
      attached.push(item.socket);
      expect(modelAttachmentOf(target, id)).toEqual(modelSocketOf(target, body, item.socket));
    });
    expect(attached.sort()).toEqual(["grip", "magazine", "pack"]);
    const generation = out.generation;
    key("Digit2");
    game.frame(8);
    key("Digit2", false);
    expect(app.world.get(player, Soldier)).toMatchObject({ weapon: "scatter", busy: 0 });
    expect(animationLayers(target).readLayer(body, "equipment", out)).toBe(true);
    expect(out.state).toMatch(/^carbine\/(aim|carry)$/);
    expect(out.generation).toBe(generation);
    const switched = samples();
    expect(switched.shoulder).not.toEqual(reload.shoulder);
    expect(switched.boot).not.toEqual(reload.boot);
    expect(switched.tool).not.toEqual(reload.tool);
  } finally {
    await game.close();
  }
}, 15_000);

test("slow strafing blends continuously into backpedaling on both sticks", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  try {
    const { app, platform } = game;
    const animation = presentationAnimation(app);
    const legs = app.presentation.query(Model3D, AnimationStateMachine);
    const touch = (type: "pointerdown" | "pointermove", id: number, x: number, y: number) =>
      platform.input.emit({ type, pointerType: "touch", id, x, y, buttons: 1 });
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.frame(3);
    platform.input.emit({ type: "keyup", code: "Enter" });
    touch("pointerdown", 1, 130, 350);
    touch("pointerdown", 2, 880, 300);
    game.frame();
    touch("pointermove", 1, 130, 334);
    const previous = new Map<string, number[]>();
    let largest = 0;
    for (let frame = 0; frame < 64; frame++) {
      const angle = ((104 + frame * 0.55) * Math.PI) / 180;
      touch("pointermove", 2, 880 + 33 * Math.sin(angle), 300 - 33 * Math.cos(angle));
      game.frame();
      if (frame < 12) continue;
      legs.each((id, model) => {
        if (model.layer !== rangerLayer) return;
        const pose = modelPoseOf(animation, id)!;
        for (const foot of ["boot.L", "boot.R"]) {
          const joint = pose.byId.get(foot)!.global;
          const point = [joint.m03, joint.m13, joint.m23];
          const last = previous.get(foot);
          if (last)
            largest = Math.max(largest, Math.hypot(...point.map((value, i) => value - last[i]!)));
          previous.set(foot, point);
        }
      });
    }
    expect(largest).toBeGreaterThan(0.01);
    expect(largest).toBeLessThan(0.09);
  } finally {
    await game.close();
  }
}, 15_000);

test("menu splash disables main 3D camera until deploy, lamps use billboards, and low cover never fades", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  try {
    const { app, platform } = game;
    const cameras = app.presentation.query(Camera3D);
    const billboards = app.presentation.query(Billboard3D);
    const roofs = app.presentation.query(Model3D, Cutaway3D);
    const mainActive = () => {
      let active = false;
      cameras.each((id, cam) => {
        if (!app.presentation.has(id, RenderTarget2D) && cam.active) active = true;
      });
      return active;
    };
    game.frame(2);
    expect(mainActive()).toBe(false);
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.frame(2);
    platform.input.emit({ type: "keyup", code: "Enter" });
    expect(mainActive()).toBe(true);
    // Three streetlamp halos and the relay beacon.
    expect(billboards.count()).toBeGreaterThanOrEqual(4);
    // Walk north near low cover (crate1 at (-3, 10), barricade1 at (1.5, 12.4)) and verify no non-foreground model fades.
    platform.input.emit({ type: "keydown", code: "KeyW" });
    game.frame(30);
    platform.input.emit({ type: "keyup", code: "KeyW" });
    expect(roofs.count()).toBeGreaterThan(0);
    roofs.each((_, model) => expect(model.layer).toBe(foregroundLayer));
  } finally {
    await game.close();
  }
}, 15_000);

test("recorded v5 spatial pointer rays drive Frostline gun and grenade aiming across camera rotation and replay identically without device input", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: true,
  });
  try {
    const { app, platform } = game;
    const player = relayEntity(app.world, "player");
    const hero = () => app.world.get(player, Soldier);
    const key = (code: string, down = true) =>
      platform.input.emit({ type: down ? "keydown" : "keyup", code });
    const move = (x: number, y: number) =>
      platform.input.emit({ type: "pointermove", pointerType: "mouse", id: 1, x, y, buttons: 0 });

    key("Enter");
    game.frame(2);
    key("Enter", false);
    expect(app.get(Render).displayedViews.length).toBeGreaterThan(0);

    // Gun pointer aim to the right of screen -> positive aimX
    move(900, 360);
    game.frame(4);
    expect(hero().pointerAim).toBe(true);
    expect(hero().aimX).toBeGreaterThan(0.95);

    // Switch to grenade and aim far south-east -> updates aim and throwRange in metres
    key("Digit4");
    game.frame(2);
    key("Digit4", false);
    move(820, 520);
    game.frame(4);
    expect(hero().weapon).toBe("grenade");
    expect(hero().throwRange).toBeGreaterThan(2.5);
    expect(hero().throwRange).toBeLessThanOrEqual(12);
    const rangeBeforeRotate = hero().throwRange;

    // Rotate camera and aim to a new screen point
    key("KeyE");
    game.frame();
    key("KeyE", false);
    game.frame(20);
    move(380, 220);
    game.frame(6);
    expect(hero().aimX).not.toBeCloseTo(1, 2);
    expect(rangeBeforeRotate).toBeGreaterThan(2.5);

    const bytes = game.recording();
    const expectedHash = game.stateHash;
    const expectedSoldier = hero();

    // Replay the recorded v5 input stream headlessly without any live device events or frames!
    const recording = recordingFromBytes(bytes);
    const replayGame = await createTestGame(import.meta.dir, {
      scene: "scenes/relay.scene",
      seed: recording.seed,
      record: false,
      configure: (options, start) =>
        Effect.map(configure(options, start), (b) => b.use(replayPlugin)),
    });
    try {
      const replayPlayer = new ReplayPlayer(replayGame.app, recording, {
        inputs,
        contentHash: recording.contentHash,
        codeHash: recording.codeHash,
      });
      try {
        expect(replayPlayer.run({ stopAtDivergence: true })).toBeNull();
        expect(replayPlayer.position).toBe(game.stepIndex);
        expect(replayGame.stateHash).toBe(expectedHash);
        expect(
          replayGame.app.world.get(relayEntity(replayGame.app.world, "player"), Soldier),
        ).toEqual(expectedSoldier);
      } finally {
        replayPlayer.dispose();
      }
    } finally {
      await replayGame.close();
    }
  } finally {
    await game.close();
  }
}, 15_000);
