import type { App } from "@takten/core";
import { Read, type EntityId, type World, type ComponentSnapshot } from "@takten/ecs";
import { GlobalTransform2D } from "@takten/transform";
import type { BusId } from "./buses";
import { AudioActivation2D, AudioSource2D } from "./components";
import type { AudioOutput, VoiceId, VoiceParams } from "./device";
import type { Mixer, LoopClock } from "./mixer";
import type { Probe, Measurement } from "./obstruction";
import type { Dimension, ListenersOf, Location, Point } from "./spatial";
import type { spatialAudio3D } from "./spatial3d";

/** Smooth changes in position and obstruction across display frames. */
export const GLIDE_SECONDS = 0.05;

type Source = ComponentSnapshot<typeof AudioSource2D.schema>;
type Transport = { kind: "virtual" } | { kind: "playing"; voice: VoiceId } | { kind: "consumed" };
interface Activation extends Probe {
  readonly world: ListenersOf;
  readonly entity: EntityId;
  readonly tick: number;
  readonly ordinal: number;
  readonly clock?: LoopClock;
  source: Source;
  at: Point;
  location: Location;
  transport: Transport;
  measurement: Measurement;
  params: VoiceParams;
  /** A change of ear invalidates the hit, but the activation keeps its place in the queue. */
  lastQuery: number;
  frame: number;
}

export interface SourceEvidence {
  readonly world: ListenersOf;
  readonly entity: EntityId;
  readonly dimension: Dimension;
  readonly at: Point;
  readonly location: Location;
  readonly obstruction: Measurement;
  readonly disposition: Transport["kind"];
  readonly offset: number;
  readonly output: AudioOutput;
  readonly gain: number;
  readonly rate: number;
}

export class Sources {
  private readonly active = new Map<string, Activation>();
  private readonly readers: ((alpha: number) => void)[] = [];
  private frame = 0;
  private auditioning?:
    | { kind: "waiting"; item: Activation; stop: () => void }
    | { kind: "playing"; item: Activation; voice: VoiceId; stop: () => void };

  constructor(
    private readonly app: App,
    private readonly mixer: Mixer,
    spatial?: typeof spatialAudio3D,
  ) {
    const register = (world: World, of: ListenersOf) => {
      const planar = world.query(
        Read(AudioSource2D),
        Read(GlobalTransform2D),
        Read(AudioActivation2D),
      );
      this.readers.push(() =>
        planar.each((entity, source, pose, activation) => {
          if (source.playing && source.sound)
            this.collect(of, "2d", entity, activation, world.get(entity, AudioSource2D), {
              x: pose.tx,
              y: pose.ty,
            });
        }),
      );
      if (!spatial) return;
      const spatialSources = world.query(
        Read(spatial.source),
        Read(spatial.transform),
        Read(spatial.activation),
      );
      this.readers.push((alpha) =>
        spatialSources.each((entity, source, _, activation) => {
          if (source.playing && source.sound)
            this.collect(
              of,
              "3d",
              entity,
              activation,
              world.get(entity, spatial.source),
              spatial.position(world, entity, alpha),
            );
        }),
      );
    };
    register(app.world, "game");
    if (app.hasPresentation) register(app.presentation, "presentation");
  }

