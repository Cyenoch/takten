import { renderedView } from "@takten/camera";
import type { App, Plugin } from "@takten/core";
import {
  defineComponent,
  defineEvent,
  eid,
  f32,
  i16,
  u16,
  Read,
  type EntityId,
  type World,
} from "@takten/ecs";
import { affine3D, type Affine3D, type Vec3 } from "@takten/math";
import { createHitBuffer3D } from "@takten/physics3d";
import { Render } from "@takten/render";
import { GlobalTransform3D, sampleTransform3D, transform3D } from "@takten/transform";

import {
  activationFields,
  checkDistances,
  PlaySound,
  sourceFields,
  writeSound,
  type EmitSoundOptions,
} from "./components";
import type { Zone } from "./acoustics";
import type { Ear, ListenersOf } from "./spatial";

const AudioActivation3D = defineComponent("AudioActivation3D", activationFields);

/** Follows the displayed position of a Transform3D in metres. */
export const AudioSource3D = defineComponent("AudioSource3D", {
  ...sourceFields,
  layers: u16(0xffff),
  mask: u16(0xffff),
  minDistance: f32(1),
  maxDistance: f32(10),
});

/** Spherical acoustic region in metres, centered on a displayed Transform3D. */
export const AudioZone3D = defineComponent("AudioZone3D", {
  radius: f32(5),
  /** Fade width inside the radius, in metres. */
  blend: f32(1),
  priority: i16(),
  reverbSend: f32(),
  /** Optional tint in Hz, zero leaves the spectrum open. */
  lowpassHz: f32(),
});

/** Attach to a solid collider to transmit a fraction of the obstructed signal. */
export const AudioPortal3D = defineComponent("AudioPortal3D", { transmission: f32(0.5) });

/** Hears along the local axes of a rigid Transform3D. */
export const AudioListener3D = defineComponent("AudioListener3D", {
  viewportCenterX: f32(0.5),
  body: eid(),
});

function reset(event: ReturnType<typeof PlaySound.factory> & { z: number }) {
  PlaySound.reset!(event);
  event.spatial = true;
  event.z = 0;
  event.minDistance = 1;
  event.maxDistance = 10;
}

export const PlaySound3D = defineEvent(
  "PlaySound3D",
  () => ({
    ...PlaySound.factory(),
    spatial: true,
    z: 0,
    minDistance: 1,
    maxDistance: 10,
  }),
  reset,
);

export interface EmitSound3DOptions extends EmitSoundOptions {
  readonly at: Readonly<Vec3>;
}

export function emitSound3D(world: World, sound: number, options: EmitSound3DOptions): void {
  checkDistances(options.minDistance ?? 1, options.maxDistance ?? 10);
  const event = world.events.alloc(PlaySound3D);
  writeSound(event, sound, options);
  event.z = options.at.z;
}

export interface ListeningView {
  readonly camera: EntityId;
  readonly world: ListenersOf;
  readonly seat?: number;
  /** Omit to listen to a canvas camera. Supply a texture handle for a held target. */
  readonly destination?: number;
  readonly body?: EntityId;
}

function axes(pose: Readonly<Affine3D>) {
  return {
    right: { x: pose.m00, y: pose.m10, z: pose.m20 },
    up: { x: pose.m01, y: pose.m11, z: pose.m21 },
    forward: { x: -pose.m02, y: -pose.m12, z: -pose.m22 },
  };
}

const registration: Plugin = {
  name: "audio3D",
  includes: [transform3D()],
  build(b) {
    b.component(
      AudioSource3D,
      AudioListener3D,
      AudioActivation3D,
      AudioZone3D,
      AudioPortal3D,
    ).event(PlaySound3D);
  },
};

/** Pass to audioPlugin to include 3D transforms, following sources and simulation cues. */
export const spatialAudio3D = {
  registration,
  createHitBuffer3D,
  event: PlaySound3D,
  source: AudioSource3D,
  activation: AudioActivation3D,
  transform: GlobalTransform3D,
  position(world: World, entity: EntityId, alpha: number) {
    const pose = sampleTransform3D(world, entity, alpha);
    return { x: pose.m03, y: pose.m13, z: pose.m23 };
  },
  transmission(world: World, id: EntityId) {
    if (!world.isAlive(id) || !world.has(id, AudioPortal3D)) return 0;
    const value = world.getField(id, AudioPortal3D, "transmission");
    if (!(value >= 0 && value <= 1))
      throw new RangeError(`[audio] AudioPortal3D entity ${id}: invalid transmission`);
    return value;
  },
  zones(world: World) {
    const query = world.query(Read(AudioZone3D), Read(GlobalTransform3D));
    return (alpha: number, out: Zone[]) =>
      query.each((entity, zone) => {
        const { radius, blend, priority, reverbSend, lowpassHz } = zone;
        if (!(
          radius > 0 &&
          blend >= 0 &&
          Number.isFinite(radius + blend) &&
          reverbSend >= 0 &&
          reverbSend <= 1 &&
          lowpassHz >= 0 &&
          lowpassHz <= 24000
        ))
          throw new RangeError(
            `[audio] AudioZone3D entity ${entity}: invalid radius, blend, reverbSend or lowpassHz`,
          );
        const pose = sampleTransform3D(world, entity, alpha);
        out.push({
          entity,
          radius,
          blend,
          priority,
          reverbSend,
          lowpassHz,
          x: pose.m03,
          y: pose.m13,
          z: pose.m23,
        });
      });
  },
  listeners(world: World, of: ListenersOf) {
    const query = world.query(Read(AudioListener3D), Read(GlobalTransform3D));
    return (alpha: number) => {
      const result: Ear[] = [];
      query.each((entity, listener) => {
        const pose = sampleTransform3D(world, entity, alpha);
        const basis = affine3D.decompose(pose);
        if ([basis.scaleX, basis.scaleY, basis.scaleZ].some((s) => Math.abs(s - 1) > 1e-9))
          throw new RangeError(
            `[audio] AudioListener3D entity ${entity} requires a rigid unit basis`,
          );
        result.push({
          entity,
          world: of,
          body: listener.body || (of === "game" ? entity : undefined),
          viewportCenterX: listener.viewportCenterX,
          x: pose.m03,
          y: pose.m13,
          z: pose.m23,
          ...axes(pose),
        });
      });
      return result;
    };
  },
  view(app: App, target: ListeningView): Ear | undefined {
    const { camera, world: of, seat, destination, body } = target;
    if (of === "presentation" && !app.hasPresentation) return;
    const world = of === "game" ? app.world : app.presentation;
    if (!world.isAlive(camera)) return;
    const view = renderedView(app, { world, camera, destination });
    if (view?.kind !== "3d" || (seat !== undefined && view.seat !== seat)) return;
    const { pose, viewport } = view;
    const width = app.get(Render).size.width;
    return {
      world: of,
      entity: camera,
      seat: view.seat,
      destination,
      body: body ?? (of === "game" ? camera : undefined),
      viewportCenterX:
        destination === undefined && width > 0 ? (viewport.x + viewport.width / 2) / width : 0.5,
      x: pose.m03,
      y: pose.m13,
      z: pose.m23,
      ...axes(pose),
    };
  },
};
