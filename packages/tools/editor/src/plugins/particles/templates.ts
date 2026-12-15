import type { ParticleEffectDef } from "@takten/particles";

import type { Template } from "../../client/api";
import { t } from "../../client/messages";

const EMPTY_EFFECT: ParticleEffectDef = {
  max: 100,
  lifetime: [0.5, 1],
  speed: [40, 120],
  spread: Math.PI,
  scale: 8,
};

/** Crisp white-gold sparks arcing with short tapered trails. Max alive: 28 (budget 32). */
const SPARKS: ParticleEffectDef = {
  max: 32,
  lifetime: [0.28, 0.62],
  duration: 0.9,
  loop: true,
  bursts: [{ at: 0, count: 28 }],
  priority: "impact",
  shape: { kind: "circle", radius: 3 },
  direction: -1.5708,
  spread: 1.55,
  speed: [130, 340],
  gravity: [0, 560],
  damping: 120,
  faceVelocity: true,
  scale: {
    min: 1.8,
    max: 2.8,
    curve: [
      { t: 0, v: 1 },
      { t: 0.65, v: 0.75 },
      { t: 1, v: 0 },
    ],
  },
  scaleX: 2.2,
  scaleY: 0.45,
  alpha: {
    min: 0.9,
    max: 1,
    curve: [
      { t: 0, v: 1 },
      { t: 0.72, v: 0.9 },
      { t: 1, v: 0 },
    ],
  },
  color: [
    { t: 0, color: "#fff7c2" },
    { t: 0.25, color: "#ffb426" },
    { t: 0.68, color: "#e0460b" },
    { t: 1, color: "#4a1204" },
  ],
  trail: {
    seconds: 0.09,
    width: 2.2,
    points: 6,
    color: [
      { t: 0, color: "#ffe98a" },
      { t: 1, color: "#d4380a00" },
    ],
  },
};

/** Wispy rising smoke tendrils curling through turbulence and expanding gently. Max alive: 51 (budget 56). */
const SMOKE: ParticleEffectDef = {
  max: 56,
  lifetime: [1.4, 2.3],
  rate: 22,
  prewarm: 2.3,
  priority: "secondary",
  shape: { kind: "circle", radius: 10 },
  direction: -1.5708,
  spread: 0.52,
  speed: [26, 48],
  gravity: [12, -18],
  radial: 12,
  damping: 10,
  turbulence: { strength: 42, size: 54, drift: [16, -24] },
  faceVelocity: true,
  scale: {
    min: 1.4,
    max: 2.4,
    curve: [
      { t: 0, v: 0.3 },
      { t: 0.3, v: 1 },
      { t: 1, v: 0 },
    ],
  },
  scaleX: 1.4,
  scaleY: 0.6,
  alpha: {
    min: 0.36,
    max: 0.56,
    curve: [
      { t: 0, v: 0 },
      { t: 0.16, v: 1 },
      { t: 0.68, v: 0.65 },
      { t: 1, v: 0 },
    ],
  },
  color: [
    { t: 0, color: "#aeb8c4" },
    { t: 0.55, color: "#8f9aa7" },
    { t: 1, color: "#727c88" },
  ],
  startColor: [
    { t: 0, color: "#e6ecf4" },
    { t: 1, color: "#9aa4b0" },
  ],
  trail: {
    seconds: 0.72,
    width: 10,
    points: 12,
    widthCurve: [
      { t: 0, v: 0.06 },
      { t: 0.25, v: 0.85 },
      { t: 0.55, v: 1 },
      { t: 1, v: 0 },
    ],
    color: [
      { t: 0, color: "#ffffffc8" },
      { t: 0.5, color: "#f0f4f888" },
      { t: 1, color: "#e0e6ee00" },
    ],
  },
};

/** Ambient sunlit dust motes drifting lazily across an air volume. Max alive: 47 (budget 50). */
const DUST: ParticleEffectDef = {
  max: 50,
  lifetime: [2.4, 3.8],
  rate: 12,
  prewarm: 3.5,
  priority: "ambient",
  shape: { kind: "rect", width: 240, height: 130 },
  direction: 0,
  spread: Math.PI,
  speed: [5, 16],
  gravity: [5, 3],
  turbulence: { strength: 18, size: 75, drift: [12, 3] },
  rotation: [0, 6.283],
  spin: [-0.5, 0.5],
  scale: {
    min: 1.6,
    max: 3.6,
    curve: [
      { t: 0, v: 0.25 },
      { t: 0.45, v: 1 },
      { t: 1, v: 0.2 },
    ],
  },
  scaleX: [0.8, 1.3],
  scaleY: [0.7, 1.1],
  alpha: {
    min: 0.45,
    max: 0.85,
    curve: [
      { t: 0, v: 0 },
      { t: 0.25, v: 1 },
      { t: 0.72, v: 0.85 },
      { t: 1, v: 0 },
    ],
  },
  color: [
    { t: 0, color: "#edd08a" },
    { t: 1, color: "#b89652" },
  ],
  startColor: [
    { t: 0, color: "#fff4d4" },
    { t: 1, color: "#a68344" },
  ],
};

