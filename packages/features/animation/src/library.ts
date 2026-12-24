import type { AnyDataComponentDef, EntityId, World } from "@takten/ecs";
import type { AssetsApi, LoaderBinding } from "@takten/assets";
import { DEFAULT_BUSES, type Buses } from "@takten/audio";
import type { App } from "@takten/core";
import { hashString } from "@takten/math";
import type { NameList } from "@takten/scene/runtime";
import { Transform2D } from "@takten/transform";
import { fieldOutput } from "@takten/tween";

import {
  loadClip,
  trackPath,
  type Channel,
  type Clip,
  type ClipContext,
  type TrackPath,
} from "./clip";
import type { AnimationEventDef } from "./clipDoc";
import type { ParameterDocs } from "./condition";
import {
  ANIMATION_DATA_VERSION,
  checkData,
  type AnimationData,
  type Blend,
  type ClipData,
  type MachineData,
  type SkinData,
  type SkinSetData,
} from "./data";
import { Animations, TextServiceKey, makeShelfLoader, type TextEffectReader } from "./layer";
import { clipsOf, loadDefinedMachine, loadMachine, loopModeOfState, type Machine } from "./machine";
import {
  isDefinedMachine,
  type AnyDefinedMachine,
  type MachineParamsOf,
  type MachineParamsSchema,
} from "./machineDef";
import type { ModelBindingData } from "./modelData";
import { takeKey, type ClipRef3D } from "./layerSource";
import { planLayers } from "./layerPlan";
import { machineModel, shareModelTables } from "./modelLibrary";
import { rootOf } from "./modelPose";
import { partId } from "./parts";
import { createReplacing } from "./replace";
import { AXES } from "./rootMotion";
import { loadSkin, type Skin } from "./skinData";
import { loadSkinSet, SkinSet, type LoadedSkinSet } from "./skinSet";

export { Animations };

declare const PARAMETERS: unique symbol;
/** Handle of a state machine that remembers its parameters for the compiler. */
export type MachineHandle<P extends MachineParamsSchema = ParameterDocs> = number & {
  readonly [PARAMETERS]?: P;
};

/** Parameters of the project's state machines by path. The build fills it, see `machineTypes`. */
export interface MachineParameterMap {}

/** Ordered layer names and their machine paths, supplied by the project declarations. */
export interface MachineLayerMap {}

type ParametersOf<N extends string> = N extends keyof MachineParameterMap
  ? Extract<MachineParameterMap[N], ParameterDocs>
  : ParameterDocs;

/**
 * Clips, state machines and skins by name. A name is a file path, or whatever the game passed to a `define`
 * function. Handles depend only on the name, so they are safe in components.
 */
