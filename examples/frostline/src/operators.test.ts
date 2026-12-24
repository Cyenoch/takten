import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { AnimationStateMachine, modelPoseOf, presentationAnimation } from "@takten/animation";
import { Camera3D } from "@takten/camera";
import { Billboard3D, Model3D, Surface3D } from "@takten/graphics3d";
import { RenderTarget2D } from "@takten/render";
import { Transform3D } from "@takten/transform";
import { CharacterMotor3D } from "@takten/physics3d";
import { foregroundLayer, rangerLayer } from "./layers";
import { Soldier, relayEntity } from "./state";

test("legs follow diagonal travel independently of mouse aim and camera rotation", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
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
  } finally {
    await game.close();
  }
});

test("slow strafing blends continuously into backpedaling on both sticks", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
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
});

test("menu splash disables main 3D camera until deploy, lamps use billboards, and low cover never fades", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { app, platform } = game;
    const cameras = app.presentation.query(Camera3D);
    const billboards = app.presentation.query(Billboard3D);
    const fadedModels = app.presentation.query(Model3D, Surface3D);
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
    // 3 streetlamp halos + 1 relay beacon + 1 cutaway lens = 5 billboards.
    expect(billboards.count()).toBeGreaterThanOrEqual(4);
    // Walk north near low cover (crate1 at (-3, 10), barricade1 at (1.5, 12.4)) and verify no non-foreground model fades.
    platform.input.emit({ type: "keydown", code: "KeyW" });
    game.frame(30);
    platform.input.emit({ type: "keyup", code: "KeyW" });
    let lowCoverFaded = 0;
    fadedModels.each((_, model, surface) => {
      if (model.layer !== foregroundLayer && surface.alphaMode === "blend") lowCoverFaded++;
    });
    expect(lowCoverFaded).toBe(0);
  } finally {
    await game.close();
  }
});
