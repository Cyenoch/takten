import { attachments } from "@project/tables";
import type { App, Plugin } from "@takten/core";
import { Read, type EntityId, type World } from "@takten/ecs";
import { readInput } from "@takten/input";
import { detCos, detHypot, detSin, v2, wrapAngle } from "@takten/math";
import { Tables } from "@takten/tables";
import { controls } from "../input";
import { adsFovFromSight } from "./ads";
import { Aim, Intent, Motion, buttons, OperatorView } from "./control";
import { Inventory, Weapon } from "./items";
import { Match, Member } from "./match";
import { orderLayout, orders, type Order } from "./orders";
import { localLaunch, replayMatch } from "./play";

export const MIN_AIM_PITCH = -0.65;
export const MAX_AIM_PITCH = 0.8;
export const DEFAULT_MOUSE_SENSITIVITY = 1.0;
export const MIN_MOUSE_SENSITIVITY = 0.3;
export const MAX_MOUSE_SENSITIVITY = 2.5;
export const BASE_MOUSE_SENS_RAD_PER_PX = 0.00075;
const STICK_YAW_RAD_PER_STEP = 0.045;
const STICK_PITCH_RAD_PER_STEP = 0.032;
const BASE_HALF_TAN = detSin(Math.PI / 6) / detCos(Math.PI / 6);

let mouseSensitivity = DEFAULT_MOUSE_SENSITIVITY;

export function getMouseSensitivity(): number {
  return mouseSensitivity;
}

export function setMouseSensitivity(scale: number): number {
  mouseSensitivity = Number.isFinite(scale)
    ? v2.clamp(scale, MIN_MOUSE_SENSITIVITY, MAX_MOUSE_SENSITIVITY)
    : DEFAULT_MOUSE_SENSITIVITY;
  return mouseSensitivity;
}

/** True focal-length ADS sensitivity ratio relative to 60 deg hipfire FOV. */
export function adsMouseSensitivityScale(sightHeight: number): number {
  const halfRad = (adsFovFromSight(sightHeight) * Math.PI) / 360;
  return detSin(halfRad) / Math.max(1e-4, detCos(halfRad)) / BASE_HALF_TAN;
}

interface LiveLookState {
  actor: EntityId;
  offsetYaw: number;
  offsetPitch: number;
}

const liveLookByWorld = new WeakMap<World, LiveLookState>();

export function addLiveLookDelta(
  world: World,
  actor: EntityId,
  dx: number,
  dy: number,
  sightHeight: number,
): void {
  if (!dx && !dy) return;
  const sens =
    BASE_MOUSE_SENS_RAD_PER_PX * mouseSensitivity * adsMouseSensitivityScale(sightHeight);
  let state = liveLookByWorld.get(world);
  if (!state || state.actor !== actor) {
    state = { actor, offsetYaw: 0, offsetPitch: 0 };
    liveLookByWorld.set(world, state);
  }
  state.offsetYaw = wrapAngle(state.offsetYaw - dx * sens);
  state.offsetPitch = v2.clamp(state.offsetPitch - dy * sens, -1.45, 1.45);
}

export function clearLiveLook(world: World): void {
  const state = liveLookByWorld.get(world);
  if (!state) return;
  state.offsetYaw = 0;
  state.offsetPitch = 0;
}

export function sampleLiveLook(
  world: World,
  actor: EntityId,
  heading: number,
  pitch: number,
): { readonly heading: number; readonly pitch: number } {
  const state = liveLookByWorld.get(world);
  if (!state || state.actor !== actor || (!state.offsetYaw && !state.offsetPitch)) {
    return { heading, pitch };
  }
  return {
    heading: wrapAngle(heading + state.offsetYaw),
    pitch: v2.clamp(pitch + state.offsetPitch, MIN_AIM_PITCH, MAX_AIM_PITCH),
  };
}

