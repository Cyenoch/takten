import type { AnyDataComponentDef } from "@takten/ecs";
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
  checkData,
  type AnimationData,
  type Blend,
  type ClipData,
  type MachineData,
  type SkinData,
  type SkinSetData,
} from "./data";
import { Animations, TextServiceKey, makeShelfLoader, type TextEffectReader } from "./layer";
import { loadDefinedMachine, loadMachine, type Machine } from "./machine";
import {
  isDefinedMachine,
  type AnyDefinedMachine,
  type MachineParamsOf,
  type MachineParamsSchema,
} from "./machineDef";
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
  /** The loaded asset; throws if it has not finished loading. */
  clipOf(handle: number): Clip;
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
  ) {
    this.files = assets.setLoader<T>(
      kind,
      makeShelfLoader(dataKind, this.defined, load, readText, readInSteps),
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
      return value;
    });
  }

  replaceRaw(name: string, source: object, make: () => T, bringOver?: (value: T) => void): number {
    return this.files.replace(name, () => {
      const value = make();
      bringOver?.(value);
      this.defined.set(name, { key: source, value });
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
  const clips = new Shelf<Clip>(
    "animation",
    "clip",
    assets,
    (data, name) => loadClip(name, data as ClipData, context),
    readText,
    true,
  );
  const machines = new Shelf<Machine>(
    "stateMachine",
    "machine",
    assets,
    (data, name) => loadMachine(name, data as MachineData, stepDt, (clip) => clips.handle(clip)),
    readText,
    true,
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

  const registerDefinedMachine = (name: string, def: AnyDefinedMachine): number =>
    machines.defineRaw(name, def, () =>
      loadDefinedMachine(name, def, stepDt, (clip) => clips.handle(clip)),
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
        const handle = clips.replace(name, data, (next) => {
          const old = clips.peek(clips.handle(name));
          if (old)
            replacing.clip(clips.handle(name), old, next, (machine) => machines.get(machine));
        });
        revision++;
        return handle;
      },
      replaceMachine(name, data) {
        const bringOver = (next: Machine) => {
          const old = machines.peek(machines.handle(name));
          if (old) replacing.machine(machines.handle(name), old, next);
        };
        const handle = isDefinedMachine(data)
          ? machines.replaceRaw(
              name,
              data,
              () => loadDefinedMachine(name, data, stepDt, (clip) => clips.handle(clip)),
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
      machineOf: (handle) => machines.get(handle),
      peekMachine: (handle) => machines.peek(handle),
      skinOf: (handle) => skins.get(handle),
      skinSetOf: (handle) => skinSets.get(handle),
      resolveAsset,
    },
  };
}
