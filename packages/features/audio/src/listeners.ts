import type { Zone } from "./acoustics";
import type { App } from "@takten/core";
import { Read, type EntityId, type World } from "@takten/ecs";
import { GlobalTransform2D } from "@takten/transform";
import { AudioListener2D } from "./components";
import type { ListeningView, spatialAudio3D } from "./spatial3d";
import {
  submitted,
  type Dimension,
  type Ear,
  type ListenersOf,
  type ListenerPose2D,
  type ListenerPose3D,
  type ListenMode,
  type LocatedListeners,
} from "./spatial";

export interface ListenerTarget {
  readonly entity: EntityId;
  readonly viewportCenterX?: number;
}

type Selection =
  | {
      kind: "actors";
      targets: readonly ListenerTarget[];
      mode: ListenMode;
      last?: LocatedListeners;
    }
  | { kind: "views"; targets: readonly ListeningView[]; mode: ListenMode };

function planar(world: World, of: ListenersOf) {
  const query = world.query(Read(AudioListener2D), Read(GlobalTransform2D));
  return () => {
    const result: Ear[] = [];
    query.each((entity, ear, transform) => {
      result.push({
        entity,
        world: of,
        x: transform.tx,
        y: transform.ty,
        panDistance: ear.panDistance,
        viewportCenterX: ear.viewportCenterX,
        body: ear.body || (of === "game" ? entity : undefined),
      });
    });
    return result;
  };
}

function compare(a: Ear, b: Ear) {
  return (
    a.entity! - b.entity! ||
    (a.seat ?? -1) - (b.seat ?? -1) ||
    (a.destination ?? -1) - (b.destination ?? -1)
  );
}

export class Listeners {
  private readonly choices: Record<Dimension, Partial<Record<ListenersOf, Selection>>> = {
    "2d": {},
    "3d": {},
  };
  private poses: Partial<Record<Dimension, LocatedListeners>> = {};
  private cache: Partial<Record<Dimension, LocatedListeners | null>> = {};
  private readonly game;
  private readonly presentation;
  private readonly readZones;
  private regions?: Zone[];
  private alpha = 1;
  private epoch = -1;
  private restored = -1;
  private presentationRestore = -1;
  constructor(
    private readonly app: App,
    private readonly spatial?: typeof spatialAudio3D,
  ) {
    const readers = (world: World, of: ListenersOf) => ({
      "2d": planar(world, of),
      "3d": spatial?.listeners(world, of),
    });
    this.readZones = spatial && [spatial.zones(app.world)];
    if (spatial && app.hasPresentation) this.readZones!.push(spatial.zones(app.presentation));
    this.game = readers(app.world, "game");
    this.presentation = app.hasPresentation ? readers(app.presentation, "presentation") : undefined;
  }

  reset() {
    this.poses = {};
    this.cache = {};
    this.regions = undefined;
    this.epoch = this.app.timelineEpoch;
    this.restored = this.app.world.restoreCount;
    if (this.app.hasPresentation) this.presentationRestore = this.app.presentation.restoreCount;
  }

  sample(alpha: number) {
    this.alpha = alpha;
    this.cache = {};
    this.regions = undefined;
  }

  zones() {
    this.sync();
    if (!this.regions) {
      const zones: Zone[] = [];
      for (const read of this.readZones ?? []) read(this.alpha, zones);
      this.regions = zones.sort((a, b) => a.priority - b.priority || b.entity - a.entity);
    }
    return this.regions;
  }

  private sync() {
    if (
      this.epoch !== this.app.timelineEpoch ||
      this.restored !== this.app.world.restoreCount ||
      (this.app.hasPresentation && this.presentationRestore !== this.app.presentation.restoreCount)
    )
      this.reset();
  }

  submit(
    dimension: Dimension,
    poses: readonly (ListenerPose2D | ListenerPose3D)[] | null,
    mode: ListenMode,
  ) {
    this.sync();
    if (poses === null) delete this.poses[dimension];
    else this.poses[dimension] = submitted(poses, mode, dimension);
    delete this.cache[dimension];
  }

  actors(
    dimension: Dimension,
    ids: readonly (EntityId | ListenerTarget)[] | null,
    mode: ListenMode,
    of: ListenersOf,
  ) {
    if (!ids) {
      delete this.choices[dimension][of];
    } else {
      if (!ids.length) throw new Error("[audio] listenToMany needs at least one listener");
      if (mode !== "nearest" && mode !== "viewport-pan")
        throw new Error("[audio] invalid listener mode");
      const targets = ids.map((id): ListenerTarget => {
        if (typeof id === "number") return { entity: id };
        const center = id.viewportCenterX ?? 0.5;
        if (!(center >= 0 && center <= 1))
          throw new RangeError("[audio] viewportCenterX must be between 0 and 1");
        return { ...id };
      });
      const previous = this.choices[dimension][of];
      if (
        previous?.kind === "actors" &&
        previous.mode === mode &&
        previous.targets.length === targets.length &&
        targets.every(
          ({ entity, viewportCenterX }, i) =>
            entity === previous.targets[i]!.entity &&
            viewportCenterX === previous.targets[i]!.viewportCenterX,
        )
      )
        return;
      this.choices[dimension][of] = { kind: "actors", targets, mode };
    }
    delete this.cache[dimension];
  }

  views(targets: readonly ListeningView[] | null, mode: ListenMode) {
    if (!this.spatial) throw new Error("[audio] enable spatial3D before selecting a view");
    if (targets?.length === 0) throw new Error("[audio] select at least one view");
    for (const of of ["presentation", "game"] as const) {
      const selected = targets?.filter((t) => t.world === of).map((t) => ({ ...t }));
      if (selected?.length) this.choices["3d"][of] = { kind: "views", targets: selected, mode };
      else if (this.choices["3d"][of]?.kind === "views") delete this.choices["3d"][of];
    }
    delete this.cache["3d"];
  }

  get(dimension: Dimension) {
    this.sync();
    if (dimension === "3d" && !this.spatial)
      throw new Error("[audio] enable spatial3D for positioned 3D playback");
    if (this.poses[dimension]) return this.poses[dimension];
    if (this.cache[dimension] === undefined) {
      this.cache[dimension] =
        this.resolve(dimension, "presentation") ?? this.resolve(dimension, "game") ?? null;
    }
    return this.cache[dimension] ?? undefined;
  }

  private resolve(dimension: Dimension, of: ListenersOf): LocatedListeners | undefined {
    const choice = this.choices[dimension][of];
    if (choice?.kind === "views") {
      const listeners = choice.targets.flatMap(
        (target) => this.spatial!.view(this.app, target) ?? [],
      );
      return { listeners: listeners.sort(compare), mode: choice.mode };
    }
    const readers = of === "game" ? this.game : this.presentation;
    const available = readers?.[dimension]?.(this.alpha) ?? [];
    if (!choice)
      return available.length ? { listeners: available.sort(compare), mode: "nearest" } : undefined;
    const listeners: Ear[] = [];
    for (const target of choice.targets) {
      const ear = available.find((e) => e.entity === target.entity);
      if (ear)
        listeners.push({ ...ear, viewportCenterX: target.viewportCenterX ?? ear.viewportCenterX });
    }
    if (dimension === "3d") return { listeners: listeners.sort(compare), mode: choice.mode };
    if (listeners.length) choice.last = { listeners, mode: choice.mode };
    return choice.last;
  }
}
