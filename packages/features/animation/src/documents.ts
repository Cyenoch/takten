// `@takten/animation/documents`: the formats the tools edit, and the compiler that makes game data of them.
// Never part of a game.
export type * from "./modelData";
export type { ClipRef3D, BoneMaskDoc, MachineLayerDoc } from "./layerSource";
export {
  clipBuilder,
  normalizeClip,
  parseClip,
  serializeClip,
  type AnimationSchema,
  type ClipDoc,
  type ClipImport,
  type ClipTrackDoc,
  type EffectTrackDoc,
  type EventTrackDoc,
  type KeyDoc,
  type KeyEase,
  type KeyHandle,
  type MarkerTrackDoc,
  type SoundTrackDoc,
  type SpriteTrackDoc,
  type Timeline,
  type TrackDoc,
  type TypedClipDoc,
} from "./clipDoc";
export {
  deleteKeys,
  insertKey,
  moveKeys,
  recordKeys,
  scaleKeys,
  type KeyRef,
  type TrackRef,
} from "./clipEdit";
export { machineTypes } from "./machineTypes";
export { resolveLayerBlend } from "./layerPlan";
export { loadMachine, chooseTransition, Leaves, advanceFading } from "./machine";
export { eachCue, toTicks, TICKS_PER_STEP } from "./time";
export { deleteStates, renameParameter, renameState } from "./machineEdit";
export {
  CLIP_SUFFIX,
  MACHINE_SUFFIX,
  SKIN_SET_SUFFIX,
  SKIN_SUFFIX,
  compileAnimations,
  compileTimelineData,
  compileClip,
  compileMachine,
  resolveMachineSources,
  compileSkin,
  compileSkinSet,
  skinSetConflicts,
  unknownSequences,
  validateModelDrivers,
} from "./compile";
export {
  normalizeMachine,
  machineClipRefs,
  motionClipRefs,
  parseMachine,
  serializeMachine,
  stateMachine,
  type AddDoc,
  type BlendSpaceDoc,
  type MachineDoc,
  type MotionDoc,
  type StateDoc,
  type TransitionDoc,
} from "./machineDoc";
export { normalizeSkin, parseSkin, serializeSkin, type SkinDoc } from "./skinDoc";
export {
  normalizeSkinSet,
  parseSkinSet,
  serializeSkinSet,
  type SkinSetDoc,
  type SkinSetPartDoc,
} from "./skinSetDoc";
export {
  TIMELINE_EASES,
  TIMELINE_LOOP_MODES,
  TIMELINE_SUFFIX,
  TIMELINE_VALUE_KINDS,
  TIMELINE_VERSION,
  TimelineCueSchema,
  TimelineDocSchema,
  TimelineEaseSchema,
  TimelineKeyHandleInSchema,
  TimelineKeyHandleOutSchema,
  TimelineKeyframeObjectSchema,
  TimelineLoopModeSchema,
  TimelineMarkerSchema,
  TimelineScalarSchema,
  TimelineSubClipSchema,
  TimelineTargetRefSchema,
  TimelineTrackSchema,
  TimelineValueKindSchema,
  compileTimelineDoc,
  parseTimeline,
  serializeTimeline,
  validateSpatialSequence,
  validateTimeline,
  type CompileTimelineDocOptions,
} from "./editing/timelineDoc";

export { ModelPose, type ModelContribution } from "./modelPose";