  private collect(
    world: ListenersOf,
    dimension: Dimension,
    entity: EntityId,
    { tick, ordinal }: ComponentSnapshot<typeof AudioActivation2D.schema>,
    source: Source,
    at: Point,
  ) {
    const key = `${world}/${dimension}/${entity}`;
    let item = this.active.get(key);
    const { sound, loop, bus, pitch, minDistance, maxDistance } = source;
    const location = this.mixer.locate(
      sound,
      dimension,
      at,
      minDistance,
      maxDistance,
      `AudioSource${dimension.toUpperCase()} entity ${entity}`,
    );
    if (
      item &&
      (item.tick !== tick ||
        item.ordinal !== ordinal ||
        item.source.sound !== sound ||
        item.source.bus !== bus ||
        item.source.loop !== loop)
    ) {
      this.stop(item, 0.015);
      item = undefined;
    }
    if (!item) {
      const origin = { step: tick, nth: entity };
      item = {
        world,
        dimension,
        entity,
        tick,
        ordinal,
        source,
        at,
        location,
        frame: this.frame,
        lastQuery: -1,
        transport: { kind: "virtual" },
        clock: loop ? this.mixer.loop(sound, origin, bus as BusId, pitch) : undefined,
        measurement: { status: "disabled", gain: 1 },
        params: { volume: 0, pitch, pan: 0 },
      };
      this.active.set(key, item);
    }
    item.source = source;
    item.frame = this.frame;
    item.at = at;
    item.location = location;
    item.obstruction =
      (source.occludedGain === 1 &&
        !source.occludedLowpassHz &&
        !this.mixer.needsObstruction(sound, dimension)) ||
      source.volume === 0
        ? undefined
        : {
            occludedGain: source.occludedGain,
            occludedLowpassHz: source.occludedLowpassHz,
            occlusionSmooth: source.occlusionSmooth,
            layers: source.layers,
            mask: source.mask,
            body: source.body || (world === "game" ? entity : undefined),
          };
    if (item.transport.kind === "playing" && !this.mixer.isPlaying(item.transport.voice))
      item.transport = loop ? { kind: "virtual" } : { kind: "consumed" };
    // Release inaudible voices before admitting any of the other sources this frame.
    if (!location.gain || !source.volume) this.stop(item, GLIDE_SECONDS);
  }

  private stop(item: Activation, fade: number) {
    if (item.transport.kind === "playing") {
      this.mixer.stop(item.transport.voice, fade);
      item.transport = item.clock ? { kind: "virtual" } : { kind: "consumed" };
    }
    if (this.auditioning?.item === item) this.auditioning.stop();
  }

  // Immediate plays before the draw must leave enough queries for continuing emitters.
  probeCount() {
    let count = 0;
    for (const item of this.active.values()) {
      if (
        item.clock &&
        item.obstruction &&
        item.location.listener &&
        item.location.distance > 0 &&
        item.location.gain > 0 &&
        item.source.volume > 0
      )
        count++;
    }
    return count;
  }

  refreshVirtualRates() {
    for (const { source, clock, transport, params } of this.active.values()) {
      if (clock && (transport.kind !== "playing" || !this.mixer.isPlaying(transport.voice)))
        this.setRates(clock, source.bus as BusId, params.pitch, 0);
    }
  }

  private setRates(clock: LoopClock, bus: BusId, pitch: number, seconds: number) {
    clock.change(this.mixer.effectivePitch(bus, pitch * clock.variant.pitch), seconds);
    if (clock.layers)
      for (const layer of clock.layers.values())
        layer.change(
          this.mixer.effectivePitch(layer.bus ?? bus, pitch * layer.variant.pitch),
          seconds,
        );
  }

  pause(fade: number) {
    for (const item of this.active.values()) this.stop(item, fade);
  }

  clear(fade: number) {
    this.pause(fade);
    this.active.clear();
  }

  advance(dt: number) {
    for (const item of this.active.values()) item.clock?.advance(dt);
  }

