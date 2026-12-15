import { defineEffect } from "@takten/particles";

/** Particles are white squares, stretched along their way. Moving them 15 times per second looks hand-drawn. */
const FPS = 15;

/** Fly in the direction of the blow. */
export const hitSparks = defineEffect({
  max: 26,
  lifetime: [0.18, 0.42],
  loop: false,
  fps: FPS,
  priority: "impact",
  bursts: [{ at: 0, count: 26 }],
  spread: 1.1,
  speed: [140, 420],
  damping: 500,
  faceVelocity: true,
  scaleX: [6, 18],
  scaleY: 3,
  scale: {
    min: 1,
    curve: [
      { t: 0, v: 1 },
      { t: 1, v: 0 },
    ],
  },
});

export const clashSparks = defineEffect({
  max: 12,
  lifetime: [0.1, 0.24],
  loop: false,
  fps: FPS,
  bursts: [{ at: 0, count: 12 }],
  spread: Math.PI,
  speed: [80, 260],
  damping: 400,
  faceVelocity: true,
  scaleX: [4, 10],
  scaleY: 2,
  scale: {
    min: 1,
    curve: [
      { t: 0, v: 1 },
      { t: 1, v: 0 },
    ],
  },
  color: [{ t: 0, color: "#fff2c8" }],
});

export const winBurst = defineEffect({
  max: 60,
  lifetime: [0.6, 1.2],
  loop: false,
  fps: FPS,
  priority: "impact",
  bursts: [
    { at: 0, count: 30 },
    { at: 0.18, count: 30 },
  ],
  spread: Math.PI,
  speed: [80, 300],
  damping: 180,
  faceVelocity: true,
  scaleX: [5, 12],
  scaleY: 4,
  scale: {
    min: 1,
    curve: [
      { t: 0, v: 1 },
      { t: 1, v: 0 },
    ],
  },
});