/** Lively tapering flame tongues narrowing upward with pointed flickering trails. Max alive: 51 (budget 56). */
const FIRE: ParticleEffectDef = {
  max: 56,
  lifetime: [0.36, 0.6],
  rate: 84,
  prewarm: 0.8,
  priority: "secondary",
  shape: { kind: "circle", radius: 10 },
  direction: -1.5708,
  spread: 0.28,
  speed: [55, 110],
  gravity: [0, -175],
  radial: -36,
  damping: 34,
  turbulence: { strength: 48, size: 38, drift: [0, -95] },
  faceVelocity: true,
  scale: {
    min: 1.8,
    max: 3.5,
    curve: [
      { t: 0, v: 0.45 },
      { t: 0.2, v: 1 },
      { t: 0.65, v: 0.55 },
      { t: 1, v: 0 },
    ],
  },
  scaleX: 1.6,
  scaleY: 0.5,
  alpha: {
    min: 0.75,
    max: 0.96,
    curve: [
      { t: 0, v: 0.25 },
      { t: 0.12, v: 1 },
      { t: 0.68, v: 0.78 },
      { t: 1, v: 0 },
    ],
  },
  color: [
    { t: 0, color: "#fff5a8" },
    { t: 0.26, color: "#ffa224" },
    { t: 0.6, color: "#e63c10" },
    { t: 1, color: "#661408" },
  ],
  startColor: [
    { t: 0, color: "#ffffff" },
    { t: 1, color: "#ffd280" },
  ],
  hue: [-0.025, 0.025],
  trail: {
    seconds: 0.19,
    width: 8,
    points: 8,
    widthCurve: [
      { t: 0, v: 0.08 },
      { t: 0.2, v: 1 },
      { t: 0.6, v: 0.62 },
      { t: 1, v: 0 },
    ],
    color: [
      { t: 0, color: "#fff49e" },
      { t: 0.35, color: "#ff8c1ae0" },
      { t: 0.72, color: "#d92b0c99" },
      { t: 1, color: "#5c100600" },
    ],
  },
};

/** Slanted raindrops with layered depth falling cleanly across a wide line. Max alive: 61 (budget 64). */
const RAIN: ParticleEffectDef = {
  max: 64,
  lifetime: [0.45, 0.72],
  rate: 84,
  prewarm: 0.9,
  priority: "ambient",
  shape: { kind: "line", points: [-190, -140, 190, -140] },
  direction: 1.72,
  spread: 0.03,
  speed: [340, 490],
  gravity: [0, 220],
  faceVelocity: true,
  scale: [1.6, 2.5],
  scaleX: 9.5,
  scaleY: 0.45,
  alpha: {
    min: 0.42,
    max: 0.86,
    curve: [
      { t: 0, v: 0 },
      { t: 0.1, v: 1 },
      { t: 0.86, v: 0.85 },
      { t: 1, v: 0 },
    ],
  },
  color: [
    { t: 0, color: "#84b8e6" },
    { t: 1, color: "#4f80ad" },
  ],
  startColor: [
    { t: 0, color: "#c4e2fc" },
    { t: 1, color: "#4e7ead" },
  ],
};

export interface ParticleStarter {
  readonly id: "sparks" | "smoke" | "dust" | "fire" | "rain" | "empty";
  readonly title: string;
  readonly effect: ParticleEffectDef;
}

/** Starter effects shown when creating a new particle file. */
export const PARTICLE_STARTERS: readonly ParticleStarter[] = [
  { id: "sparks", title: t.particles.templates.sparks, effect: SPARKS },
  { id: "smoke", title: t.particles.templates.smoke, effect: SMOKE },
  { id: "dust", title: t.particles.templates.dust, effect: DUST },
  { id: "fire", title: t.particles.templates.fire, effect: FIRE },
  { id: "rain", title: t.particles.templates.rain, effect: RAIN },
  { id: "empty", title: t.files.empty, effect: EMPTY_EFFECT },
];

export const PARTICLE_TEMPLATES: readonly Template[] = PARTICLE_STARTERS.map(
  ({ title, effect }) => ({
    title,
    document: effect as never,
  }),
);