  update(alpha: number, glide: number, play: boolean) {
    this.frame++;
    for (const read of this.readers) read(alpha);
    const pending: Activation[] = [];
    for (const [key, item] of this.active) {
      if (item.frame !== this.frame) {
        this.stop(item, glide);
        this.active.delete(key);
      } else if (!play || item.transport.kind !== "consumed") pending.push(item);
    }
    pending.sort(
      (a, b) =>
        Number(b.source.loop) - Number(a.source.loop) ||
        a.lastQuery - b.lastQuery ||
        a.entity - b.entity ||
        (a.world === b.world ? 0 : a.world === "game" ? -1 : 1) ||
        (a.dimension === b.dimension ? 0 : a.dimension === "2d" ? -1 : 1),
    );
    for (const item of pending) {
      item.measurement = this.mixer.measure(item);
      if (item.measurement.age === 0) item.lastQuery = this.frame;
      const { source, clock, transport } = item;
      const { volume, pitch, priority, bus, loop, sound } = source;
      const params = this.mixer.response(
        sound,
        item.location,
        item.at,
        item.measurement,
        volume,
        pitch,
      );
      item.params = params;
      if (clock)
        this.setRates(clock, bus as BusId, params.pitch, transport.kind === "playing" ? glide : 0);
      if (!play) {
        if (!loop) item.transport = { kind: "consumed" };
        continue;
      }
      if (params.volume === 0 || !this.mixer.sourceAudible(sound, bus as BusId, clock)) {
        // Once the bus is silent, a second fade could outlive a quick unmute.
        this.stop(item, params.volume === 0 ? glide : 0);
        if (!loop) item.transport = { kind: "consumed" };
      } else if (transport.kind === "playing") {
        this.mixer.setVoice(transport.voice, params, glide);
      } else if (!loop || this.mixer.hasRoom(priority, sound)) {
        const voice = this.mixer.play(
          sound,
          { ...params, bus: bus as BusId, loop, priority },
          { step: item.tick, nth: item.entity },
          clock,
          item.location,
          item.measurement,
        );
        if (this.mixer.isPlaying(voice)) item.transport = { kind: "playing", voice };
        else if (!loop) item.transport = { kind: "consumed" };
      }
    }
  }

  inspect(): SourceEvidence[] {
    return Array.from(this.active.values(), (item) => {
      const { at, location, measurement, transport, world, dimension, entity, source, clock } =
        item;
      const ear = location.listener;
      const listener =
        ear &&
        ("right" in ear
          ? { ...ear, right: { ...ear.right }, up: { ...ear.up }, forward: { ...ear.forward } }
          : { ...ear });
      const playing =
        transport.kind === "playing" ? this.mixer.voiceMix(transport.voice) : undefined;
      const disposition = playing ? "playing" : clock ? "virtual" : "consumed";
      const params = item.params;
      return {
        world,
        dimension,
        entity,
        at: { ...at },
        location: {
          ...location,
          listener,
          relative: location.relative && { ...location.relative },
        },
        obstruction: { ...measurement },
        disposition,
        offset: clock?.offset ?? 0,
        output: { ...this.mixer.output },
        gain:
          playing?.gain ??
          this.mixer.gain(
            source.bus as BusId,
            params.volume,
            clock?.variant.sound ?? source.sound,
          ) * (clock?.variant.volume ?? 1),
        rate:
          playing?.rate ??
          this.mixer.effectivePitch(
            source.bus as BusId,
            params.pitch * (clock?.variant.pitch ?? 1),
          ),
      };
    });
  }

  audition(entity: EntityId, dimension: Dimension, world: ListenersOf, onEnded?: () => void) {
    this.auditioning?.stop();
    const item = this.active.get(`${world}/${dimension}/${entity}`);
    if (!item || this.app.executionPhase !== "paused_idle") return;
    const { source, location, measurement, params } = item;
    if (!params.volume || item.transport.kind === "playing") return;
    const stop = () => {
      const current = this.auditioning;
      if (current?.stop !== stop) return;
      this.auditioning = undefined;
      if (current.kind === "playing") this.mixer.stop(current.voice);
      if (this.app.executionPhase === "paused_idle") this.mixer.setTimelineSuspended(true);
      onEnded?.();
    };
    const start = () => {
      const voice = this.mixer.play(
        source.sound,
        {
          bus: source.bus as BusId,
          ...params,
          loop: source.loop,
          priority: source.priority,
        },
        "audition",
        item.clock,
        location,
        measurement,
      );
      if (!this.mixer.isPlaying(voice)) return false;
      this.auditioning = { kind: "playing", item, voice, stop };
      return true;
    };
    const resume = this.mixer.setTimelineSuspended(false);
    if (resume) {
      this.auditioning = { kind: "waiting", item, stop };
      void resume.then((ready) => {
        if (this.auditioning?.stop !== stop) return;
        if (!ready || !start()) stop();
      });
    } else if (!start()) {
      this.mixer.setTimelineSuspended(true);
      return;
    }
    return stop;
  }

  endAudition(voice?: VoiceId) {
    const current = this.auditioning;
    if (voice === undefined || (current?.kind === "playing" && current.voice === voice))
      current?.stop();
  }
}