export interface AnimationsApi {
  /**
   * Handle of a clip; loads the file on first use. One whose whole path is in the code is there before step 0; await
   * `assets.whenLoaded([handle])` before playing one that needs a subpackage, or whose path is put together at runtime.
   */
  clip(name: string): number;
  /** The path of a file or a named `defineMachine` gives a handle that knows its parameters. */
  machine<M extends AnyDefinedMachine>(machine: M): MachineHandle<MachineParamsOf<M>>;
  machine<N extends string>(name: N): MachineHandle<ParametersOf<N>>;
  skin(name: string): number;
  /** Loads the images and meshes of the set with it. */
  skinSet(name: string): number;
  /**
   * Adds compiled data (`compileClip` of `@takten/animation/documents`); it can be played at once. Defining a name
   * again differently throws.
   */
  defineClip(name: string, data: ClipData): number;
  defineMachine<M extends AnyDefinedMachine>(machine: M): MachineHandle<MachineParamsOf<M>>;
  defineMachine<M extends AnyDefinedMachine>(
    name: string,
    machine: M,
  ): MachineHandle<MachineParamsOf<M>>;
  defineMachine<P extends ParameterDocs>(name: string, data: MachineData<P>): MachineHandle<P>;
  defineSkin(name: string, data: SkinData): number;
  defineSkinSet(name: string, data: SkinSetData): number;
  /**
   * Like `defineClip`, for a clip that may be in use, e.g. while it is edited. Not during a step; the next
   * one shows it. Whatever is past the end of the new clip goes to its end, and what had finished goes on if the new
   * one is longer. A loop mode that does not fit a blend space in use is refused.
   */
  replaceClip(name: string, data: ClipData): number;
  /** Inspect the effective rig of each actor in both Worlds before publishing a replacement. */
  proposedModels(
    clips: ReadonlyMap<string, ClipData>,
    inspect: (world: World, entity: EntityId, model: ModelBindingData) => void,
    linked?: ReadonlyMap<string, MachineData>,
  ): void;
  /** Validate linked clips and machines together, then publish them under one revision. */
  replaceClips(
    clips: ReadonlyMap<string, ClipData>,
    linked?: ReadonlyMap<string, MachineData>,
  ): void;
  /**
   * The same for a machine. Its clips must have loaded if it is in use. States, parameters and the goal of `travel`
   * go on under their names. An entity whose state is gone starts over, with its parameters as they are.
   */
  replaceMachine(name: string, data: MachineData | AnyDefinedMachine): number;
  /** The same for a skin. Meshes show it in the next frame. */
  replaceSkin(name: string, data: SkinData): number;
  /** The same for a skin set. Whoever wears it gets it in the next step. */
  replaceSkinSet(name: string, data: SkinSetData): number;
  /** Goes up with everything that is replaced, for caches. */
  readonly revision: number;
  /** @internal */
  readonly hasModelClips: boolean;
  /** The loaded asset; throws if it has not finished loading. */
  clipOf(handle: number): Clip;
  peekClip(handle: number): Clip | undefined;
  machineOf(handle: number): Machine;
  /** Undefined until it has loaded. */
  peekMachine(handle: number): Machine | undefined;
  skinOf(handle: number): Skin;
  skinSetOf(handle: number): LoadedSkinSet;
  /** For `loadScene`: handles of every asset kind, part ids for the kind `part`. */
  resolveAsset(kind: string, path: string): number;
}

export interface AnimationLibraryOptions {
  /** Events that clips may send. */
  readonly events?: readonly AnimationEventDef[];
  /**
   * Loads the text of a compiled file by the path of its source, e.g. `platform.fetchText`. Not needed if everything
   * is defined in code.
   */
  readonly readText?: TextEffectReader;
  /** The ones given to `audioPlugin`. */
  readonly buses?: Buses<string>;
  /** The lists the project gave its registry, e.g. `{ layer: layerNames }`, for clips that animate named fields. */
  readonly names?: Readonly<Record<string, NameList>>;
  /** Resolved takes for TS-defined machines, from the same delivered model generation. */
  readonly modelTake?: (ref: Exclude<ClipRef3D, string>) => ModelBindingData | undefined;
  /** TS-as-Data state machines (`defineMachine` / `extendMachine`) to register synchronously at startup. */
  readonly machines?: readonly AnyDefinedMachine[] | Readonly<Record<string, AnyDefinedMachine>>;
}

/** One asset kind: compiled files loaded by the asset system next to data defined in code. */
class Shelf<T> {
  private readonly defined = new Map<
    string,
    { readonly key: string | object; readonly value: T }
  >();
  private readonly files: LoaderBinding<T>;

  constructor(
    private readonly kind: string,
    private readonly dataKind: AnimationData["kind"],
    private readonly assets: AssetsApi,
    private readonly load: (data: AnimationData, name: string) => T,
    readText: AnimationLibraryOptions["readText"],
    readInSteps: boolean,
    private readonly installed?: (name: string, value: T) => void,
  ) {
    this.files = assets.setLoader<T>(
      kind,
      makeShelfLoader(
        dataKind,
        this.defined,
        (data, name) => {
          const value = load(data, name);
          installed?.(name, value);
          return value;
        },
        readText,
        readInSteps,
      ),
    );
  }

  handle(name: string): number {
    return this.assets.byPath(this.kind, name);
  }

  define(name: string, data: AnimationData): number {
    const text = JSON.stringify(data);
    const known = this.defined.get(name);
    if (known && known.key !== text) {
      throw new Error(`[animation] ${this.kind} "${name}" is already defined differently`);
    }
    return known ? this.handle(name) : this.replace(name, data);
  }

