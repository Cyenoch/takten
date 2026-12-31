import { findAssets, readerKind, type DataKind } from "@takten/commands";
import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import type { ParticleEffectsInput, ParticleEffectDef } from "./index";
import { readEffect } from "./effect";
import { ParticleEmitter3D, ParticleEmitter, SimParticles } from "./index";
import { checkedNames } from "./namedCurves";

export { readEffect } from "./effect";
export { checkedNames, noNames } from "./namedCurves";

export function particleRecipeEntries(
  input: ParticleEffectsInput,
): readonly [string, ParticleEffectDef][] {
  return Array.isArray(input) ? input.map((def) => [def.name, def]) : Object.entries(input);
}

/** Resolve names once for the whole authoring session, including folder moves and undo. */
export function particleKindFor(input?: ParticleEffectsInput): DataKind {
  const recipes = new Set(input && particleRecipeEntries(input).map(([name]) => name));
  return readerKind({
    suffix: ".particle.json",
    read: (r) => readEffect(r, checkedNames),
    assets: (data) =>
      findAssets(data, (path, text) => {
        if (path.at(-2) === "onDeath" && path.at(-1) === "effect") return !recipes.has(text);
        return /\.(?:curve|gradient)\.json$/.test(text) || path.at(-2) === "textures";
      }),
  });
}

export const particleKind = particleKindFor();

export function bindParticleRecipes(kinds: readonly DataKind[], input?: ParticleEffectsInput) {
  return kinds.map((kind) =>
    input && kind.suffix === particleKind.suffix ? particleKindFor(input) : kind,
  );
}

const state = { state: true } as const;
const effect = {
  asset: "particle",
  title: { "zh-CN": "粒子效果", en: "Particle effect" },
} as const;
const emitter = {
  emitting: { title: { "zh-CN": "发射" } },
  speed: { min: 0, step: 0.1, title: { "zh-CN": "播放速度", en: "Playback speed" } },
  amount: { min: 0, step: 0.1, title: { "zh-CN": "数量倍数", en: "Amount factor" } },
  tint: { color: true },
  alpha: { min: 0, max: 1, step: 0.01 },
  layer: { names: "layer" },
} as const;

export const authoring = defineBuiltinAuthoring({
  components: [
    [
      ParticleEmitter3D,
      {
        title: { en: "3D particle emitter", "zh-CN": "3D 粒子发射器" },
        fields: {
          effect: { title: { en: "Effect handle", "zh-CN": "效果标识" } },
          active: { title: { en: "Emitting", "zh-CN": "发射" } },
          seed: { title: { en: "Random seed", "zh-CN": "随机种子" } },
          rateScale: { min: 0, title: { en: "Emission rate multiplier", "zh-CN": "发射速率倍数" } },
          space: {
            title: { en: "Particle space", "zh-CN": "粒子空间" },
            enumTitles: {
              world: { en: "World", "zh-CN": "世界空间" },
              local: { en: "Local", "zh-CN": "局部空间" },
            },
          },
          clock: {
            title: { en: "Clock", "zh-CN": "时钟" },
            enumTitles: {
              scaled: { en: "Game time", "zh-CN": "游戏时间" },
              real: { en: "Real time", "zh-CN": "真实时间" },
            },
          },
        },
      },
    ],
    [
      ParticleEmitter,
      {
        title: { "zh-CN": "粒子发射器" },
        fields: {
          effect: { ...effect, inSteps: false },
          ...emitter,
          restart: { advanced: true, title: { "zh-CN": "重播计数", en: "Restart counter" } },
        },
      },
    ],
    [
      SimParticles,
      {
        title: { "zh-CN": "逻辑粒子", en: "Simulated particles" },
        fields: {
          effect: { ...effect, inSteps: true },
          ...emitter,
          time: { ...state, unit: "s", title: { "zh-CN": "周期内时间", en: "Time in the cycle" } },
          carry: { ...state, title: { "zh-CN": "不足 1 个的待发射数量" } },
          clock: { ...state, unit: "s", title: { "zh-CN": "已播放总时间" } },
          count: { ...state, title: { "zh-CN": "粒子数", en: "Living particles" } },
          started: { ...state, title: { "zh-CN": "已开始播放" } },
          x: { ...state, title: { "zh-CN": "各粒子位置 X" } },
          y: { ...state, title: { "zh-CN": "各粒子位置 Y" } },
          vx: { ...state, title: { "zh-CN": "各粒子速度 X" } },
          vy: { ...state, title: { "zh-CN": "各粒子速度 Y" } },
          rotation: { ...state, title: { "zh-CN": "各粒子旋转" } },
          age: { ...state, unit: "s", title: { "zh-CN": "各粒子已存在时间" } },
          life: { ...state, unit: "s", title: { "zh-CN": "各粒子寿命" } },
          seed: { ...state, title: { "zh-CN": "各粒子随机种子" } },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "particles/emitter",
      title: { "zh-CN": "粒子发射器" },
      category: "particles",
      components: [
        [Transform2D, {}],
        [ParticleEmitter, {}],
      ],
    }),
    definePreset({
      id: "particles/simulated",
      title: { "zh-CN": "逻辑粒子" },
      category: "particles",
      components: [
        [Transform2D, {}],
        [SimParticles, {}],
      ],
    }),
  ],
});
