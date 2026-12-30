import type { Plugin } from "@takten/core";
import { defineTag, defineBinaryResource, bool, u16, u32, With } from "@takten/ecs";
import { defineLayers } from "@takten/render";
import {
  button,
  vector,
  floatingJoystick,
  virtualButton,
  defineActions,
  LiveInput,
  readInput,
} from "@takten/input";
import { CharacterMotor2D, CharacterController2D, driveMotor2D } from "@takten/physics2d";
import { Transform2D } from "@takten/transform";
import { Sprite } from "@takten/sprite";
import { UiApi, Text, poll, Box, useUi } from "@takten/ui";
import { TouchControls } from "@takten/ui-kit";

export const layers = defineLayers("sky", "ground", "actors", { name: "ui", space: "screen" });
export const names = { layer: layers.defs.map((l) => l.name), physics: ["solid"] };
export const actions = defineActions({
  move: vector({
    left: ["KeyA", "ArrowLeft"],
    right: ["KeyD", "ArrowRight"],
    joystick: floatingJoystick(),
    gamepadStick: "left",
  }),
  jump: button({
    keys: ["Space", "ArrowUp"],
    gamepadButtons: [0],
    touch: virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -58, y: -66 }, radius: 38 }),
  }),
  strike: button({
    keys: ["KeyJ"],
    gamepadButtons: [2],
    touch: virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -146, y: -55 }, radius: 32 }),
  }),
  restart: button({ keys: ["KeyR"], gamepadButtons: [9] }),
});
const LIFT_TOP = 54;
const Lift = defineTag("Lift");
const Wasp = defineTag("Wasp");
const Checkpoint = defineTag("Checkpoint");
const Slash = defineTag("Slash");
const Exit = defineTag("Exit");
export const gameComponents = [
  [Lift, {}],
  [Wasp, {}],
  [Checkpoint, {}],
  [Slash, {}],
  [Exit, {}],
] as const;
export const Run = defineBinaryResource("Run", {
  ticks: u32(),
  falls: u16(),
  checkpoint: bool(),
  won: bool(),
  defeated: bool(),
  swing: u16(),
});

export const game: Plugin = {
  name: "cloudstep",
  build(b) {
    b.component(Lift, Wasp, Checkpoint, Slash, Exit).resource(Run);
    b.system("update", "courier.run", (app) => {
      const { world } = app;
      const inputs = readInput(app, actions);
      const heroes = world.query(Transform2D, Sprite, CharacterMotor2D, CharacterController2D);
      const [pos, face, motor, controller] = heroes.cursors;
      const lifts = world.query(Transform2D, With(Lift));
      const [lift] = lifts.cursors;
      const wasps = world.query(Transform2D, Sprite, With(Wasp));
      const [enemy, wasp] = wasps.cursors;
      const cuts = world.query(Transform2D, Sprite, With(Slash));
      const [cut, blade] = cuts.cursors;
      const flags = world.query(With(Checkpoint));
      const gates = world.query(With(Exit));
      const motion = { x: 0, y: 0 };
      return () => {
        if (!heroes.count() || !lifts.count() || !wasps.count() || !cuts.count()) return;
        const hero = heroes.seek(0);
        lifts.seek(0);
        wasps.seek(0);
        cuts.seek(0);
        const flag = flags.first();
        const finish = gates.first();
        const run = world.resource(Run);
        const startOver = inputs.justPressed("restart") || (run.won && inputs.justPressed("jump"));
        const postX = world.getField(flag, Transform2D, "x");
        if (
          startOver ||
          pos.y > 198 ||
          (!run.defeated && Math.abs(pos.x - enemy.x) < 10 && Math.abs(pos.y - enemy.y) < 11)
        ) {
          if (startOver) {
            run.checkpoint = false;
            run.falls = 0;
            run.won = false;
            run.ticks = 0;
          } else run.falls++;
          run.swing = 0;
          pos.x = run.checkpoint ? postX : 30;
          pos.y = run.checkpoint ? world.getField(flag, Transform2D, "y") - 2 : 146;
          controller.vx = controller.vy = 0;
          controller.grounded = false;
          motor.grace = motor.buffered = 0;
          run.defeated = false;
        }
        if (run.won) return;
        const axis = inputs.vector("move", motion).x;
        if (axis || inputs.pressed("jump") || inputs.pressed("strike") || run.ticks) run.ticks++;
        lift.y = LIFT_TOP + Math.abs(80 - (run.ticks % 160));
        if (axis) face.flipX = axis < 0;
        if (run.swing) run.swing--;
        if (!run.swing && inputs.pressed("strike")) run.swing = 18;
        blade.visible = run.swing > 7;
        blade.flipX = face.flipX;
        cut.x = pos.x + (face.flipX ? -13 : 13);
        cut.y = pos.y;
        if (run.swing > 7 && Math.abs(cut.x - enemy.x) < 16 && Math.abs(cut.y - enemy.y) < 16)
          run.defeated = true;
        wasp.visible = !run.defeated;
        if (controller.grounded && Math.abs(pos.x - postX) < 12) run.checkpoint = true;
        if (
          run.defeated &&
          controller.grounded &&
          Math.abs(pos.x - world.getField(finish, Transform2D, "x")) < 13
        ) {
          run.won = true;
          blade.visible = false;
        }
        pos.scaleY = motor.landed ? 0.78 : controller.grounded ? 1 : 1.1;
        driveMotor2D(world, hero, motor.generation, {
          x: run.won ? 0 : axis * 132,
          y: 0,
          jump: !startOver && inputs.pressed("jump"),
        });
      };
    });
    b.startup((app) => {
      app.get(UiApi).mount(() => {
        const ui = useUi();
        const label = poll(() => {
          const r = app.world.resource(Run);
          if (r.won) return "Gate open  ·  Jump to replay";
          if (!r.ticks)
            return ui.viewport().width < 450
              ? "CLOUDSTEP   ·   Drag to move"
              : "CLOUDSTEP    A / D   move     Space   jump     J   slash";
          if (!r.checkpoint) return "Reach the blue flag  ·  Falls " + r.falls;
          return (
            (r.defeated ? "Ride the lift to the gate" : "Slash the hornet") +
            "  ·  Falls " +
            r.falls
          );
        });
        return [
          Box(
            {
              position: "absolute",
              top: 12,
              left: 12,
              radius: 14,
              paddingX: 14,
              paddingY: 8,
              background: "#241c46dc",
            },
            Text(label, { fontSize: 15, color: "#fff7d9" }),
          ),
          TouchControls({
            input: app.get(LiveInput),
            content: { jump: () => Text("Jump"), strike: () => Text("Slash") },
          }),
        ];
      });
    });
  },
};