  defineRaw(name: string, source: object, make: () => T): number {
    const known = this.defined.get(name);
    if (known && known.key !== source) {
      throw new Error(`[animation] ${this.kind} "${name}" is already defined differently`);
    }
    return known ? this.handle(name) : this.replaceRaw(name, source, make);
  }

  /** `bringOver` is called before the new value takes the place of the old one, and can refuse by throwing. */
  replace(name: string, data: AnimationData, bringOver?: (value: T) => void): number {
    return this.files.replace(name, () => {
      const value = this.load(checkData(data, name, this.dataKind), name);
      bringOver?.(value);
      this.defined.set(name, { key: JSON.stringify(data), value });
      this.installed?.(name, value);
      return value;
    });
  }

  replaceRaw(
    name: string,
    source: string | object,
    make: () => T,
    bringOver?: (value: T) => void,
  ): number {
    return this.files.replace(name, () => {
      const value = make();
      bringOver?.(value);
      this.defined.set(name, { key: source, value });
      this.installed?.(name, value);
      return value;
    });
  }

  /** Undefined until it has loaded. */
  peek(handle: number): T | undefined {
    return this.files.get(handle);
  }

  get(handle: number): T {
    const value = this.peek(handle);
    if (value !== undefined) return value;
    const status = this.assets.status(handle);
    const reason = status.state === "failed" ? status.error.message : "it is still loading";
    throw new Error(
      `[animation] ${this.kind} "${this.assets.nameOf(handle)}" cannot be used: ${reason}; await assets.whenLoaded([handle]) before the step that uses it, e.g. if its path is put together at runtime`,
    );
  }

  release(): void {
    this.files.release();
  }
}

