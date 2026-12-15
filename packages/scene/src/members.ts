import {
  defineBinaryResource,
  defineComponent,
  defineRawResource,
  defineTag,
  u32,
} from "@takten/ecs";

/**
 * Explicit scene ownership tag: entities carrying `SceneScoped` belong to the active scene and
 * are despawned when leaving that scene unless protected by `Persistent` (`KeepOnSceneSwitch`).
 */
export const SceneScoped = defineTag("SceneScoped");

/** Compatibility alias for `SceneScoped`. */
export const SceneMember = SceneScoped;

/** The entity, and everything below it in `ChildOf`, stays when the scene is left. */
export const KeepOnSceneSwitch = defineTag("KeepOnSceneSwitch");

/** Explicit persistence alias for `KeepOnSceneSwitch`. */
export const Persistent = KeepOnSceneSwitch;

/** Which entity of which scene it was spawned as. In the Arena, so names still work in a restored World. */
export const SceneOrigin = defineComponent("SceneOrigin", {
  /** Hash of the file. */
  scene: u32(0),
  /** Index into the entities of its data. */
  index: u32(0),
  /** `SceneState.switches` when it was spawned: entering a scene again gives new entities with the same names. */
  visit: u32(0),
});

/**
 * In the Arena, so a restored World still switches in the step it would have. Scenes are hashes of their file
 * names: which ones were provided, and when, must not change the state. 0 is none.
 */
export const SceneState = defineBinaryResource("SceneState", {
  current: u32(0),
  /** Asked for; entered at the start of the next step. */
  next: u32(0),
  switches: u32(0),
});

/** Max UTF-8 byte length for serialized typed scene params carried in `SceneInput` / `SceneParams`. */
export const MAX_SCENE_PARAM_BYTES = 506;

/**
 * Arena-backed per-step input buffer for external/presentation scene-change commands (`requestSceneChange`).
 * Layout: `[0..3]` target scene hash (`u32` LE), `[4..5]` param byte length (`u16` LE), `[6..511]` UTF-8 JSON params.
 * Include in `ReplayRecorder` / `ReplayPlayer` `inputs` to record and replay UI-driven scene transitions.
 */
export const SceneInput = defineRawResource("SceneInput", 512);

/** Arena-backed serialized parameters for the currently active scene (`u16` byte length + UTF-8 JSON). */
export const SceneParams = defineRawResource("SceneParams", 508);

/** Arena-backed serialized parameters queued by `requestScene` for the next step (`u16` byte length + UTF-8 JSON). */
export const NextSceneParams = defineRawResource("NextSceneParams", 508);
