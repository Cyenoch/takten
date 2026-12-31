import type { Effect3DRecipe, ParticleEffectsInput } from "@takten/particles";

export const particleEffects = {
  sparks: {
    priority: "impact",
    loop: false,
    max: 1800,
    lifetime: [0.54, 0.98],
    bursts: [{ at: 0, count: 36 }],
    spread: Math.PI,
    speed: [100, 352],
    gravity: [0, 216],
    faceVelocity: true,
    scaleX: [4, 14],
    scaleY: [1, 3],
    blend: "add",
    color: [
      { t: 0, color: "#fff9cd" },
      { t: 0.38, color: "#ffb135" },
      { t: 1, color: "#fa572000" },
    ],
  },
  ribbon: {
    priority: "secondary",
    loop: false,
    max: 3,
    lifetime: 0.78,
    bursts: [{ at: 0, count: 3 }],
    direction: -Math.PI / 2,
    spread: 1.3,
    speed: [245, 356],
    gravity: [0, 695],
    scale: 4,
    trail: { seconds: 0.28, width: 7, points: 14 },
    color: [
      { t: 0, color: "#ffffff" },
      { t: 0.6, color: "#64ffeb" },
      { t: 1, color: "#2c9fff00" },
    ],
    blend: "add",
  },
} as const satisfies ParticleEffectsInput;

/** Both banks fire the same floating embers, so one run can cover the channel. */
export const embers = {
  space: "spatial",
  seed: 17,
  maximum: 25,
  spawn: { kind: "burst", count: 25 },
  shape: { kind: "cone", direction: { x: 0, y: 1, z: 0 }, halfAngle: 1.25 },
  lifetime: [0.85, 1.25],
  speed: [1.4, 3.8],
  gravity: { x: 0, y: -3.8, z: 0 },
  drag: 0.6,
  ground: { kind: "none" },
  size: [
    [0, 0.06],
    [0.14, 0.13],
    [1, 0.02],
  ],
  opacity: [
    [0, 1],
    [0.42, 1],
    [1, 0],
  ],
  tint: 0xffffff,
  priority: "impact",
  outputs: [{ kind: "billboard", texture: "gate.png", blend: "add" }],
} as const satisfies Effect3DRecipe;
