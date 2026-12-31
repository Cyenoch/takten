export {
  DEFAULT_BUDGETS,
  ParticleBudget,
  type ParticleBudgets,
  type ParticlePriority,
} from "./budget";
export {
  defineEffect3D,
  effect3DAssets,
  effect3DRevision,
  type Effect3DRecipe,
  type ParticleVisual3D,
  type GroundMotion3D,
  type CurveKeys,
  type SpatialOverrides,
} from "./recipe3D";
export { ParticleClock } from "./clock";
export type { ComputePlan } from "./program/lower";
export type {
  ParticleComputeBackend,
  ParticleComputeOptions,
  ParticleExecution,
  ParticleInspection,
  ParticleSchedule,
  ParticleTracerField,
  ResidentParticles,
} from "./program/compute";
export {
  planFluidField,
  type FluidFieldLimits,
  type FluidFieldOptions,
  type FluidFieldPlan,
  type FluidInjection,
} from "./fields/plan";
export { createFluidField2D, type FluidField2D } from "./fields/portable";
export {
  bindFluidVolume,
  bindVolumeTexture,
  type VolumeTexture,
  type VolumeTextureBinding,
  type VolumeTextureOptions,
  type FluidRecovery,
  type FluidVolume,
  type FluidVolumeBinding,
  type FluidVolumeOptions,
  type FluidVolumeSource,
} from "./fields/volume";
export { ParticleEmitter3D, ParticleEmitter, SIM_PARTICLES, SimParticles } from "./components";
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
export { particleMaterial, type ParticleMaterial } from "./material";
export { MAX_DEPTH, type ParticleEffects } from "./emitters";
export type { ControlledBurst } from "./shots";
export { bindParticleProgram, bindParticleScalars } from "./program/bind";
export {
  emitParticleProgram,
  emitParticleScalars,
  type ParticleProgramData,
  type ParticleScalarData,
  compileParticleProgram,
  compileParticleScalars,
  type CompiledParticleProgram,
  type ParticleProgram,
  type ProgramExpression,
  type ProgramModule,
  type ProgramEmitter,
  type ProgramMotion,
} from "./program/compile";
export type {
  ParticleProgramPlay,
  ParticleProgramScene,
  ProgramPlayOptions,
  ProgramView,
} from "./program/runtime";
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
export {
  particleLook,
  type ParticleLook,
  type ParticleView,
  type EffectView,
  type ProgramQuad,
} from "./view";
export type { ProgramContact, ProgramSource, ProgramSourceHistory } from "./program/sources";
export type { ProgramShape } from "./program/emission";
export type { ProgramOccurrence, ProgramEvent, ProgramOverflow, EventKind } from "./program/events";
export { validateRoutes as validateProgramRoutes } from "./program/events";
export type { ProgramGrid, ProgramPass, ProgramWork } from "./program/passes";