export function playerInput(app: App) {
  const input = readInput(app, controls);
  const { world } = app;
  const tables = app.tryGet(Tables);
  const hasAim = app.components.has(Aim.name);
  const hasInventory = app.components.has(Inventory.name);
  const hasWeapon = app.components.has(Weapon.name);
  const hasMotion = app.components.has(Motion.name);
  const lookDelta = { x: 0, y: 0 };
  return (actor: EntityId, order: Order) => {
    let levels = 0;
    for (const key of ["jump", "sprint", "crouch", "detach", "ads", "reload"] as const)
      if (input.pressed(key) || input.justPressed(key)) levels |= buttons[key];
    if (input.pressed("take") || input.justPressed("take")) levels |= buttons.interact;
    if (input.pressed("fire") || input.justPressed("fire")) levels |= buttons.fire;
    if (input.pressed("grenade") || input.justPressed("grenade")) levels |= buttons.throw;

    const view = world.get(actor, OperatorView);
    let heading = view.heading;
    let pitch = view.pitch;
    const pad = input.vector("aim");
    const touch = input.vector("touchAim");
    const stick = order.captured ? { x: 0, y: 0 } : touch.x || touch.y ? touch : pad;
    input.delta("look", lookDelta);
    clearLiveLook(world);

    if (!order.paused && !order.captured) {
      const fovScale = adsMouseSensitivityScale(view.sightHeight);
      const mouseSens = BASE_MOUSE_SENS_RAD_PER_PX * mouseSensitivity * fovScale;
      const stickSens = fovScale;
      if (lookDelta.x || lookDelta.y) {
        heading = wrapAngle(heading - lookDelta.x * mouseSens);
        pitch = v2.clamp(pitch - lookDelta.y * mouseSens, MIN_AIM_PITCH, MAX_AIM_PITCH);
      }
      if (stick.x || stick.y) {
        heading = wrapAngle(heading - stick.x * STICK_YAW_RAD_PER_STEP * stickSens);
        pitch = v2.clamp(
          pitch - stick.y * STICK_PITCH_RAD_PER_STEP * stickSens,
          MIN_AIM_PITCH,
          MAX_AIM_PITCH,
        );
      }
      if (heading !== view.heading) world.setField(actor, OperatorView, "heading", heading);
      if (pitch !== view.pitch) world.setField(actor, OperatorView, "pitch", pitch);
    }

    const c = detCos(heading),
      s = detSin(heading);
    const aimYaw = wrapAngle(heading + view.recoilYaw);
    const aimPitch = v2.clamp(pitch + view.recoilPitch, -0.75, 0.9);
    const cp = detCos(aimPitch);
    const dirX = -detSin(aimYaw) * cp;
    const dirY = detSin(aimPitch);
    const dirZ = -detCos(aimYaw) * cp;

    const move = input.vector("move");
    const lurch =
      order.paused || order.captured
        ? 0
        : Math.min(255, input.presses("lurch") || (input.justPressed("lurch") ? 1 : 0));
    let mx = move.x;
    let my = move.y;
    if (lurch > 0) {
      my = Math.max(-1, my - 1);
      const mag = detHypot(mx, my);
      if (mag > 1) {
        mx /= mag;
        my /= mag;
      }
    }
    const pointer = input.pointer;
    const { menu: _, paused, ...intent } = order;
    if (!order.captured) {
      if (input.justPressed("primary") || input.justPressed("secondary")) {
        intent.request = "draw";
        intent.to = Number(input.justPressed("secondary"));
      }
      if (input.justPressed("holster")) intent.request = "holster";
      if (input.justPressed("fireMode") && intent.request === "none") intent.request = "mode";
      if (input.justPressed("pause")) levels |= buttons.cancel;

      // Variable-optic magnification toggle (e.g. 4x <-> 8x) on Shift edge while ADSing.
      if (
        !paused &&
        input.justPressed("sprint") &&
        tables &&
        hasAim &&
        hasInventory &&
        hasWeapon &&
        world.has(actor, Aim) &&
        world.has(actor, Inventory) &&
        (world.getField(actor, Aim, "ads") || input.pressed("ads"))
      ) {
        const kit = world.get(actor, Inventory);
        const gunId =
          kit.active !== "holstered" ? kit.guns[kit.active === "primary" ? 0 : 1] : undefined;
        if (gunId && world.has(gunId, Weapon)) {
          const opticId = world.getField(gunId, Weapon, "optic");
          const optic =
            opticId && opticId !== "none" ? tables.tryGet(attachments, opticId) : undefined;
          if (optic && optic.maxZoom > optic.minZoom) {
            const currentZoom = world.getField(actor, Aim, "zoom") || optic.minZoom;
            intent.zoom = currentZoom === optic.maxZoom ? optic.minZoom : optic.maxZoom;
          }
        }
      }
    }

    const skydivePhase =
      hasMotion && world.has(actor, Motion) ? world.getField(actor, Motion, "phase") : undefined;
    let divePitch = 0;
    if (!paused) {
      if (input.pressed("dive")) {
        divePitch = 32767;
      } else if (skydivePhase === "descending" && !order.captured) {
        const forwardThrust = Math.max(0, -my);
        const lookDive = pitch < -0.06 ? v2.clamp((-pitch - 0.06) / 0.56, 0, 1) * forwardThrust : 0;
        const sprintAssist = input.pressed("sprint") && forwardThrust > 0.1 ? 0.35 : 0;
        divePitch = Math.round(v2.clamp(lookDive + sprintAssist, 0, 1) * 32767);
      }
    }

    const cx = pointer.canvasWidth * 0.5;
    const cy = pointer.canvasHeight * 0.5;
    return {
      ...intent,
      levels: paused
        ? 0
        : order.captured
          ? levels & (buttons.sprint | buttons.crouch | buttons.jump)
          : levels,
      lurch,
      moveX: paused ? 0 : Math.round((c * mx + s * my) * 32767),
      moveZ: paused ? 0 : Math.round((-s * mx + c * my) * 32767),
      pitch: divePitch,
      aim: "direction" as "none" | "ray" | "direction",
      originX: 0,
      originY: 0,
      originZ: 0,
      dirX,
      dirY,
      dirZ,
      pointerX: cx,
      pointerY: cy,
      edge: Math.min(pointer.canvasWidth, pointer.canvasHeight),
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
