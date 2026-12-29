import type { AnyComponentDef, AnyDataComponentDef, EntityId, World } from "@takten/ecs";
import { Assets, type AssetsApi } from "@takten/assets";
import type { App } from "@takten/core";
import {
  AudioMixer,
  DEFAULT_BUSES,
  emitSound,
  type BusId,
  type Buses,
  type EmitSoundOptions,
  type VoiceId,
} from "@takten/audio";
import { isNullEntity } from "@takten/ecs";
import { refreshTransformTrees, sceneEntity, type SceneInstance } from "@takten/scene/runtime";
import { GlobalTransform2D, Transform2D } from "@takten/transform";

import type { CompiledSpatialSequence } from "./spatialSequence";
import { mapSubClipLocalTime, timelineCueSound } from "./timeline";
import type {
  CompiledTimelineSubClip,
  TimelineApplyContext,
  TimelineCueEvent,
  TimelineJsonValue,
  TimelineRgba,
  TimelineSampleValue,
  TimelineSubClipState,
  TimelineTargetAdapter,
  TimelineTargetContext,
  TimelineTargetRef,
} from "./timeline";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRgbaTuple(value: TimelineSampleValue): value is TimelineRgba {
  return Array.isArray(value) && value.length === 4;
}

function rgbaToPacked(rgba: TimelineRgba, includeAlpha: boolean): number {
  const r = Math.max(0, Math.min(255, Math.round(rgba[0]))) & 0xff;
  const g = Math.max(0, Math.min(255, Math.round(rgba[1]))) & 0xff;
  const b = Math.max(0, Math.min(255, Math.round(rgba[2]))) & 0xff;
  if (!includeAlpha) return ((r << 16) | (g << 8) | b) >>> 0;
  const a = Math.max(0, Math.min(255, Math.round(rgba[3] * 255))) & 0xff;
  return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

export interface CameraTimelineRig {
  x?: number;
  y?: number;
  zoom?: number;
  rotation?: number;
  offsetX?: number;
  offsetY?: number;
  viewHeight?: number;
  clearColor?: number;
  [property: string]: unknown;
  setProperty?(property: string, value: TimelineSampleValue, context: TimelineTargetContext): void;
}

export type CameraTimelineTarget = EntityId | CameraTimelineRig;

export type CameraTargetResolver =
  | SceneInstance
  | ReadonlyMap<string, CameraTimelineTarget>
  | Readonly<Record<string, CameraTimelineTarget>>
  | ((targetId: string) => CameraTimelineTarget | undefined);

export interface CameraTimelineAdapterOptions {
  readonly world?: World;
  readonly app?: {
    readonly world: World;
    readonly components: ReadonlyMap<string, AnyComponentDef>;
  };
  readonly components?: ReadonlyMap<string, AnyComponentDef>;
  readonly cameraComponent?: AnyDataComponentDef;
  readonly targets?: CameraTargetResolver;
  readonly missingTarget?: "error" | "ignore";
  readonly onApply?: (
    target: TimelineTargetRef,
    value: TimelineSampleValue,
    context: TimelineTargetContext,
  ) => void;
}

function resolveCameraTarget(
  resolver: CameraTargetResolver | undefined,
  world: World | undefined,
  id: string,
): CameraTimelineTarget | undefined {
  if (resolver === undefined) {
    return world && Object.hasOwn(world.stats().componentCounts, "SceneOrigin")
      ? sceneEntity(world, id)
      : undefined;
  }
  if (typeof resolver === "function") return resolver(id);
  if (resolver instanceof Map) return resolver.get(id);
  if ("entities" in resolver && resolver.entities instanceof Map) {
    return resolver.entities.get(id);
  }
  const rec = resolver as Readonly<Record<string, CameraTimelineTarget>>;
  return Object.hasOwn(rec, id) ? rec[id] : undefined;
}

/**
 * Built-in camera target adapter for `UnifiedTimelinePlayer`.
 * Drives either ECS `Camera2D` + `Transform2D` entities (refreshing `GlobalTransform2D`)
 * or plain `CameraTimelineRig` objects without coupling `@takten/animation` to `@takten/camera`.
 */
export function createCameraTimelineAdapter(
  options: CameraTimelineAdapterOptions = {},
): TimelineTargetAdapter {
  const world = options.world ?? options.app?.world;
  const components = options.components ?? options.app?.components;
  const cameraDef =
    options.cameraComponent ?? (components?.get("Camera2D") as AnyDataComponentDef | undefined);
  const missingTarget = options.missingTarget ?? "error";
  const canRefreshTransforms =
    world !== undefined && Object.hasOwn(world.stats().componentCounts, GlobalTransform2D.name);
  const touchedTransforms: EntityId[] = [];
  const seenTransforms = new Set<EntityId>();

  return {
    beginApply(): void {
      touchedTransforms.length = 0;
      seenTransforms.clear();
    },

    apply(
      target: TimelineTargetRef,
      value: TimelineSampleValue,
      context: TimelineTargetContext,
    ): void {
      const resolved = resolveCameraTarget(options.targets, world, target.id);
      if (resolved === undefined) {
        if (options.onApply && options.targets === undefined && world === undefined) {
          options.onApply(target, value, context);
          return;
        }
        if (missingTarget === "ignore") return;
        throw new Error(
          `[animation] CameraTimelineAdapter(${context.timeline}): cannot resolve camera target "${target.id}"`,
        );
      }

      if (typeof resolved === "number") {
        if (!world) {
          throw new Error(
            `[animation] CameraTimelineAdapter(${context.timeline}): world is required for entity camera target "${target.id}"`,
          );
        }
        if (isNullEntity(resolved) || !world.isAlive(resolved)) {
          if (missingTarget === "ignore") return;
          throw new Error(
            `[animation] CameraTimelineAdapter(${context.timeline}): camera entity "${target.id}" (${resolved}) is not alive`,
          );
        }

        const prop = target.property;
        if (prop === "x" || prop === "y") {
          if (!world.has(resolved, Transform2D)) {
            throw new Error(
              `[animation] CameraTimelineAdapter(${context.timeline}): camera entity "${target.id}" lacks Transform2D for "${prop}"`,
            );
          }
          world.setField(resolved, Transform2D, prop, value as number);
          if (!seenTransforms.has(resolved)) {
            seenTransforms.add(resolved);
            touchedTransforms.push(resolved);
          }
        } else {
          if (!cameraDef) {
            throw new Error(
              `[animation] CameraTimelineAdapter(${context.timeline}): cameraComponent (Camera2D) is required for "${prop}"`,
            );
          }
          if (!world.has(resolved, cameraDef)) {
            throw new Error(
              `[animation] CameraTimelineAdapter(${context.timeline}): camera entity "${target.id}" does not have "${cameraDef.name}"`,
            );
          }
          if (!Object.hasOwn(cameraDef.schema, prop)) {
            throw new Error(
              `[animation] CameraTimelineAdapter(${context.timeline}): "${cameraDef.name}" has no field "${prop}"`,
            );
          }
          const writeVal = isRgbaTuple(value)
            ? rgbaToPacked(value, context.valueType === "colorAlpha")
            : context.valueType === "integer" && typeof value === "number"
              ? Math.round(value)
              : value;
          world.setField(resolved, cameraDef, prop as never, writeVal as never);
        }
      } else {
        if (resolved.setProperty) {
          resolved.setProperty(target.property, value, context);
        } else {
          resolved[target.property] = isRgbaTuple(value)
            ? rgbaToPacked(value, context.valueType === "colorAlpha")
            : value;
        }
      }

      options.onApply?.(target, value, context);
    },

    endApply(context: TimelineApplyContext): void {
      if (world && canRefreshTransforms && touchedTransforms.length > 0) {
        refreshTransformTrees(world, touchedTransforms, context.scrub);
      }
      touchedTransforms.length = 0;
      seenTransforms.clear();
    },

    reset(): void {
      touchedTransforms.length = 0;
      seenTransforms.clear();
    },
  };
}

export interface AudioCueDispatch extends TimelineCueEvent {
  readonly sound: string;
  readonly handle: number;
  readonly emitOptions: EmitSoundOptions;
}

export interface AudioCueTimelineAdapterOptions {
  readonly world?: World;
  readonly assets?: Pick<AssetsApi, "byPath">;
  readonly resolveSound?: (path: string) => number;
  readonly buses?: Buses<string>;
  readonly missingSound?: "error" | "ignore";
  readonly onCue?: (dispatch: AudioCueDispatch) => void;
}

function parseCueEmitOptions(
  payload: TimelineJsonValue,
  buses: Buses<string>,
  timeline: string,
): EmitSoundOptions {
  if (!isPlainRecord(payload)) return {};
  let bus: BusId | undefined;
  if (typeof payload["bus"] === "string") {
    const busName = payload["bus"];
    if (!Object.hasOwn(buses, busName)) {
      throw new Error(
        `[animation] AudioCueTimelineAdapter(${timeline}): unknown audio bus "${busName}"`,
      );
    }
    bus = buses[busName] as BusId;
  } else if (typeof payload["bus"] === "number") {
    bus = payload["bus"] as BusId;
  }
  const rawAt = payload["at"];
  const at =
    isPlainRecord(rawAt) && typeof rawAt["x"] === "number" && typeof rawAt["y"] === "number"
      ? { x: rawAt["x"], y: rawAt["y"] }
      : undefined;

  return {
    ...(bus !== undefined && { bus }),
    ...(typeof payload["volume"] === "number" && { volume: payload["volume"] }),
    ...(typeof payload["pitch"] === "number" && { pitch: payload["pitch"] }),
    ...(typeof payload["priority"] === "number" && { priority: payload["priority"] }),
    ...(typeof payload["from"] === "number" && { from: payload["from"] }),
    ...(typeof payload["duration"] === "number" && { duration: payload["duration"] }),
    ...(at !== undefined && { at }),
  };
}

/**
 * Built-in audio cue target adapter for `UnifiedTimelinePlayer`.
 * Dispatches one-shot sound cues via `@takten/audio` `emitSound` (never on `scrub: true`).
 */
export function createAudioCueTimelineAdapter(
  options: AudioCueTimelineAdapterOptions = {},
): TimelineTargetAdapter {
  const buses = options.buses ?? DEFAULT_BUSES;
  const missingSound = options.missingSound ?? "error";
  const resolveSound =
    options.resolveSound ??
    (options.assets ? (p: string) => options.assets!.byPath("sound", p) : undefined);

  return {
    onCue(event: TimelineCueEvent): void {
      const emitOptions = parseCueEmitOptions(event.payload, buses, event.timeline);
      const sound = timelineCueSound(event);
      const handle = resolveSound ? resolveSound(sound) : 0;

      if (resolveSound && handle <= 0 && missingSound === "error") {
        throw new Error(
          `[animation] AudioCueTimelineAdapter(${event.timeline}): cannot resolve sound "${sound}"`,
        );
      }

      if (options.world && handle > 0) {
        emitSound(options.world, handle, emitOptions);
      }

      options.onCue?.({
        ...event,
        sound,
        handle,
        emitOptions,
      });
    },
  };
}

/** Synchronize sustained audio on presentation frames. One-shot cues stay on fixed steps. */
export function createSpatialAudioPlayer(
  app: App,
  options: { readonly priority?: number; readonly fadeIn?: number; readonly fadeOut?: number } = {},
) {
  const mixer = app.get(AudioMixer);
  const assets = app.get(Assets);
  const { priority = 0, fadeIn = 0, fadeOut = 0 } = options;
  const voices = new Map<CompiledTimelineSubClip, VoiceId>();
  let current: CompiledSpatialSequence | undefined;
  let sounds: readonly CompiledTimelineSubClip[] = [];
  let restored = app.world.restoreCount;

  function stop() {
    for (const voice of voices.values()) mixer.stop(voice, fadeOut);
    voices.clear();
  }
  const leaveSeek = app.onTimelineSeek(stop);
  const leavePhase = app.onExecutionPhaseChange((phase) => {
    if (phase !== "playing") stop();
  });

  function update(sequence: CompiledSpatialSequence, step: number) {
    if (sequence !== current || restored !== app.world.restoreCount) {
      stop();
      current = sequence;
      restored = app.world.restoreCount;
      sounds = sequence.subclips.filter(({ target }) => target.kind === "audio");
    }
    if (app.executionPhase !== "playing" || !mixer.outputReady) return stop();
    for (const span of sounds) {
      const end = span.start + span.duration!;
      const voice = voices.get(span);
      if (step < span.start || step >= end) {
        if (voice !== undefined) {
          mixer.stop(voice, fadeOut);
          voices.delete(span);
        }
        continue;
      }
      // A clip can outlast its source. A naturally completed voice must not
      // re-arm just because the renderer samples the same interval again.
      if (voice !== undefined) continue;
      const handle = assets.byPath("sound", span.clip);
      if (assets.status(handle).state !== "loaded") continue;
      const id = mixer.play(handle, {
        from: mapSubClipLocalTime(step, span, undefined) / sequence.stepRate,
        duration: ((end - step) * span.speed) / sequence.stepRate,
        pitch: span.speed,
        priority,
        volume: fadeIn > 0 ? 0 : 1,
      });
      voices.set(span, id);
      if (fadeIn > 0) mixer.fade(id, 1, fadeIn);
    }
  }

  return {
    update,
    stop,
    dispose() {
      leaveSeek();
      leavePhase();
      stop();
    },
  };
}

export interface SubClipTimelineAdapterOptions {
  readonly onSample?: (target: TimelineTargetRef, state: TimelineSubClipState) => void;
  readonly onReset?: () => void;
  readonly onDispose?: () => void;
}

/**
 * Built-in sub-clip target adapter for `UnifiedTimelinePlayer`.
 * Receives mapped local sub-clip sampling states for external or custom sub-clip playback.
 * (Nested `TimelineDoc`/`CompiledTimeline` sub-clips are also natively evaluated via `options.subclips`.)
 */
export function createSubClipTimelineAdapter(
  options: SubClipTimelineAdapterOptions = {},
): TimelineTargetAdapter {
  return {
    applySubClip(target: TimelineTargetRef, state: TimelineSubClipState): void {
      options.onSample?.(target, state);
    },
    reset(): void {
      options.onReset?.();
    },
    dispose(): void {
      options.onDispose?.();
    },
  };
}
