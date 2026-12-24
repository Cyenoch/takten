import { bool, defineComponent, eid, enumField, f32, f64, i16, u8, u16, u32 } from "@takten/ecs";
import { button } from "@takten/input";
import { actorStorage } from "./match";

// Device bindings resolve to levels before recording. Space launches aboard the carrier.
export const buttons = {
  fire: 1,
  ads: 2,
  sprint: 4,
  crouch: 8,
  jump: 16,
  interact: 32,
  reload: 64,
  detach: 128,
  throw: 256,
  heal: 512,
  cancel: 1024,
} as const;
export const bindings = {
  sprint: button({ keys: ["ShiftLeft", "ShiftRight"] }),
  crouch: button({ keys: ["KeyC", "ControlLeft", "ControlRight"] }),
  jump: button({ keys: ["Space"] }),
  detach: button({ keys: ["KeyG"] }),
  ads: button({ pointerButtons: ["secondary"] }),
  fire: button({ pointerButtons: ["primary"] }),
  interact: button({ keys: ["KeyF"] }),
} as const;

/** Resolved intent only. The transport owns sequence and displayed time. */
export const Intent = defineComponent(
  "RoyaleIntent",
  {
    moveX: i16(),
    moveZ: i16(),
    pitch: i16(),
    levels: u16(),
    zoom: u8(),
    captured: bool(),
    toggle: bool(),
    pointerX: f32(),
    pointerY: f32(),
    edge: f32(),
    aim: enumField(["none", "ray", "direction"]),
    originX: f32(),
    originY: f32(),
    originZ: f32(),
    dirX: f32(),
    dirY: f32(),
    dirZ: f32(),
    pointerTravel: f32(),
    request: enumField([
      "none",
      "draw",
      "holster",
      "use",
      "pickup",
      "drop",
      "split",
      "swap",
      "fit",
      "remove",
      "inspect",
      "exchange",
      "mode",
    ]),
    source: u32(),
    destination: u32(),
    sourceRevision: u32(),
    destinationRevision: u32(),
    from: u8(),
    to: u8(),
    quantity: u8(),
    overflow: bool(),
  },
  actorStorage,
);

export const surfaceIds = ["snow", "ice", "hard"] as const;

/** The static motor owns achieved velocity, support, capsule height and jump windows. */
export const Motion = defineComponent(
  "RoyaleMotion",
  {
    phase: enumField([
      "aboard",
      "descending",
      "braking",
      "touchdown",
      "walking",
      "sprinting",
      "crouching",
      "sliding",
      "jumping",
      "slide_jump",
      "vaulting",
      "falling",
      "crawling",
    ]),
    since: u32(),
    // World rotation around +Y. Forward is (-sin(yaw), 0, -cos(yaw)).
    yaw: f64(),
    bank: f64(),
    surface: enumField(surfaceIds),
    pitch: i16(),
    follow: eid(),
    launchedAt: u32(),
    flareX: f64(),
    flareY: f64(),
    flareZ: f64(),
    landedAt: u32(),
    tangentSpeed: f64(),
    stride: f64(),
    travelX: f64(),
    travelZ: f64(),
    boostReadyAt: u32(),
    vault: eid(),
  },
  actorStorage,
);

export const OperatorView = defineComponent(
  "RoyaleOperator",
  {
    sightHeight: f32(24),
    cone: f32(120),
    reach: f32(24),
    spread: f32(),
    toggle: bool(),
    sequence: u32(),
    wireGeneration: u32(),
    viewTick: u32(),
    viewFraction: u8(),
    heading: f64(),
  },
  actorStorage,
);

export const Action = defineComponent(
  "RoyaleAction",
  {
    kind: enumField(["idle", "reloading", "using", "throwing", "reviving", "recovering"]),
    sequence: u32(),
    generation: u32(),
    target: eid(),
    targetLife: u32(),
    itemSlot: u8(),
    start: u32(),
    completeAt: u32(),
    previousLevels: u16(),
    suppressedLevels: u16(),
    weaponReadyAt: u32(),
    bufferedGun: eid(),
    bufferedSequence: u32(),
  },
  actorStorage,
);

export const retention = { steps: 13, distance: 0.45, travel: 0.015 } as const;
export const hitZones = [
  "head",
  "torso",
  "left_arm",
  "right_arm",
  "left_leg",
  "right_leg",
] as const;
export const Aim = defineComponent(
  "RoyaleAim",
  {
    ads: bool(),
    blend: f32(),
    zoom: u8(1),
    // Raw logical pointer and the central muzzle endpoint have different coordinate spaces.
    pointerX: f32(),
    pointerY: f32(),
    endX: f64(),
    endY: f64(),
    endZ: f64(),
    target: u32(),
    life: u32(),
    segment: u32(),
    zone: enumField(hitZones),
    offsetX: f32(),
    offsetY: f32(),
    offsetZ: f32(),
    contactStep: u32(),
    contactX: f32(),
    contactY: f32(),
    travel: f32(),
  },
  actorStorage,
);
