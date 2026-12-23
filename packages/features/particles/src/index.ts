export { DEFAULT_BUDGETS, type ParticleBudgets, type ParticlePriority } from "./budget";
export { ParticleEmitter, SIM_PARTICLES, SimParticles } from "./components";
export {
  authoredPlacement,
  defineEffect,
  extendEffect,
  type CurveFile,
  type DefinedParticleEffect,
  type GradientFile,
  type EmissionShape,
  type ParticleBurst,
  type ParticleEffect,
  type ParticleEffectDef,
  type ParticleEffectOverrides,
  type ParticleAttractor,
  type ParticlePlane,
  type ParticleValue,
} from "./effect";
export { neededMax } from "./mostAlive";
export { MAX_DEPTH, type ParticleEffects } from "./emitters";
export type { ControlledBurst } from "./shots";
export {
  configuredParticles,
  Particles,
  particlesPlugin,
  type ParticlesApi,
  type ParticleEffectsInput,
  type ParticlesPluginOptions,
} from "./plugin";
export {
  emitEffect,
  PlayEffect,
  type BurstOptions,
  type EmitEffectOptions,
  type ParticleLift,
} from "./playEffect";
export { eachSimParticle, type SimParticle } from "./sim";
export { prewarmTicks, type ParticleHit, type ParticleWalls } from "./kernel";
export type { ParticleTrails } from "./trails";
export { particleLook, type ParticleLook, type ParticleView } from "./view";