export function createAnimations(
  app: App,
  assets: AssetsApi,
  options: AnimationLibraryOptions,
): { readonly api: AnimationsApi; readonly release: () => void } {
  const { world, stepDt } = app;
  const { events = [], readText, buses = DEFAULT_BUSES, names = {} } = options;
  const { presentationComponents: components } = app;

  const channels = new Map<string, Channel>();
  const channel = (at: TrackPath, def: AnyDataComponentDef, blend: Blend): Channel => {
    const path = trackPath(at);
    let known = channels.get(path);
    if (!known) {
      const output = app.components.has(def.name) ? fieldOutput(world, def, at.field) : undefined;
      const axis = at.component === Transform2D.name ? AXES.find((a) => a === at.field) : undefined;
      channels.set(
        path,
        (known = {
          path,
          key: hashString(path),
          part: partId(at.part),
          component: def,
          field: at.field,
          output,
          presentationOutput: app.hasPresentation
            ? fieldOutput(app.presentation, def, at.field)
            : undefined,
          blend,
          axis,
        }),
      );
    }
    return known;
  };

  const resolveAsset = (kind: string, path: string): number => {
    if (kind === "part") return partId(path);
    if (kind === "sequence") return assets.sequence(path);
    if (kind === "string") {
      const text = app.tryGet(TextServiceKey);
      if (!text?.pin) {
        throw new Error('[animation] Text2D "string" asset requires textPlugin() in the App');
      }
      return text.pin(path);
    }
    return assets.byPath(kind, path);
  };

  const context: ClipContext = {
    components,
    events,
    names,
    assets,
    buses,
    stepDt,
    resolveAsset,
    hasPlugin: (name) => app.plugins.includes(name),
    channel,
  };
  let hasModelClips = false;
  const share = shareModelTables();
  const loadedMachines = new Map<string, Machine>();
  function linkHandles(machine: Machine): Machine {
    return machine.layers?.length
      ? {
          ...machine,
          ...(options.modelTake && { modelTake: options.modelTake }),
          handles: machine.layers.map((layer, i) => {
            if (layer.machine === machine.name)
              throw new Error(machine.name + "/layers/" + i + "/machine: recursive layer");
            return machines.handle(layer.machine);
          }),
        }
      : machine;
  }
  function checkMachine(machine: Machine): Machine {
    const next = linkHandles(machine);
    const peek = (handle: number) => clips.peek(handle);
    const proposed = (handle: number) =>
      assets.nameOf(handle) === next.name ? next : machines.peek(handle);
    machineModel(next, peek);
    planLayers(next, proposed, peek, false);
    for (const current of loadedMachines.values())
      if (
        current.name !== next.name &&
        current.layers?.some((layer) => layer.machine === next.name)
      )
        planLayers(current, proposed, peek, false);
    return next;
  }
  function resolveTake(name: string, data?: MachineData) {
    return (ref: Exclude<ClipRef3D, string>) => {
      const model = data?.takes?.[takeKey(ref)] ?? options.modelTake?.(ref);
      if (
        !model ||
        model.source !== ref.library ||
        (ref.binding && ref.binding !== model.scene.name) ||
        (model.take.name !== ref.take && model.take.id !== ref.take)
      )
        throw new Error(name + ": unresolved take " + takeKey(ref));
      const clip = share(
        loadClip(
          name + "#" + ref.take,
          {
            version: ANIMATION_DATA_VERSION,
            kind: "clip",
            model,
            loop: ref.loop === "loop" ? "loop" : "none",
          },
          context,
        ),
      );
      hasModelClips = true;
      return clip;
    };
  }
  const clips = new Shelf<Clip>(
    "animation",
    "clip",
    assets,
    (data, name) => {
      const clip = share(loadClip(name, data as ClipData, context));
      if (clip.model?.rootMotion) rootOf(clip.model);
      for (const machine of loadedMachines.values()) {
        const proposed = (handle: number) =>
          assets.nameOf(handle) === name ? clip : clips.peek(handle);
        machineModel(machine, proposed);
        planLayers(machine, (id) => machines.peek(id), proposed, false);
      }
      if (clip.model) hasModelClips = true;
      return clip;
    },
    readText,
    true,
  );
  const machines = new Shelf<Machine>(
    "stateMachine",
    "machine",
    assets,
    (data, name) =>
      checkMachine(
        loadMachine(
          name,
          data as MachineData,
          stepDt,
          (clip) => clips.handle(clip),
          resolveTake(name, data as MachineData),
        ),
      ),
    readText,
    true,
    (name, machine) => loadedMachines.set(name, machine),
  );
  const skins = new Shelf<Skin>(
    "skin",
    "skin",
    assets,
    (data, name) => loadSkin(name, data as SkinData),
    readText,
    // Only what draws does.
    false,
  );
  const skinSets = new Shelf<LoadedSkinSet>(
    "skinSet",
    "skinSet",
    assets,
    (data, name) => loadSkinSet(name, data as SkinSetData, resolveAsset),
    readText,
    true,
  );
  let revision = 0;
  const replacing = createReplacing(world, (handle) => clips.get(handle));
  const presentation = app.hasPresentation
    ? createReplacing(app.presentation, (handle) => clips.get(handle))
    : undefined;

  function stageMachines(linked?: ReadonlyMap<string, MachineData>) {
    const staged = new Map<number, Machine>();
    for (const [name, data] of linked ?? []) {
      const machine = loadMachine(
        name,
        checkData(data, name, "machine"),
        stepDt,
        (clip) => clips.handle(clip),
        resolveTake(name, data),
      );
      staged.set(machines.handle(name), linkHandles(machine));
    }
    return { staged, proposedMachine: (id: number) => staged.get(id) ?? machines.peek(id) };
  }

  function replaceClips(
    changes: ReadonlyMap<string, ClipData>,
    linked?: ReadonlyMap<string, MachineData>,
  ) {
    if (!changes.size && !linked?.size) return;
    const staged = new Map<string, { clip: Clip; key: string; dependencies: [string, string][] }>();
    for (const [name, data] of changes) {
      const dependencies: [string, string][] = [];
      const clip = share(
        loadClip(name, checkData(data, name, "clip"), {
          ...context,
          resolveAsset(kind, path) {
            const handle = resolveAsset(kind, path);
            if (kind !== "part" && kind !== "string") dependencies.push([kind, path]);
            return handle;
          },
        }),
      );
      if (clip.model?.rootMotion) rootOf(clip.model);
      staged.set(name, { clip, key: JSON.stringify(data), dependencies });
    }
    const proposed = (handle: number) =>
      staged.get(assets.nameOf(handle))?.clip ?? clips.peek(handle);
    const { staged: nextMachines, proposedMachine } = stageMachines(linked);
    const closure = new Map(loadedMachines);
    for (const machine of nextMachines.values()) closure.set(machine.name, machine);
    for (const machine of closure.values()) {
      machineModel(machine, proposed);
      planLayers(machine, proposedMachine, proposed, !!linked?.has(machine.name));
      for (const state of machine.states) {
        const handles = clipsOf(state.motion);
        if (handles.some((handle) => staged.has(assets.nameOf(handle))) && handles.every(proposed))
          loopModeOfState(machine, state, (handle) => proposed(handle)!);
      }
    }

    if (hasModelClips || Array.from(staged.values()).some(({ clip }) => clip.model)) {
      replacing.validateModels(app, proposed, proposedMachine);
      presentation?.validateModels(app, proposed, proposedMachine);
    }

    const migrations = [];
    for (const [handle, next] of nextMachines) {
      const old = machines.peek(handle);
      if (!old) continue;
      migrations.push(replacing.prepareMachine(handle, old, next, (id) => proposed(id)!));
      migrations.push(presentation?.prepareMachine(handle, old, next, (id) => proposed(id)!));
    }
    // Claim every handle before any replacement. Only the registry can check for collisions.
    const pending = Array.from(staged, ([name, entry]) => {
      const handle = clips.handle(name);
      return { name, handle, old: clips.peek(handle), ...entry };
    });
    for (const { name, key, clip, dependencies } of pending) {
      clips.replaceRaw(name, key, () => {
        // Register the pre-resolved dependencies in this file's own asset scope.
        for (const [kind, path] of dependencies) resolveAsset(kind, path);
        return clip;
      });
      if (clip.model) hasModelClips = true;
    }
    for (const migrate of migrations) migrate?.();
    for (const machine of nextMachines.values()) {
      machines.replaceRaw(machine.name, JSON.stringify(linked!.get(machine.name)), () => {
        for (const state of machine.states)
          for (const clip of clipsOf(state.motion)) clips.handle(assets.nameOf(clip));
        return linkHandles(machine);
      });
    }
    for (const { handle, old, clip } of pending) {
      if (!old) continue;
      replacing.clip(handle, old, clip, (machine) => machines.get(machine));
      presentation?.clip(handle, old, clip, (machine) => machines.get(machine));
    }
    revision++;
  }

  const registerDefinedMachine = (name: string, def: AnyDefinedMachine): number =>
    machines.defineRaw(name, def, () =>
      checkMachine(
        loadDefinedMachine(name, def, stepDt, (clip) => clips.handle(clip), resolveTake(name)),
      ),
    );

  if (options.machines) {
    const entries = Array.isArray(options.machines)
      ? options.machines.map((m) => {
          if (!isDefinedMachine(m) || typeof m.name !== "string" || m.name.trim().length === 0) {
            throw new Error(
              "[animation] animationPlugin({ machines: [...] }) requires named machines from defineMachine(name, config); pass a { name: machine } record for unnamed machines",
            );
          }
          return [m.name, m] as const;
        })
      : Object.entries(options.machines);
    const seen = new Set<string>();
    for (const [machineName, def] of entries) {
      if (!isDefinedMachine(def)) {
        throw new Error(
          `[animation] animationPlugin({ machines }): "${machineName}" must be created with defineMachine`,
        );
      }
      if (seen.has(machineName)) {
        throw new Error(
          `[animation] animationPlugin({ machines }): duplicate machine name "${machineName}"`,
        );
      }
      seen.add(machineName);
      registerDefinedMachine(machineName, def);
    }
  }

  const machineNameOf = (def: AnyDefinedMachine): string => {
    if (typeof def.name !== "string" || def.name.trim().length === 0) {
      throw new Error(
        "[animation] machine definition has no name; pass defineMachine(name, config) or anim.defineMachine(name, machine)",
      );
    }
    return def.name;
  };

  return {
    release() {
      for (const shelf of [clips, machines, skins, skinSets]) shelf.release();
    },
    api: {
      clip: (name) => clips.handle(name),
      machine: ((nameOrDef: string | AnyDefinedMachine) =>
        typeof nameOrDef === "string"
          ? machines.handle(nameOrDef)
          : registerDefinedMachine(
              machineNameOf(nameOrDef),
              nameOrDef,
            )) as AnimationsApi["machine"],
      skin: (name) => skins.handle(name),
      skinSet: (name) => skinSets.handle(name),
      defineClip: (name, data) => clips.define(name, data),
      replaceClip(name, data) {
        replaceClips(new Map([[name, data]]));
        return clips.handle(name);
      },
      proposedModels(changes, inspect, linked) {
        const proposed = (handle: number) => {
          const name = assets.nameOf(handle);
          const candidate = changes.get(name);
          if (!candidate) return clips.peek(handle);
          return candidate.model ? { name, model: candidate.model } : { name };
        };
        const { proposedMachine: current } = stageMachines(linked);
        const simulation = replacing.validateModels(app, proposed, current);
        const portraits = presentation?.validateModels(app, proposed, current);
        for (const [entity, model] of simulation) inspect(world, entity, model);
        if (portraits)
          for (const [entity, model] of portraits) inspect(app.presentation, entity, model);
      },
      replaceClips,
      replaceMachine(name, data) {
        const bringOver = (next: Machine) => {
          const handle = machines.handle(name);
          const old = machines.peek(handle);
          if (!old) return;
          if (hasModelClips) {
            const proposed = (id: number) => (id === handle ? next : machines.peek(id));
            const current = (id: number) => clips.peek(id);
            replacing.validateModels(app, current, proposed);
            presentation?.validateModels(app, current, proposed);
          }
          const migrate = replacing.prepareMachine(handle, old, next);
          const migratePresentation = presentation?.prepareMachine(handle, old, next);
          migrate?.();
          migratePresentation?.();
        };
        const handle = isDefinedMachine(data)
          ? machines.replaceRaw(
              name,
              data,
              () =>
                checkMachine(
                  loadDefinedMachine(
                    name,
                    data,
                    stepDt,
                    (clip) => clips.handle(clip),
                    resolveTake(name),
                  ),
                ),
              bringOver,
            )
          : machines.replace(name, data, bringOver);
        revision++;
        return handle;
      },
      replaceSkin(name, data) {
        const handle = skins.replace(name, data);
        revision++;
        return handle;
      },
      replaceSkinSet(name, data) {
        const handle = skinSets.replace(name, data);
        revision++;
        const worn = world.query(SkinSet);
        const [s] = worn.cursors;
        for (let i = 0, n = worn.count(); i < n; i++) {
          worn.seek(i);
          if (s.shown === handle) s.shown = 0;
        }
        return handle;
      },
      get hasModelClips() {
        return hasModelClips;
      },
      get revision() {
        return revision;
      },
      defineMachine: ((
        nameOrDef: string | AnyDefinedMachine,
        data?: MachineData | AnyDefinedMachine,
      ) => {
        if (typeof nameOrDef !== "string") {
          return registerDefinedMachine(machineNameOf(nameOrDef), nameOrDef);
        }
        if (isDefinedMachine(data)) {
          return registerDefinedMachine(nameOrDef, data);
        }
        return machines.define(nameOrDef, data as MachineData);
      }) as AnimationsApi["defineMachine"],
      defineSkin: (name, data) => skins.define(name, data),
      defineSkinSet: (name, data) => skinSets.define(name, data),
      clipOf: (handle) => clips.get(handle),
      peekClip: (handle) => clips.peek(handle),
      machineOf: (handle) => machines.get(handle),
      peekMachine: (handle) => machines.peek(handle),
      skinOf: (handle) => skins.get(handle),
      skinSetOf: (handle) => skinSets.get(handle),
      resolveAsset,
    },
  };
}
