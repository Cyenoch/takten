import type { App, Plugin } from "@takten/core";
import { Read, type EntityId } from "@takten/ecs";
import { readInput } from "@takten/input";
import { detCos, detSin } from "@takten/math";
import { controls } from "../input";
import { recordedAim } from "./aim";
import { Intent, buttons, OperatorView } from "./control";
import { Match, Member } from "./match";
import { orderLayout, orders, type Order } from "./orders";
import { localLaunch, replayMatch } from "./play";

export function playerInput(app: App) {
  const input = readInput(app, controls);
  const { world } = app;
  return (actor: EntityId, order: Order) => {
    let levels = 0;
    for (const key of ["jump", "sprint", "crouch", "detach", "ads", "reload"] as const)
      if (input.pressed(key) || input.justPressed(key)) levels |= buttons[key];
    if (input.pressed("take") || input.justPressed("take")) levels |= buttons.interact;
    if (input.pressed("fire") || input.justPressed("fire")) levels |= buttons.fire;
    if (input.pressed("grenade")) levels |= buttons.throw;
    let heading = world.getField(actor, OperatorView, "heading");
    if (!order.paused) {
      heading += (Number(input.pressed("turnLeft")) - Number(input.pressed("turnRight"))) * 0.035;
      world.setField(actor, OperatorView, "heading", heading);
    }
    const c = detCos(heading),
      s = detSin(heading);
    const move = input.vector("move"),
      pad = input.vector("aim"),
      touch = input.vector("touchAim");
    const stick = order.captured ? { x: 0, y: 0 } : touch.x || touch.y ? touch : pad;
    const pointer = input.pointer;
    const sample = recordedAim(
      pointer,
      {
        x: 0,
        y: 0,
        width: pointer.canvasWidth,
        height: pointer.canvasHeight,
      },
      order.captured ? "captured" : "play",
    );
    const ray = sample && "origin" in sample && !stick.x && !stick.y ? sample : undefined;
    const { menu: _, paused, ...intent } = order;
    if (!order.captured) {
      if (input.justPressed("primary") || input.justPressed("secondary")) {
        intent.request = "draw";
        intent.to = Number(input.justPressed("secondary"));
      }
      if (input.justPressed("holster")) intent.request = "holster";
      if (input.justPressed("pause")) levels |= buttons.cancel;
    }
    return {
      ...intent,
      levels: paused
        ? 0
        : order.captured
          ? levels & (buttons.sprint | buttons.crouch | buttons.jump)
          : levels,
      moveX: paused ? 0 : Math.round((c * move.x + s * move.y) * 32767),
      moveZ: paused ? 0 : Math.round((-s * move.x + c * move.y) * 32767),
      pitch: !paused && input.pressed("dive") ? 32767 : 0,
      aim: ray ? ("ray" as const) : stick.x || stick.y ? ("direction" as const) : ("none" as const),
      originX: ray?.origin.x ?? 0,
      originY: ray?.origin.y ?? 0,
      originZ: ray?.origin.z ?? 0,
      dirX: ray?.direction.x ?? c * stick.x + s * stick.y,
      dirY: ray?.direction.y ?? 0,
      dirZ: ray?.direction.z ?? -s * stick.x + c * stick.y,
      pointerX: ray?.x ?? 0,
      pointerY: ray?.y ?? 0,
      edge: ray?.edge ?? 0,
    };
  };
}
export const localPlayer: Plugin = {
  name: "royale.local",
  build(b) {
    b.system("input", "royale.local", (app) => {
      const { world } = app,
        matches = world.query(Read(Match));
      const read = playerInput(app),
        input = readInput(app, controls);
      return () => {
        const match = matches.first();
        if (!match) return;
        const order = orderLayout.decode(orders.bytes(world));
        if (order.kind !== "ok") throw Error("Invalid recorded order: " + order.field);
        const { menu } = order.value;
        const { phase, roster } = world.get(match, Match);
        if (menu === "again" || menu === "lobby") return replayMatch(world, menu === "lobby");
        if (phase === "selecting") {
          if (menu === "none" && !input.justPressed("begin")) return;
          world.setField(match, Match, "phase", "loading");
          localLaunch(app, match, menu === "none" ? "solo" : menu);
        }
        const actor = roster[0]!;
        if (world.getField(actor, Member, "controller") === "human")
          world.set(actor, Intent, read(actor, order.value));
      };
    });
  },
};
