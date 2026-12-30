export * from "./attachments";
export {
  animationLayers,
  animationTime,
  currentState,
  enterState,
  isOneShotPlaying,
  machineParameters,
  missingTargets,
  onEntityMarker,
  play,
  playOneShot,
  presentationAnimation,
  queueClip,
  resetPose,
  seek,
  stopAnimation,
  stopOneShot,
  travel,
  type EnterOptions,
  type MachineParameters,
  type OneShotOptions,
  type PlayOptions,
  type PresentationAnimationTarget,
  type SeekOptions,
} from "./api";
export {
  bindModelSocket,
  modelPoseOf,
  setPresentationContacts,
  modelSocketOf,
  modelAttachmentOf,
  type SampledModelPose,
  type JointPose,
} from "./api";
export type * from "./modelData";
export {
  contactWeight,
  contactPlane,
  type ModelContact3D,
  type ModelContactResult,
  type ContactPlane3D,
  type ContactTarget3D,
} from "./modelContacts";
export { ModelPose, type ModelContribution } from "./modelPose";
export type { ClipRef3D, BoneMaskDoc, MachineLayerDoc } from "./layerSource";
export { solveModelControls, type ModelControl3D, type ModelControlResult } from "./modelIk";
export { SocketAttachment3D, type ModelControls, type ModelContacts } from "./modelPlayback";
export { RootMotion3D, type ModelDisplacement } from "./modelRoot";
export type { Channel, Clip, Cue, Track } from "./clip";
export type { AnimationEventDef } from "./clipDoc";
export {
  AnimationFinished,
  AnimationOneShot,
  AnimationPlayer,
  AnimationStateChanged,
  AnimationStateMachine,
} from "./components";
export type { ParameterDocs } from "./condition";
export {
  ANIMATION_DATA_VERSION,
  type AnimationData,
  type Blend,
  type ClipData,
  type MachineData,
  type SkinData,
  type SkinSetData,
  type TimelineData,
  type TrackData,
} from "./data";
export { IK_SOLVERS, IkChain2D } from "./ik";
export { solveCcd, solveFabrik, solveTwoBone, type ChainPoints } from "./ikSolvers";
export { JiggleBone2D } from "./jiggle";
export {
  defineMachine,
  enumParam,
  extendMachine,
  isDefinedMachine,
  type AnyDefinedMachine,
  type AnyStateTransitionConfig,
  type DefinedMachine,
  type EnumParamDef,
  type InferParamValue,
  type InferParams,
  type MachineAddConfig,
  type MachineBlendSpaceConfig,
  type MachineConfig,
  type MachineExtendPatch,
  type MachineMetadata,
  type MachineMotionConfig,
  type MachineMotionMeta,
  type MachineParamMeta,
  type MachineParamSchema,
  type MachineParamsOf,
  type MachineParamsSchema,
  type MachineStateConfig,
  type MachineStateMeta,
  type MachineStatePatch,
  type MachineTransitionConfig,
  type MachineTransitionMeta,
  type TransitionContext,
  type TransitionPredicate,
} from "./machineDef";
export {
  Animations,
  assertSpatialPlayhead,
  type AnimationLibraryOptions,
  type AnimationsApi,
  type MachineHandle,
  type MachineParameterMap,
  type MachineLayerMap,
} from "./library";
export { AnimationPart, partId } from "./parts";
export { PhysicalBone2D } from "./physicalBone";
export { TICKS_PER_STEP } from "./time";
export { animationPlugin, type AnimationPluginOptions } from "./plugin";
export { RootMotion2D, rootMotionOf } from "./rootMotion";
export { Bone2D, applyRestPose, captureRestPose, spawnBone, type BoneOptions } from "./skeleton";
export { SkinnedMesh2D, Skinner, skinVertices } from "./skin";
export type { Skin } from "./skinData";
export type { LoopMode } from "./time";
export { SkinSet, type LoadedSkinSet } from "./skinSet";

export type { AnimationLayerApi, LayerStatus3D } from "./parallel";
export type { AnimationMarker } from "./animator";
export {
  compileSpatialSequence,
  isSpatialSequence,
  type CompiledSpatialSequence,
  type SpatialCameraSample,
  type SpatialClipSample,
  type SpatialSubjectResolver,
} from "./spatialSequence";
export {
  TIMELINE_SUFFIX,
  TIMELINE_VERSION,
  UnifiedTimelinePlayer,
  compileTimeline,
  createUnifiedTimelinePlayer,
  timelineCueSound,
  type CompiledTimeline,
  type CompiledTimelineEvent,
  type CompiledTimelineSubClip,
  type CompiledTimelineTrack,
  type SpatialDirection,
  type SpatialSequenceDoc,
  type SpatialShot,
  type TimelineApplyContext,
  type TimelineCueDoc,
  type TimelineCueEvent,
  type TimelineDoc,
  type TimelineEase,
  type TimelineJsonValue,
  type TimelineKeyHandle,
  type TimelineKeyframeDoc,
  type TimelineLoopMode,
  type TimelineMarkerDoc,
  type TimelineMarkerEvent,
  type TimelineRgba,
  type TimelineSampleValue,
  type TimelineScalar,
  type TimelineSeekOptions,
  type TimelineSubClipDoc,
  type TimelineSubClipResolver,
  type TimelineSubClipSource,
  type TimelineSubClipState,
  type TimelineTargetAdapter,
  type TimelineTargetContext,
  type TimelineTargetRef,
  type TimelineTrackDoc,
  type TimelineValueKind,
  type UnifiedTimelinePlayerOptions,
} from "./timeline";
export {
  createAudioCueTimelineAdapter,
  createSpatialAudioPlayer,
  createCameraTimelineAdapter,
  createSubClipTimelineAdapter,
  type AudioCueDispatch,
  type AudioCueTimelineAdapterOptions,
  type CameraTargetResolver,
  type CameraTimelineAdapterOptions,
  type CameraTimelineRig,
  type CameraTimelineTarget,
  type SubClipTimelineAdapterOptions,
} from "./timelineAdapters";
export type * from "./trial";
