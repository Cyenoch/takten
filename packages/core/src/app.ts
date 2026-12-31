import {
  createSchedule,
  createWorld,
  type AnyComponentDef,
  type AnyDataComponentDef,
  type AnyEventDef,
  type AnyRelationDef,
  type AnyResourceDef,
  type ComponentLifecycleHandlers,
  type ComponentSchema,
  type EntityId,
  type EventDef,
  type ObserveOptions,
  type ReadonlyCursor,
  type Schedule,
  type SystemFn,
  type TagDef,
  type TagLifecycleHandlers,
  type World,
} from "@takten/ecs";
import { Context, Effect, Exit, type Fiber, FiberSet, Layer, Option, Scope } from "effect";

import {
  CapacityError,
  CapacityTracker,
  capacityOwnerOf,
  explainOverflow,
  resourceOwnerOf,
  type BudgetBinding,
  type BudgetReader,
  type BudgetUnit,
  type BudgetUse,
  type BudgetWarningListener,
  type CapacityInspection,
} from "./capacity";
import { AppBuildError, type Capabilities, type Provided, type ProvideSpec } from "./contract";
import { OnceListener, type OnceHandler, type OnceOptions } from "./onceEvents";
import { createSandboxRegistry, SandboxRegistry, type SandboxRegistryApi } from "./sandbox";
import { Time, type FrameInfo } from "./time";
import {
  attachAppSystemHmr,
  createEmptyPluginBaseline,
  type HotSwapPluginResult,
  type HotSwapSystemEntry,
  type HotSwapSystemsOptions,
  type HotSwapSystemsResult,
  type PluginBuildBaseline,
  type RegisteredSystemSlot,
  type SystemSourceMeta,
} from "./systemHmr";
import { TimeControl } from "./timeControl";
import {
  formatUnconsumedError,
  UnconsumedEventTracker,
  type UnconsumedEventHandler,
  type UnconsumedEventReport,
  type UnconsumedEventsOption,
} from "./unconsumedEvents";

class UnconsumedEventError extends Error {}

/** @internal */
const devAttachSystemHmr = process.env.NODE_ENV !== "production" ? attachAppSystemHmr : undefined;
const devCreateEmptyPluginBaseline =
  process.env.NODE_ENV !== "production" ? createEmptyPluginBaseline : undefined;

/** Service key exposing the `App` currently being built to backend and feature layers. */
export class CurrentApp extends Context.Service<CurrentApp, App>()("@takten/core/CurrentApp") {}

declare const PluginTypeId: unique symbol;

/** A feature: registers components, systems and service layers. */
export interface Plugin<out E = never, out R = never, out Out = never> {
  readonly [PluginTypeId]?: {
    readonly _E: () => E;
    readonly _R: () => R;
    readonly _Out: () => Out;
  };
  readonly name: string;
  /** Shared plugins installed before build, also visible while a host default is pending. */
  readonly includes?: readonly Plugin[];
  /** Plugins that must be added before this one. */
  readonly requires?: readonly string[];
  build(b: AnyAppBuilder): void;
}

export type AnyPlugin = Plugin<any, any, any>;
export type AnyAppBuilder = AppBuilder<any, any, any>;

/** Without `maxEntities` in the options. */
export const DEFAULT_MAX_ENTITIES = 4096;

/** Default soft memory ceiling (`512 MiB`) when scene assets are pinned during an Editor Play session. */
export const DEFAULT_PIN_SCENE_ASSETS_MAX_BYTES = 512 * 1024 * 1024;

/**
 * Explicit runtime execution phase of an `App`:
 * - `"playing"`: live simulation + presentation.
 * - `"paused_idle"`: paused display loop (`alpha = 1`, zero gameplay frame callbacks, zero `onceEvent` delivery).
 * - `"stepping_once"`: single-step inspection (`F10`, `alpha = 1`, delivers single step's `onceEvent`s, skips gameplay frame callbacks).
 * - `"scrub_resim"`: silent timeline catch-up re-simulation (`alpha = 1`, `OnceListener` advances watermark silently).
 */
export type AppExecutionPhase = "playing" | "paused_idle" | "stepping_once" | "scrub_resim";

/** Distinguishes pure viewport/gizmo presentation callbacks from gameplay side-effect callbacks (saves, analytics, RPC). */
export type FrameCallbackKind = "gameplay" | "presentation";

export interface FrameOptions {
  readonly order?: number;
  readonly kind?: FrameCallbackKind;
}

export interface FrameCallOptions {
  readonly owner?: string;
  readonly timestampMs?: number;
  readonly cycleId?: number;
}

export interface PinSceneAssetsOptions {
  readonly maxBytes?: number;
}

export type TimelineSeekHandler = (deltaSteps: number) => void;

/** Identifies which World owns an entity ID across simulation (`"game"`) and presentation (`"presentation"`). */
export type WorldTag = "game" | "presentation";

/** Full cross-World entity identity pairing a World tag with a complete generational `EntityId`. */
export interface WorldRef {
  readonly world: WorldTag;
  readonly entity: EntityId;
}

interface TimeView {
  step: number;
  dt: number;
  elapsed: number;
}

export interface AppOptions {
  readonly maxEntities?: number;
  /**
   * Room for entities that only show the game, in a World of their own: `app.presentation`. It has the components,
   * relations and resources of `app.world` plus any presentation-only components. Snapshots, state hashes, recordings
   * and restores only involve `app.world`. An entity id belongs to its World. Both Worlds can use the same id.
   */
  readonly presentationEntities?: number;
  readonly seed?: number;
  /** Simulation steps per second. */
  readonly stepRate?: number;
  /** Steps run at most per frame; any older backlog is dropped (single player only). */
  readonly maxStepsPerFrame?: number;
  /**
   * The app will snapshot / restore the World (rollback netcode, replay seeking, editor play-from-step).
   * Every simulation backend must then declare `rollback`.
   */
  readonly rollback?: boolean;
  /** Every simulation backend must be deterministic (lockstep, replays checked by hash). */
  readonly deterministic?: boolean;
  /**
   * Development check run before `world.events.clearAll()` at step end to catch emitted channels
   * with no reader (`drain`/`peek`) and no `onceEvent`/`onStepEvent` subscriber.
   * Default: checks `requireEvent(...)` channels and `onUnconsumedEvent` listeners when
   * `NODE_ENV !== "production"`, disabled in production.
   */
  readonly unconsumedEvents?: UnconsumedEventsOption;
  /**
   * Suspends 40-step old-scene asset unloading within the soft memory ceiling (`512 MiB` default)
   * so Editor Play timeline scrubbing across scene transitions never flashes unloaded textures.
   */
  readonly pinSceneAssets?: boolean | PinSceneAssetsOptions;
  /**
   * @internal
   * Host-seeded plugins mounted automatically when `createApp(options)` constructs an `AppBuilder`.
   * Explicit `.use(plugin)` calls override a host-seeded plugin of the same name once.
   */
  readonly defaultPlugins?: readonly AnyPlugin[];
}

/** Ordered display callbacks. The default order (0) sees this frame's views before drawing. */
export const FRAME_ORDER = {
  input: -1008,
  bindings: -1007,
  /** Write the actor basis, animation parameters and one-shots. */
  poseInput: -1006,
  animation: -1005,
  modelPlayback: -1004,
  /** Read solved sockets and start effects for the current display. */
  sockets: -1003,
  effects: -1002,
  transforms: -1001,
  views: -1000,
  draw: 1000,
} as const;

/** Builds a simulation system once the World exists (so it can create its queries). */
export type SystemFactory = (app: App) => SystemFn;
/** Builds a per-frame presentation callback once the World exists. */
export type FrameFactory = (app: App) => (frame: FrameInfo) => void;
/** Runs before every simulation step, e.g. to write the sampled input into the Arena. */
export type StepHook = (app: App) => void;

export type AppComponentAddHandler<TSchema extends ComponentSchema = ComponentSchema> = (
  app: App,
  eid: EntityId,
  data: ReadonlyCursor<TSchema>,
) => void | (() => void);

export type AppComponentRemoveHandler<TSchema extends ComponentSchema = ComponentSchema> = (
  app: App,
  eid: EntityId,
  data: ReadonlyCursor<TSchema>,
) => void;

export type AppTagAddHandler = (app: App, eid: EntityId) => void | (() => void);
export type AppTagRemoveHandler = (app: App, eid: EntityId) => void;

export interface AppComponentLifecycleHandlers<TSchema extends ComponentSchema = ComponentSchema> {
  readonly onAdd?: AppComponentAddHandler<TSchema>;
  readonly onRemove?: AppComponentRemoveHandler<TSchema>;
}

export interface AppTagLifecycleHandlers {
  readonly onAdd?: AppTagAddHandler;
  readonly onRemove?: AppTagRemoveHandler;
}

interface ComponentObserverEntry {
  readonly def: AnyComponentDef;
  readonly handlers: AppComponentLifecycleHandlers<ComponentSchema> | AppTagLifecycleHandlers;
  readonly options?: ObserveOptions;
}

export const DEFAULT_PHASES = [
  "first",
  "input",
  "preUpdate",
  "update",
  "kinematicDrive",
  "characterMotion",
  "physics",
  "postUpdate",
  "last",
] as const;

interface SystemEntry {
  readonly phase: string;
  readonly name: string;
  readonly factory: SystemFactory;
  readonly owner: string;
  readonly meta?: SystemSourceMeta | undefined;
}

interface FrameEntry {
  readonly name: string;
  readonly order: number;
  readonly kind: FrameCallbackKind;
  readonly factory: FrameFactory;
}

interface StepHookEntry {
  readonly name: string;
  readonly factory: (app: App) => StepHook;
}

interface ProvideEntry {
  readonly plugin: string;
  readonly service?: Context.Key<any, unknown> | undefined;
  readonly backend?: string | undefined;
  readonly capabilities?: Capabilities | undefined;
  readonly layer: Layer.Layer<any, any, any>;
}

interface BuiltShell {
  readonly app: App;
  readonly provides: readonly ProvideEntry[];
  readonly systems: readonly SystemEntry[];
  readonly stepHooks: readonly StepHookEntry[];
  readonly observers: readonly ComponentObserverEntry[];
  readonly frames: readonly FrameEntry[];
  readonly startups: readonly ((app: App) => void)[];
}

function uniquePush<T extends { readonly name: string }>(list: T[], items: readonly T[]): void {
  for (const item of items) if (!list.includes(item)) list.push(item);
}

export class AppBuilder<out E = never, out R = never, out Out = CurrentApp | SandboxRegistry> {
  readonly options: AppOptions;
  private readonly plugins = new Map<string, AnyPlugin>();
  private readonly pendingDefaults = new Map<string, AnyPlugin>();
  private readonly overriddenDefaults = new Set<string>();
  private readonly overriddenServices = new Set<string>();
  private materializeUserProvideCount: number | undefined;
  private readonly phases: string[] = [...DEFAULT_PHASES];
  private readonly phaseOwners = new Map<string, string>(
    DEFAULT_PHASES.map((phase) => [phase, "(core)"]),
  );
  private readonly components: AnyComponentDef[] = [];
  private readonly presentationOnly: AnyComponentDef[] = [];
  private previewPresentationComponents = false;
  private readonly relations: AnyRelationDef[] = [];
  private readonly resources: AnyResourceDef[] = [Time];
  private readonly events: AnyEventDef[] = [];
  private readonly requiredEvents: AnyEventDef[] = [];
  private readonly systems: SystemEntry[] = [];
  private readonly frames: FrameEntry[] = [];
  private readonly stepHooks: StepHookEntry[] = [];
  private readonly observers: ComponentObserverEntry[] = [];
  private readonly startups: ((app: App) => void)[] = [];
  private readonly provides: ProvideEntry[] = [];
  private readonly pluginBaselines =
    process.env.NODE_ENV !== "production" ? new Map<string, PluginBuildBaseline>() : undefined;
  private currentPlugin = "(app)";

  private baselineOf(plugin = this.currentPlugin): PluginBuildBaseline | undefined {
    if (!devCreateEmptyPluginBaseline || !this.pluginBaselines) return undefined;
    let entry = this.pluginBaselines.get(plugin);
    if (!entry) {
      entry = devCreateEmptyPluginBaseline();
      this.pluginBaselines.set(plugin, entry);
    }
    return entry;
  }

  constructor(options: AppOptions = {}) {
    const { defaultPlugins, ...appOptions } = options;
    this.options = appOptions;
    if (defaultPlugins) {
      for (const plugin of defaultPlugins) {
        const existing = this.pendingDefaults.get(plugin.name);
        if (existing === plugin) continue;
        if (existing) throw new Error(`[app] two different plugins are named "${plugin.name}"`);
        this.assertRequires(plugin);
        this.pendingDefaults.set(plugin.name, plugin);
      }
    }
  }

  private assertRequires(plugin: AnyPlugin): void {
    for (const dep of plugin.requires ?? []) {
      if (!this.has(dep)) {
        throw new Error(`[app] plugin "${plugin.name}" requires "${dep}"; add "${dep}" first`);
      }
    }
  }

  private runPluginBuild(plugin: AnyPlugin): void {
    if (plugin.includes) {
      for (const dependency of plugin.includes) this.use(dependency);
    }
    const outer = this.currentPlugin;
    this.currentPlugin = plugin.name;
    if (process.env.NODE_ENV !== "production") {
      const base = this.baselineOf()!;
      base.includes = plugin.includes;
      for (const def of this.components) base.priorComponents.add(def.name);
      for (const def of this.presentationOnly) base.priorComponents.add(def.name);
      for (const def of this.relations) base.priorRelations.add(def.name);
      for (const p of this.provides) {
        if (p.service && p.backend !== undefined && p.capabilities) {
          base.priorServices.set(p.service.key, {
            backend: p.backend,
            capabilities: p.capabilities,
          });
        }
      }
    }
    try {
      plugin.build(this);
    } finally {
      this.currentPlugin = outer;
    }
  }

  private materializeDefaults(): void {
    if (this.pendingDefaults.size === 0) return;
    const defaults = [...this.pendingDefaults.values()];
    this.pendingDefaults.clear();

    const userPlugins = [...this.plugins.entries()];
    this.materializeUserProvideCount = this.provides.length;
    const userSystemCount = this.systems.length;
    const userStepHookCount = this.stepHooks.length;
    const userObserverCount = this.observers.length;
    const userFrameCount = this.frames.length;
    const userStartupCount = this.startups.length;

    const rotateTailToFront = <T>(list: T[], splitAt: number) => {
      if (splitAt > 0 && splitAt < list.length) {
        list.unshift(...list.splice(splitAt));
      }
    };

    let userProvideCount: number;
    try {
      for (const plugin of defaults) {
        // An earlier default may already have installed this dependency.
        this.use(plugin);
      }
      userProvideCount = this.materializeUserProvideCount;
    } finally {
      this.materializeUserProvideCount = undefined;
    }

    rotateTailToFront(this.provides, userProvideCount);
    rotateTailToFront(this.systems, userSystemCount);
    rotateTailToFront(this.stepHooks, userStepHookCount);
    rotateTailToFront(this.observers, userObserverCount);
    rotateTailToFront(this.frames, userFrameCount);
    rotateTailToFront(this.startups, userStartupCount);

    const userNames = new Set(userPlugins.map(([name]) => name));
    const defaultEntries = [...this.plugins.entries()].filter(([name]) => !userNames.has(name));
    this.plugins.clear();
    for (const [name, p] of defaultEntries) this.plugins.set(name, p);
    for (const [name, p] of userPlugins) this.plugins.set(name, p);
  }

  private computeOrderedProvides(
    provides: readonly ProvideEntry[],
    pluginMap: ReadonlyMap<string, AnyPlugin>,
    overriddenDefaults: ReadonlySet<string>,
  ): ProvideEntry[] {
    const n = provides.length;
    if (n <= 1) return [...provides];

    const transitive = (pluginName: string): ReadonlySet<string> => {
      const visited = new Set<string>();
      const stack = [...(pluginMap.get(pluginName)?.requires ?? [])];
      while (stack.length > 0) {
        const dep = stack.pop()!;
        if (visited.has(dep)) continue;
        visited.add(dep);
        for (const next of pluginMap.get(dep)?.requires ?? []) {
          if (!visited.has(next)) stack.push(next);
        }
      }
      return visited;
    };

    const depsCache = new Map<string, ReadonlySet<string>>();
    const depsOf = (pluginName: string): ReadonlySet<string> => {
      let deps = depsCache.get(pluginName);
      if (!deps) {
        deps = transitive(pluginName);
        depsCache.set(pluginName, deps);
      }
      return deps;
    };

    const adj: number[][] = Array.from({ length: n }, () => []);
    const inDegree = new Int32Array(n);
    const addEdge = (from: number, to: number) => {
      adj[from]!.push(to);
      inDegree[to]!++;
    };

    for (let i = 0; i < n; i++) {
      const pi = provides[i]!.plugin;
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const pj = provides[j]!.plugin;
        if (pi === pj && i < j) {
          addEdge(i, j);
          continue;
        }
        if (pj === "(app)") {
          if (i < j || overriddenDefaults.has(pi)) addEdge(i, j);
          continue;
        }
        if (depsOf(pj).has(pi)) {
          addEdge(i, j);
        }
      }
    }

    const rank = new Int32Array(n);
    const state = new Uint8Array(n);
    const computeRank = (u: number): number => {
      if (state[u] === 2) return rank[u]!;
      if (state[u] === 1) {
        throw new Error(`[app] plugin dependency cycle involving "${provides[u]!.plugin}"`);
      }
      state[u] = 1;
      let minRank = u;
      for (const v of adj[u]!) {
        const r = computeRank(v);
        if (r < minRank) minRank = r;
      }
      state[u] = 2;
      rank[u] = minRank;
      return minRank;
    };
    for (let i = 0; i < n; i++) computeRank(i);

    const ready: number[] = [];
    for (let i = 0; i < n; i++) {
      if (inDegree[i] === 0) ready.push(i);
    }
    const ordered: ProvideEntry[] = [];
    while (ready.length > 0) {
      let bestPos = 0;
      for (let k = 1; k < ready.length; k++) {
        const a = ready[k]!;
        const b = ready[bestPos]!;
        if (rank[a]! < rank[b]! || (rank[a]! === rank[b]! && a < b)) {
          bestPos = k;
        }
      }
      const u = ready.splice(bestPos, 1)[0]!;
      ordered.push(provides[u]!);
      for (const v of adj[u]!) {
        inDegree[v]!--;
        if (inDegree[v] === 0) ready.push(v);
      }
    }
    return ordered;
  }

  private orderProvides(): ProvideEntry[] {
    return this.computeOrderedProvides(this.provides, this.plugins, this.overriddenDefaults);
  }

  /** Adds a plugin. Adding the same plugin object twice is a no-op; two plugins with one name is an error. */
  use<PE = never, PR = never, POut = never>(
    plugin: Plugin<PE, PR, POut>,
  ): AppBuilder<E | PE, Exclude<R | PR, Out | POut>, Out | POut> {
    const existing = this.plugins.get(plugin.name);
    if (existing === plugin) {
      return this as unknown as AppBuilder<E | PE, Exclude<R | PR, Out | POut>, Out | POut>;
    }
    if (existing) throw new Error(`[app] two different plugins are named "${plugin.name}"`);
    const pending = this.pendingDefaults.get(plugin.name);
    if (pending !== undefined) this.pendingDefaults.delete(plugin.name);
    try {
      this.assertRequires(plugin);
    } catch (error) {
      if (pending !== undefined) this.pendingDefaults.set(plugin.name, pending);
      throw error;
    }
    if (pending !== undefined) this.overriddenDefaults.add(plugin.name);
    this.plugins.set(plugin.name, plugin);
    this.runPluginBuild(plugin);
    return this as unknown as AppBuilder<E | PE, Exclude<R | PR, Out | POut>, Out | POut>;
  }

  has(pluginName: string): boolean {
    if (this.plugins.has(pluginName) || this.pendingDefaults.has(pluginName)) return true;
    if (!this.pendingDefaults.size) return false;
    const pending = new Set(this.pendingDefaults.values());
    for (const plugin of pending) {
      if (!plugin.includes) continue;
      for (const dependency of plugin.includes) {
        if (dependency.name === pluginName) return true;
        pending.add(dependency);
      }
    }
    return false;
  }

  hasService(service: Context.Key<any, any>): boolean {
    return this.provides.some((p) => p.service?.key === service.key);
  }

  /** Returns the backend identifier registered for `service` on this builder, if any. */
  serviceBackend(service: Context.Key<any, any>): string | undefined {
    return this.provides.find((p) => p.service?.key === service.key)?.backend;
  }

  /** Inspect the selected provider without constructing its Layer or opening a device. */
  serviceCapabilities(service: Context.Key<any, any>): Capabilities | undefined {
    return this.provides.find((p) => p.service?.key === service.key)?.capabilities;
  }

  /** Replaces an existing service backend registered on this builder (or provides it if absent). */
  override<Id, TApi, L extends Layer.Any>(
    service: Context.Key<Id, TApi>,
    spec: ProvideSpec<Id, L>,
  ): this {
    this.overriddenServices.add(service.key);
    const idx = this.provides.findIndex((p) => p.service?.key === service.key);
    if (idx < 0) return this.provide(service, spec) as unknown as this;
    this.provides[idx] = {
      plugin: this.currentPlugin,
      service: service as Context.Key<any, unknown>,
      backend: spec.backend,
      capabilities: spec.capabilities,
      layer: spec.layer as unknown as Layer.Layer<any, any, any>,
    };
    if (process.env.NODE_ENV !== "production") {
      this.baselineOf()!.provides.add(`override:${service.key}:${spec.backend}`);
    }
    return this;
  }

  hasComponent(name: string): boolean {
    return (
      this.components.some((def) => def.name === name) ||
      this.presentationOnly.some((def) => def.name === name)
    );
  }

  hasRelation(name: string): boolean {
    return this.relations.some((def) => def.name === name);
  }

  component(...defs: AnyComponentDef[]): this {
    uniquePush(this.components, defs);
    if (process.env.NODE_ENV !== "production") {
      const base = this.baselineOf()!;
      for (const def of defs) {
        if (!base.components.includes(def.name)) base.components.push(def.name);
      }
    }
    return this;
  }

  /** Declares components for presentation assets and the presentation World, if present. */
  presentationComponent(...defs: AnyComponentDef[]): this {
    uniquePush(this.presentationOnly, defs);
    if (process.env.NODE_ENV !== "production") {
      const base = this.baselineOf()!;
      for (const def of defs) {
        if (!base.presentationComponents.includes(def.name)) {
          base.presentationComponents.push(def.name);
        }
      }
    }
    return this;
  }

  /** @internal The edit viewport uses one World to preview both kinds of authored documents. */
  includePresentationComponentsInPreview(): this {
    this.previewPresentationComponents = true;
    return this;
  }

  relation(...defs: AnyRelationDef[]): this {
    uniquePush(this.relations, defs);
    if (process.env.NODE_ENV !== "production") {
      const base = this.baselineOf()!;
      for (const def of defs) {
        if (!base.relations.includes(def.name)) base.relations.push(def.name);
      }
    }
    return this;
  }

  resource(...defs: AnyResourceDef[]): this {
    uniquePush(this.resources, defs);
    if (process.env.NODE_ENV !== "production") {
      const base = this.baselineOf()!;
      for (const def of defs) {
        if (!base.resources.includes(def.name)) base.resources.push(def.name);
      }
    }
    return this;
  }

  event(...defs: AnyEventDef[]): this {
    uniquePush(this.events, defs);
    if (process.env.NODE_ENV !== "production") {
      const base = this.baselineOf()!;
      for (const def of defs) base.events.add(def.name);
    }
    return this;
  }

  /**
   * Registers events that must be consumed within the same step (by a system via `drain`/`peek`
   * or via `app.onceEvent` / `app.onStepEvent`). In development builds, dropping an unread event
   * on one of these channels fails at step end before `clearAll()` unless `unconsumedEvents`
   * overrides the policy.
   */
  requireEvent(...defs: AnyEventDef[]): this {
    uniquePush(this.events, defs);
    uniquePush(this.requiredEvents, defs);
    if (process.env.NODE_ENV !== "production") {
      const base = this.baselineOf()!;
      for (const def of defs) base.events.add(`required:${def.name}`);
    }
    return this;
  }

  /**
   * Inserts a phase right after another, or right before one. Phases put after the same one run in reverse order of
   * the plugins that added them; one that must run after all of those goes before the next default phase instead.
   */
  phase(name: string, where: string | { readonly before: string }): this {
    if (this.phases.includes(name)) throw new Error(`[app] phase "${name}" already exists`);
    const anchor = typeof where === "string" ? where : where.before;
    const at = this.phases.indexOf(anchor);
    if (at < 0) throw new Error(`[app] phase "${anchor}" does not exist (adding "${name}")`);
    this.phases.splice(typeof where === "string" ? at + 1 : at, 0, name);
    this.phaseOwners.set(name, this.currentPlugin);
    if (process.env.NODE_ENV !== "production") {
      const pos = typeof where === "string" ? `after:${where}` : `before:${where.before}`;
      this.baselineOf()!.phases.push(`${name}\0${pos}`);
    }
    return this;
  }

  /** Systems in a phase run in the order they were added. The name is unique per phase. */
  system(phase: string, name: string, factory: SystemFactory, meta?: SystemSourceMeta): this {
    if (!this.phases.includes(phase)) {
      throw new Error(`[app] system "${name}" (${this.currentPlugin}): unknown phase "${phase}"`);
    }
    if (this.systems.some((s) => s.phase === phase && s.name === name)) {
      throw new Error(`[app] system "${name}" is already registered in phase "${phase}"`);
    }
    this.systems.push({
      phase,
      name,
      factory,
      owner: this.currentPlugin,
      ...(process.env.NODE_ENV !== "production" && meta !== undefined && { meta }),
    });
    if (process.env.NODE_ENV !== "production") {
      this.baselineOf()!.systems.push(`${phase}\0${name}`);
    }
    return this;
  }

  /**
   * Per-frame callback; lower `order` runs first.
   * Defaults to `kind: "gameplay"`, which runs only when `app.executionPhase === "playing"`.
   * Pure viewport/gizmo callbacks that must also draw while paused or scrubbing should use `presentationFrame`
   * or pass `{ kind: "presentation" }`.
   */
  frame(name: string, factory: FrameFactory, orderOrOptions: number | FrameOptions = 0): this {
    if (this.frames.some((f) => f.name === name)) {
      throw new Error(`[app] frame callback "${name}" is already registered`);
    }
    const order = typeof orderOrOptions === "number" ? orderOrOptions : (orderOrOptions.order ?? 0);
    const kind =
      typeof orderOrOptions === "number" ? "gameplay" : (orderOrOptions.kind ?? "gameplay");
    this.frames.push({ name, order, kind, factory });
    if (process.env.NODE_ENV !== "production") {
      this.baselineOf()!.frames.add(name);
    }
    return this;
  }

  /** Registers a pure presentation/gizmo frame callback that also runs in paused/stepping/scrubbing phases (`alpha = 1`). */
  presentationFrame(name: string, factory: FrameFactory, order = 0): this {
    return this.frame(name, factory, { order, kind: "presentation" });
  }

  beforeStep(name: string, factory: (app: App) => StepHook): this {
    this.stepHooks.push({ name, factory });
    if (process.env.NODE_ENV !== "production") {
      this.baselineOf()!.stepHooks.add(name);
    }
    return this;
  }

  /** Subscribes to component/tag additions for the App's lifetime (supports returning a cleanup callback). */
  onAdd<TSchema extends ComponentSchema>(
    def: AnyDataComponentDef<TSchema>,
    handler: AppComponentAddHandler<TSchema>,
    options?: ObserveOptions,
  ): this;
  onAdd(def: TagDef, handler: AppTagAddHandler, options?: ObserveOptions): this;
  onAdd(
    def: AnyComponentDef,
    handler: AppComponentAddHandler<ComponentSchema> | AppTagAddHandler,
    options?: ObserveOptions,
  ): this {
    this.observers.push({
      def,
      handlers: { onAdd: handler } as AppComponentLifecycleHandlers<ComponentSchema>,
      options,
    });
    if (process.env.NODE_ENV !== "production") {
      this.baselineOf()!.observerCount++;
    }
    return this;
  }

  /** Subscribes to component/tag removals for the App's lifetime. */
  onRemove<TSchema extends ComponentSchema>(
    def: AnyDataComponentDef<TSchema>,
    handler: AppComponentRemoveHandler<TSchema>,
  ): this;
  onRemove(def: TagDef, handler: AppTagRemoveHandler): this;
  onRemove(
    def: AnyComponentDef,
    handler: AppComponentRemoveHandler<ComponentSchema> | AppTagRemoveHandler,
  ): this {
    this.observers.push({
      def,
      handlers: { onRemove: handler } as AppComponentLifecycleHandlers<ComponentSchema>,
    });
    if (process.env.NODE_ENV !== "production") {
      this.baselineOf()!.observerCount++;
    }
    return this;
  }

  /** Registers typed `onAdd` / `onRemove` component lifecycle hooks bound to the App's lifetime. */
  observe<TSchema extends ComponentSchema>(
    def: AnyDataComponentDef<TSchema>,
    handlers: AppComponentLifecycleHandlers<TSchema>,
    options?: ObserveOptions,
  ): this;
  observe(def: TagDef, handlers: AppTagLifecycleHandlers, options?: ObserveOptions): this;
  observe(
    def: AnyComponentDef,
    handlers: AppComponentLifecycleHandlers<ComponentSchema> | AppTagLifecycleHandlers,
    options?: ObserveOptions,
  ): this {
    this.observers.push({ def, handlers, options });
    if (process.env.NODE_ENV !== "production") {
      this.baselineOf()!.observerCount++;
    }
    return this;
  }

  startup(fn: (app: App) => void): this {
    this.startups.push(fn);
    if (process.env.NODE_ENV !== "production") {
      this.baselineOf()!.startupCount++;
    }
    return this;
  }

  /**
   * Adds a `Layer` (such as `Layer.effectDiscard(...)` for scoped listeners, preloading or logging)
   * to be built in plugin registration order within the App's `Scope`.
   */
  layer<L extends Layer.Any>(
    layer: L,
  ): AppBuilder<
    E | Layer.Error<L>,
    Exclude<R | Layer.Services<L>, Out | Layer.Success<L>>,
    Out | Layer.Success<L>
  > {
    this.provides.push({
      plugin: this.currentPlugin,
      layer: layer as unknown as Layer.Layer<any, any, any>,
    });
    if (process.env.NODE_ENV !== "production") {
      const base = this.baselineOf()!;
      base.provides.add(`layer:${base.provides.size}`);
    }
    return this as unknown as AppBuilder<
      E | Layer.Error<L>,
      Exclude<R | Layer.Services<L>, Out | Layer.Success<L>>,
      Out | Layer.Success<L>
    >;
  }

  /**
   * Registers the backend layer implementing `service`. A service has at most one backend per App.
   * If the layer resolves to `Layer.empty` (via `Layer.unwrap`) because this device lacks support,
   * the service is left out and `app.get` names the plugin.
   */
  provide<Id, TApi, L extends Layer.Any>(
    service: Context.Key<Id, TApi>,
    spec: ProvideSpec<Id, L>,
  ): AppBuilder<
    E | Layer.Error<L>,
    Exclude<R | Layer.Services<L>, Out | Id | Layer.Success<L>>,
    Out | Id | Layer.Success<L>
  > {
    const clashIdx = this.provides.findIndex((p) => p.service?.key === service.key);
    if (clashIdx >= 0) {
      if (
        this.materializeUserProvideCount !== undefined &&
        clashIdx < this.materializeUserProvideCount &&
        this.overriddenServices.has(service.key)
      ) {
        const [overridden] = this.provides.splice(clashIdx, 1);
        this.materializeUserProvideCount -= 1;
        this.provides.push(overridden!);
        if (process.env.NODE_ENV !== "production") {
          this.baselineOf()!.provides.add(`service:${service.key}:${spec.backend}`);
        }
        return this as unknown as AppBuilder<
          E | Layer.Error<L>,
          Exclude<R | Layer.Services<L>, Out | Id | Layer.Success<L>>,
          Out | Id | Layer.Success<L>
        >;
      }
      const clash = this.provides[clashIdx]!;
      throw new Error(
        `[app] service "${service.key}" already has backend "${clash.backend}"; cannot also use "${spec.backend}"`,
      );
    }
    this.provides.push({
      plugin: this.currentPlugin,
      service: service as Context.Key<any, unknown>,
      backend: spec.backend,
      capabilities: spec.capabilities,
      layer: spec.layer as unknown as Layer.Layer<any, any, any>,
    });
    if (process.env.NODE_ENV !== "production") {
      this.baselineOf()!.provides.add(`service:${service.key}:${spec.backend}`);
    }
    return this as unknown as AppBuilder<
      E | Layer.Error<L>,
      Exclude<R | Layer.Services<L>, Out | Id | Layer.Success<L>>,
      Out | Id | Layer.Success<L>
    >;
  }

  /** @internal */
  checkCapabilities(): AppBuildError | undefined {
    this.materializeDefaults();
    const { rollback, deterministic } = this.options;
    for (const p of this.provides) {
      if (!p.service || !p.capabilities) continue;
      const caps = p.capabilities;
      if (caps.presentationOnly) continue;
      if (rollback && !caps.rollback) {
        return new AppBuildError({
          problem: `[app] rollback is on, but backend "${p.backend}" for "${p.service.key}" cannot be snapshotted; pick a backend with rollback support or turn rollback off`,
        });
      }
      if (deterministic && !caps.deterministic) {
        return new AppBuildError({
          problem: `[app] determinism is required, but backend "${p.backend}" for "${p.service.key}" is not deterministic`,
        });
      }
    }
    return undefined;
  }

  /**
   * Read-only snapshot of registered and pending-default plugins, dependency chains, provider order,
   * overrides, cycle errors, and phase/system ownership without constructing Layers or opening devices.
   * Non-destructive by default; pass `{ materializeDefaults: true }` only after `configure()` completes
   * to include services and systems registered by default plugins.
   */
  inspect(options?: { readonly materializeDefaults?: boolean }): {
    readonly plugins: readonly string[];
    readonly pluginDependencies: Readonly<
      Record<
        string,
        {
          readonly requires: readonly string[];
          readonly includes: readonly string[];
          readonly isDefault?: true;
          readonly overridden?: true;
        }
      >
    >;
    readonly services: Readonly<Record<string, string>>;
    readonly providerOrder: readonly {
      readonly service: string;
      readonly backend: string;
      readonly plugin: string;
      readonly overridden?: true;
    }[];
    readonly overriddenServices: readonly string[];
    readonly cycleError?: string;
    readonly capabilities: Readonly<
      Record<
        string,
        {
          readonly deterministic?: boolean;
          readonly rollback?: boolean;
          readonly presentationOnly?: boolean;
        }
      >
    >;
    readonly systems: readonly {
      readonly phase: string;
      readonly name: string;
      readonly plugin: string;
    }[];
    readonly phases: readonly { readonly name: string; readonly plugin: string }[];
    readonly stepRate: number | undefined;
    readonly deterministic: boolean | undefined;
    readonly rollback: boolean | undefined;
    readonly hasPresentationWorld: boolean;
  } {
    if (options?.materializeDefaults) {
      this.materializeDefaults();
    }
    const combinedPlugins = new Map<string, AnyPlugin>();
    const pluginDependencies: Record<
      string,
      {
        readonly requires: readonly string[];
        readonly includes: readonly string[];
        readonly isDefault?: true;
        readonly overridden?: true;
      }
    > = {};

    for (const [name, plugin] of this.pendingDefaults) {
      if (this.plugins.has(name)) continue;
      combinedPlugins.set(name, plugin);
      pluginDependencies[name] = {
        requires: [...(plugin.requires ?? [])],
        includes: (plugin.includes ?? []).map((dep) => dep.name),
        isDefault: true,
      };
    }
    for (const [name, plugin] of this.plugins) {
      combinedPlugins.set(name, plugin);
      pluginDependencies[name] = {
        requires: [...(plugin.requires ?? [])],
        includes: (plugin.includes ?? []).map((dep) => dep.name),
        ...(this.overriddenDefaults.has(name) && { overridden: true as const }),
      };
    }

    let orderedProvides: ProvideEntry[] = [];
    let cycleError: string | undefined;
    try {
      orderedProvides = this.computeOrderedProvides(
        this.provides,
        combinedPlugins,
        this.overriddenDefaults,
      );
    } catch (error) {
      orderedProvides = [...this.provides];
      cycleError = error instanceof Error ? error.message : String(error);
    }

    const services: Record<string, string> = {};
    const capabilities: Record<
      string,
      {
        readonly deterministic?: boolean;
        readonly rollback?: boolean;
        readonly presentationOnly?: boolean;
      }
    > = {};
    const providerOrder: {
      readonly service: string;
      readonly backend: string;
      readonly plugin: string;
      readonly overridden?: true;
    }[] = [];

    for (const p of orderedProvides) {
      if (!p.service?.key || p.backend === undefined) continue;
      services[p.service.key] = p.backend;
      providerOrder.push({
        service: p.service.key,
        backend: p.backend,
        plugin: p.plugin,
        ...(this.overriddenServices.has(p.service.key) && { overridden: true as const }),
      });
      if (p.capabilities) {
        capabilities[p.service.key] = {
          ...(p.capabilities.deterministic !== undefined && {
            deterministic: p.capabilities.deterministic,
          }),
          ...(p.capabilities.rollback !== undefined && { rollback: p.capabilities.rollback }),
          ...(p.capabilities.presentationOnly !== undefined && {
            presentationOnly: p.capabilities.presentationOnly,
          }),
        };
      }
    }
    return {
      plugins: [...combinedPlugins.keys()],
      pluginDependencies,
      services,
      providerOrder,
      overriddenServices: [...this.overriddenServices],
      ...(cycleError !== undefined && { cycleError }),
      capabilities,
      systems: this.systems.map((s) => ({ phase: s.phase, name: s.name, plugin: s.owner })),
      phases: this.phases.map((name) => ({ name, plugin: this.phaseOwners.get(name) ?? "(core)" })),
      stepRate: this.options.stepRate,
      deterministic: this.options.deterministic,
      rollback: this.options.rollback,
      hasPresentationWorld:
        this.options.presentationEntities !== undefined && this.options.presentationEntities > 0,
    };
  }

  /** @internal */
  instantiateShell(): BuiltShell {
    this.materializeDefaults();
    const provides = this.orderProvides();
    const shown = [...new Set([...this.components, ...this.presentationOnly])];
    const recorded = this.previewPresentationComponents ? shown : this.components;
    const world = createWorld({
      maxEntities: this.options.maxEntities ?? DEFAULT_MAX_ENTITIES,
      seed: this.options.seed ?? 1,
      components: recorded,
      relations: this.relations,
      resources: this.resources,
      events: this.events,
    });
    const { presentationEntities } = this.options;
    const presentation =
      presentationEntities === undefined
        ? undefined
        : createWorld({
            maxEntities: presentationEntities,
            components: shown,
            relations: this.relations,
            resources: this.resources,
            events: this.events,
          });
    const schedule = createSchedule(world);
    for (const phase of this.phases) schedule.addPhase(phase, { autoFlush: true });
    const components = new Map(recorded.map((def) => [def.name, def]));
    const presentationComponents =
      recorded === shown || this.presentationOnly.length === 0
        ? components
        : new Map(shown.map((def) => [def.name, def]));
    const app = new App(
      world,
      schedule,
      this.options,
      [...this.phases],
      [...this.plugins.keys()],
      components,
      new Map(this.relations.map((def) => [def.name, def])),
      new Set(this.requiredEvents.map((def) => def.id)),
      presentation,
      presentationComponents,
      new Map(this.resources.map((def) => [def.name, def])),
      this.pluginBaselines,
      this.previewPresentationComponents,
    );
    const time = world.resource(Time);
    time.dt = 1 / (this.options.stepRate ?? 60);
    return {
      app,
      provides,
      systems: [...this.systems],
      stepHooks: [...this.stepHooks],
      observers: [...this.observers],
      frames: [...this.frames],
      startups: [...this.startups],
    };
  }
}

/**
 * Builds an `App` inside the current `Scope`: checks capabilities, creates the `World`, builds all
 * plugin layers in registration order, attaches `app.fork` (interrupted before layer finalizers on
 * scope exit), then runs system, frame and startup callbacks.
 */
export function buildApp<E = never, R = never, Out = CurrentApp | SandboxRegistry>(
  builder: AppBuilder<E, R, Out>,
): Effect.Effect<
  App,
  AppBuildError | E,
  Scope.Scope | Exclude<R, Out | CurrentApp | SandboxRegistry>
> {
  return Effect.gen(function* () {
    const capabilityError = builder.checkCapabilities();
    if (capabilityError) return yield* capabilityError;

    const parentScope = yield* Scope.Scope;
    const appScope = yield* Scope.fork(parentScope, "sequential");
    const { app, provides, systems, stepHooks, observers, frames, startups } =
      builder.instantiateShell();
    app.setScope(appScope);

    // Registered before layers so LIFO runs forked fibers, then backend finalizers, then World disposal.
    yield* Scope.addFinalizer(
      appScope,
      Effect.sync(() => {
        if (app.hasPresentation) app.presentation.dispose();
        app.world.dispose();
      }),
    );

    return yield* Effect.gen(function* () {
      const outerContext = yield* Effect.context<Exclude<R, Out | CurrentApp | SandboxRegistry>>();
      let stacked: Layer.Layer<any, any, any> = Layer.merge(
        Layer.succeed(CurrentApp, app),
        Layer.succeed(SandboxRegistry, app.sandbox),
      );
      for (const p of provides) {
        const { service, backend, capabilities, plugin } = p;
        const tracked =
          service && backend && capabilities
            ? p.layer.pipe(
                Layer.tap((ctx) =>
                  Effect.sync(() => {
                    const option = Context.getOption(ctx, service);
                    if (Option.isSome(option)) {
                      app.registerProvided({
                        service,
                        backend,
                        capabilities,
                        api: option.value,
                      });
                    } else {
                      app.registerLeftOut(service, plugin);
                    }
                  }),
                ),
              )
            : p.layer;
        stacked = Layer.provideMerge(tracked, stacked);
      }

      const builtContext = (yield* (
        Layer.buildWithScope(stacked, appScope) as Effect.Effect<
          Context.Context<any>,
          E,
          Exclude<R, Out | CurrentApp | SandboxRegistry>
        >
      ).pipe(Effect.provide(outerContext))) as Context.Context<any>;
      const fullContext = Context.merge(outerContext, builtContext);

      // Registered after layers so forked fibers are interrupted before backend finalizers run.
      const engineFibers = yield* FiberSet.make<any, any>();
      const runEngineFork = yield* FiberSet.runtime(engineFibers)<any>().pipe(
        Effect.provide(fullContext),
      );
      const timelineFibers = yield* FiberSet.make<any, any>();
      const runTimelineFork = yield* FiberSet.runtime(timelineFibers)<any>().pipe(
        Effect.provide(fullContext),
      );
      app.setForkRuntime(runTimelineFork, timelineFibers, runEngineFork);

      const unsubObservers: (() => void)[] = [];
      yield* Scope.addFinalizer(
        appScope,
        Effect.sync(() => {
          for (let i = unsubObservers.length - 1; i >= 0; i--) {
            unsubObservers[i]!();
          }
          unsubObservers.length = 0;
        }),
      );

      yield* Scope.addFinalizer(
        appScope,
        Effect.uninterruptible(
          Effect.gen(function* () {
            const hooks = app.drainDisposeHooks();
            let firstError: unknown;
            let failed = false;
            for (let i = hooks.length - 1; i >= 0; i--) {
              try {
                const res = hooks[i]!();
                if (Effect.isEffect(res)) {
                  yield* Effect.uninterruptible(res);
                }
              } catch (error) {
                if (!failed) {
                  failed = true;
                  firstError = error;
                }
              }
            }
            if (failed) throw firstError;
          }),
        ),
      );

      yield* Effect.sync(() => {
        for (const s of systems) {
          app.schedule.addSystem(
            s.phase,
            s.name,
            app.registerSystem(s.phase, s.name, s.factory(app), s.meta),
          );
        }
        for (const h of stepHooks) app.registerStepHook(h.name, h.factory(app));
        const orderedFrames = [...frames].sort((a, b) => a.order - b.order);
        for (const f of orderedFrames) app.registerFrame(f.name, f.factory(app), f.kind);
        for (const obs of observers) {
          if (obs.def.storage === "tag") {
            const h = obs.handlers as AppTagLifecycleHandlers;
            const mapped: TagLifecycleHandlers = {
              ...(h.onAdd && { onAdd: (_w, eid) => h.onAdd!(app, eid) }),
              ...(h.onRemove && { onRemove: (_w, eid) => h.onRemove!(app, eid) }),
            };
            unsubObservers.push(app.world.observe(obs.def, mapped, obs.options));
          } else {
            const h = obs.handlers as AppComponentLifecycleHandlers<ComponentSchema>;
            const mapped: ComponentLifecycleHandlers<ComponentSchema> = {
              ...(h.onAdd && { onAdd: (_w, eid, data) => h.onAdd!(app, eid, data) }),
              ...(h.onRemove && { onRemove: (_w, eid, data) => h.onRemove!(app, eid, data) }),
            };
            unsubObservers.push(app.world.observe(obs.def, mapped, obs.options));
          }
        }
        app.world.flush();
        try {
          for (const fn of startups) fn(app);
          app.world.flush();
        } catch (error) {
          throw app.explainCapacityError(error);
        }
      });

      return app;
    }).pipe(
      Scope.provide(appScope),
      Effect.onError((cause) => Scope.close(appScope, Exit.failCause(cause))),
    );
  }).pipe(Effect.withSpan("App.build")) as Effect.Effect<
    App,
    AppBuildError | E,
    Scope.Scope | Exclude<R, Out | CurrentApp | SandboxRegistry>
  >;
}

/** Decides how many steps a frame runs, and runs them with `app.step()`. Returns how many, and the interpolation alpha. */
export type Stepper = (realSeconds: number) => { readonly steps: number; readonly alpha: number };

export interface SystemInfo {
  readonly phase: string;
  readonly name: string;
  enabled: boolean;
  /** Milliseconds spent in the last step (0 unless `App.setProfiler` is on). */
  lastMs: number;
}

export interface FrameCallbackInfo {
  readonly name: string;
  readonly kind?: FrameCallbackKind;
  /** Milliseconds spent in the last frame (0 unless `App.setProfiler` is on). */
  lastMs: number;
}

const worldOwners = new WeakMap<World, App>();
const presentationSchemas = new WeakMap<App["components"], App["presentationComponents"]>();

const NON_PLAYING_FRAME_INFO: FrameInfo = Object.freeze({
  dt: 0,
  realDt: 0,
  alpha: 1,
  steps: 0,
});

export class App implements CapacityInspection {
  /** @internal Identifies a missing component that belongs to another World of this App. */
  static presentationSchema(components: App["components"]): App["presentationComponents"] {
    return presentationSchemas.get(components) ?? components;
  }

  static isPresentationOnly(components: App["components"], name: string): boolean {
    return presentationSchemas.get(components)?.has(name) === true && !components.has(name);
  }

  /** Looks up an App's services from either of its Worlds in development. */
  static devOwnerOf(world: World): App | undefined {
    return process.env.NODE_ENV !== "production" ? worldOwners.get(world) : undefined;
  }

  readonly world: World;
  readonly schedule: Schedule;
  readonly options: AppOptions;
  readonly phases: readonly string[];
  readonly plugins: readonly string[];
  /** Simulation components by name. */
  readonly components: ReadonlyMap<string, AnyComponentDef>;
  /** Every registered relation by name. */
  readonly relations: ReadonlyMap<string, AnyRelationDef>;
  /** Every registered resource by name. */
  readonly resources: ReadonlyMap<string, AnyResourceDef>;
  readonly systems: SystemInfo[] = [];
  /** Frame callbacks in the order they run; drawing is one of them. */
  readonly frames: FrameCallbackInfo[] = [];
  /** The whole last step, with flushes, step hooks and event listeners (0 unless profiling is on). */
  lastStepMs = 0;
  /** The whole last `frame()`, with its steps (0 unless profiling is on). */
  lastFrameMs = 0;
  /** Pause, hit-stop and slow motion, for single player. */
  readonly time = new TimeControl();
  /** CoW external side-effect sandbox participant registry. */
  readonly sandbox: SandboxRegistryApi = createSandboxRegistry();
  private readonly capacityTracker = new CapacityTracker();
  private readonly componentBudgets = new Map<string, BudgetBinding>();
  private readonly resourceBudgets = new Map<string, BudgetBinding>();
  private budgetSampledInFrame = false;
  private _frameOwner = "manual";
  private _frameTimestampMs: number | undefined;
  private _frameCycleId: number | undefined;
  private _frameStepStart = 0;
  private _displayAlpha = 1;
  /** Interpolation selected for the display frame, available during onceEvent delivery. */
  get displayAlpha(): number {
    return this._displayAlpha;
  }
  /** Seconds of simulation owed to the next step. */
  private accumulator = 0;
  private _executionPhase: AppExecutionPhase = "playing";
  private _timelineEpoch = 0;
  private readonly provided = new Map<string, Provided<unknown>>();
  /** Services that this device lacks something for, with the name of the plugin. */
  private readonly leftOut = new Map<string, string>();
  private readonly stepHooks: {
    readonly name: string;
    readonly hook: StepHook;
    generation: number;
    enabled: boolean;
    suspension?: { owners: number; enabled: boolean };
  }[] = [];
  private readonly frameRunners: {
    readonly kind: FrameCallbackKind;
    readonly run: (f: FrameInfo) => void;
  }[] = [];
  private stepper: Stepper | undefined;
  private profilerNow: (() => number) | undefined;
  private readonly frameStarts: ((realDt: number) => void)[] = [];
  private readonly beforeStepInputs: (() => void)[] = [];
  private _stepMutationEpoch = -1;
  private readonly afterSteps: (() => void)[] = [];
  private readonly committedSteps: (() => void)[] = [];
  private readonly stepEnds: (() => void)[] = [];
  private readonly timelineSeekHandlers: TimelineSeekHandler[] = [];
  private readonly executionPhaseHandlers: ((phase: AppExecutionPhase) => void)[] = [];
  private presentationTimes: readonly [TimeView, TimeView] | undefined;
  private readonly pinBudgets: number[] = [];
  private readonly eventSinks: {
    readonly def: EventDef<string, object>;
    readonly fn: (ev: object) => void;
  }[] = [];
  private readonly onceListeners = new Set<OnceListener<object>>();
  /** During a rollback-aware onceEvent callback, identifies the delivery that a replay can reclaim. */
  get onceDelivery(): OnceListener<object>["delivery"] {
    for (const listener of this.onceListeners) if (listener.delivery) return listener.delivery;
    return undefined;
  }
  private readonly requiredEvents: ReadonlySet<number>;
  private readonly unconsumedListeners: UnconsumedEventHandler[] = [];
  private readonly unconsumedTracker: UnconsumedEventTracker | undefined;
  private forkRuntime: (<A, E>(effect: Effect.Effect<A, E, any>) => Fiber.Fiber<A, E>) | undefined;
  private timelineFibers: FiberSet.FiberSet<any, any> | undefined;
  private engineForkRuntime:
    (<A, E>(effect: Effect.Effect<A, E, any>) => Fiber.Fiber<A, E>) | undefined;
  private appScope: Scope.Closeable | undefined;
  private activeStepWhere: string | undefined;
  private _isStepping = false;
  private readonly disposeHooks: (() => Effect.Effect<void> | void)[] = [];
  private readonly systemSlots =
    process.env.NODE_ENV !== "production" ? new Map<string, RegisteredSystemSlot>() : undefined;
  /** Dev-only system hot-swap via `world.snapshot()` -> atomic callback replacement -> `world.restore()`. */
  declare readonly hotSwapSystems: (
    updatedSystems: readonly HotSwapSystemEntry[],
    options?: HotSwapSystemsOptions,
  ) => HotSwapSystemsResult;
  /** Dev-only plugin system hot-swap. */
  declare readonly hotSwapPlugin: (plugin: AnyPlugin) => HotSwapPluginResult;
  /** @internal Dev-only hot-swap for systems registered directly via `b.system(phase, name, fn)`. */
  declare readonly hotSwapSystemModule: (
    modulePath: string,
    nextExports: Record<string, unknown>,
    swapOptions?: { readonly excludeKeys?: ReadonlySet<string> },
  ) => HotSwapSystemsResult;

  constructor(
    world: World,
    schedule: Schedule,
    options: AppOptions,
    phases: readonly string[],
    plugins: readonly string[],
    components: ReadonlyMap<string, AnyComponentDef>,
    relations: ReadonlyMap<string, AnyRelationDef>,
    requiredEvents: ReadonlySet<number> = new Set(),
    private readonly shown?: World,
    /** Component schema for presentation assets, including on headless Apps. */
    readonly presentationComponents: ReadonlyMap<string, AnyComponentDef> = components,
    resources: ReadonlyMap<string, AnyResourceDef> = new Map(),
    pluginBaselines?: ReadonlyMap<string, PluginBuildBaseline>,
    /** Scene and UI authoring previews run startup and draw frames outside Play. */
    readonly isEditorPreview = false,
  ) {
    this.world = world;
    this.schedule = schedule;
    this.options = options;
    this.phases = phases;
    this.plugins = plugins;
    this.components = components;
    if (components !== presentationComponents) {
      presentationSchemas.set(components, presentationComponents);
    }
    this.relations = relations;
    this.resources = resources;
    this.requiredEvents = requiredEvents;
    if (process.env.NODE_ENV !== "production") {
      worldOwners.set(world, this);
      if (shown) worldOwners.set(shown, this);
      devAttachSystemHmr?.(this, this.systemSlots!, pluginBaselines, options);
    }
    if (options.pinSceneAssets) {
      const budget =
        typeof options.pinSceneAssets === "object" && options.pinSceneAssets.maxBytes !== undefined
          ? options.pinSceneAssets.maxBytes
          : DEFAULT_PIN_SCENE_ASSETS_MAX_BYTES;
      this.pinBudgets.push(budget);
    }
    const trackUnconsumed =
      options.unconsumedEvents !== "off" &&
      (options.unconsumedEvents !== undefined || process.env.NODE_ENV !== "production");
    this.unconsumedTracker = trackUnconsumed ? new UnconsumedEventTracker(world.events) : undefined;
    this.registerBuiltinBudgets();
  }

  private registerBuiltinBudgets(): void {
    const { world } = this;
    this.capacityTracker.register("ecs", "entities", "count", world.maxEntities, () => ({
      used: world.aliveCount,
      capacity: world.maxEntities,
    }));
    for (const def of this.components.values()) {
      if (def.storage !== "sparse") continue;
      const meta = capacityOwnerOf(def);
      const owner = meta?.plugin ?? "ecs";
      const resource =
        meta && !this.capacityTracker.has(owner, meta.option)
          ? meta.option
          : "component:" + def.name;
      this.componentBudgets.set(def.name, { owner, resource, hint: meta?.hint });
      this.capacityTracker.register(owner, resource, "count", def.capacity, () => ({
        used: world.componentCount(def),
        capacity: def.capacity,
      }));
    }
    for (const rel of this.relations.values()) {
      if (rel.exclusive) continue;
      this.capacityTracker.register("ecs", "relation:" + rel.name, "count", rel.capacity, () => ({
        used: world.relationCount(rel),
        capacity: rel.capacity,
      }));
    }
    for (const res of this.resources.values()) {
      if (res.kind !== "resizableRaw") continue;
      const meta = resourceOwnerOf(res);
      const owner = meta?.plugin ?? "ecs";
      const resource =
        meta && !this.capacityTracker.has(owner, meta.option)
          ? meta.option
          : "resource:" + res.name;
      this.resourceBudgets.set(res.name, { owner, resource, hint: meta?.hint });
      this.capacityTracker.register(owner, resource, "bytes", res.maxByteLength, () => ({
        used: world.readRawResource(res).byteLength,
        capacity: res.maxByteLength,
      }));
    }
  }

  /** @internal */
  explainCapacityError(error: unknown): unknown {
    return explainOverflow(error, this.components, {
      step: this.stepIndex,
      tracker: this.capacityTracker,
      componentBudgets: this.componentBudgets,
      resourceBudgets: this.resourceBudgets,
    });
  }

  /** Visits every registered capacity budget for this App (zero allocations). */
  forEachBudget(visit: (usage: Readonly<BudgetUse>) => void): void {
    this.capacityTracker.forEachBudget(visit);
  }

  /** Registers an owner-managed budget reader sampled at frame boundaries. */
  registerBudget(
    owner: string,
    resource: string,
    unit: BudgetUnit,
    capacity: number,
    read?: BudgetReader,
  ): () => void {
    return this.capacityTracker.register(owner, resource, unit, capacity, read);
  }

  /** Publishes an explicit usage measurement for an owner budget. */
  recordBudget(
    owner: string,
    resource: string,
    used: number,
    capacity: number,
    unit: BudgetUnit = "count",
    rejectedDelta = 0,
  ): void {
    this.capacityTracker.record(
      owner,
      resource,
      used,
      capacity,
      unit,
      rejectedDelta,
      this.stepIndex,
    );
  }

  /** Records capacity rejections for an owner budget (available even with diagnostics off). */
  recordBudgetRejection(
    owner: string,
    resource: string,
    count = 1,
    unit: BudgetUnit = "count",
    used?: number,
    capacity?: number,
  ): void {
    this.capacityTracker.recordRejection(owner, resource, count, unit, used, capacity);
  }

  /** Samples all budgets once, evaluates independent 80% / 95% warning latches, and optionally visits each entry. */
  sampleBudgets(visit?: (usage: Readonly<BudgetUse>) => void): void {
    this.budgetSampledInFrame = true;
    this.capacityTracker.sample(this.stepIndex, visit);
  }

  /** Subscribes to per-App threshold crossing warnings (80% rearming at 75%, 95% rearming at 90%). */
  onBudgetWarning(listener: BudgetWarningListener): () => void {
    return this.capacityTracker.onWarning(listener);
  }

  /** Caller identity of the currently executing `app.frame()` invocation. */
  get frameOwner(): string {
    return this._frameOwner;
  }

  /** Host timestamp (ms) passed to the currently executing `app.frame()` invocation, if any. */
  get frameTimestampMs(): number | undefined {
    return this._frameTimestampMs;
  }

  /** Display cycle identifier passed to the currently executing `app.frame()` invocation, if any. */
  get frameCycleId(): number | undefined {
    return this._frameCycleId;
  }

  /** Simulation step index at the start of the current `app.frame()` invocation. */
  get frameStepStart(): number {
    return this._frameStepStart;
  }

  /** @internal */
  setScope(scope: Scope.Closeable): void {
    this.appScope = scope;
  }
  /** The Effect `Scope.Closeable` owned by this App (`undefined` only if manually constructed outside `buildApp`). */
  get scope(): Scope.Closeable | undefined {
    return this.appScope;
  }
  /** True while `step()` or a step hook is executing. */
  get isStepping(): boolean {
    return this._isStepping;
  }
  /** Registers a cleanup hook run on `App.scope` close before engine fibers and backend layers finalize. */
  onDispose(fn: () => Effect.Effect<void> | void): void {
    this.disposeHooks.push(fn);
  }
  /** @internal */
  drainDisposeHooks(): (() => Effect.Effect<void> | void)[] {
    this.capacityTracker.dispose();
    return this.disposeHooks.splice(0, this.disposeHooks.length);
  }
  /** @internal */
  setForkRuntime(
    runFork: <A, E>(effect: Effect.Effect<A, E, any>) => Fiber.Fiber<A, E>,
    timelineFibers?: FiberSet.FiberSet<any, any>,
    runEngineFork?: <A, E>(effect: Effect.Effect<A, E, any>) => Fiber.Fiber<A, E>,
  ): void {
    this.forkRuntime = runFork;
    this.timelineFibers = timelineFibers;
    this.engineForkRuntime = runEngineFork ?? runFork;
  }
  /** @internal */
  registerProvided(p: Provided<unknown>): void {
    this.provided.set(p.service.key, p);
  }
  /** @internal */
  registerLeftOut(service: Context.Key<any, unknown>, plugin: string): void {
    this.leftOut.set(service.key, plugin);
  }
  /** @internal */
  registerSystem(phase: string, name: string, fn: SystemFn, meta?: SystemSourceMeta): SystemFn {
    const info: SystemInfo = { phase, name, enabled: true, lastMs: 0 };
    this.systems.push(info);
    if (process.env.NODE_ENV !== "production") {
      const slot: RegisteredSystemSlot = { phase, name, info, meta, fn };
      this.systemSlots!.set(`${phase}\0${name}`, slot);
      const label = `system "${name}" in phase "${phase}"`;
      return (world, dt) => {
        const outer = this.activeStepWhere;
        this.activeStepWhere = label;
        const now = this.profilerNow;
        try {
          const currentFn = slot.fn;
          if (!now) return currentFn(world, dt);
          const start = now();
          currentFn(world, dt);
          info.lastMs = now() - start;
        } finally {
          this.activeStepWhere = outer;
        }
      };
    }
    return (world, dt) => {
      const now = this.profilerNow;
      if (!now) return fn(world, dt);
      const start = now();
      fn(world, dt);
      info.lastMs = now() - start;
    };
  }

  /** Fingerprint of the World's ECS Arena memory layout (invariant to seed and entity mutations). */
  get layoutHash(): string {
    return this.world.layoutHash.toString(16).padStart(8, "0");
  }
  /** @internal */
  registerStepHook(name: string, hook: StepHook): void {
    this.stepHooks.push({ name, hook, enabled: true, generation: 0 });
  }
  /** @internal */
  registerFrame(
    name: string,
    fn: (f: FrameInfo) => void,
    kind: FrameCallbackKind = "gameplay",
  ): void {
    const info: FrameCallbackInfo = { name, kind, lastMs: 0 };
    this.frames.push(info);
    this.frameRunners.push({
      kind,
      run: (frame) => {
        const now = this.profilerNow;
        if (!now) return fn(frame);
        const start = now();
        fn(frame);
        info.lastMs = now() - start;
      },
    });
  }

  /** Whether the App was created with `presentationEntities`. */
  get hasPresentation(): boolean {
    return this.shown !== undefined;
  }

  /**
   * The World of entities that only show the game (`AppOptions.presentationEntities`). Never pass one of its entity
   * ids to `world`, or one of `world` to it.
   */
  get presentation(): World {
    if (!this.shown) {
      throw new Error(
        "[app] this App has no presentation World. Set `presentationEntities` in its options.",
      );
    }
    return this.shown;
  }

  get executionPhase(): AppExecutionPhase {
    return this._executionPhase;
  }

  /** Observes the current and subsequent persistent phases, even when the frame loop is stopped. */
  onExecutionPhaseChange(fn: (phase: AppExecutionPhase) => void): () => void {
    this.executionPhaseHandlers.push(fn);
    fn(this._executionPhase);
    return () => {
      const index = this.executionPhaseHandlers.indexOf(fn);
      if (index >= 0) this.executionPhaseHandlers.splice(index, 1);
    };
  }

  setExecutionPhase(phase: AppExecutionPhase): void {
    if (this._executionPhase === phase) return;
    const prev = this._executionPhase;
    this._executionPhase = phase;
    if (phase === "playing" && prev !== "playing") {
      this.accumulator = 0;
    }
    for (const fn of this.executionPhaseHandlers) fn(phase);
  }

  withExecutionPhase<T>(phase: AppExecutionPhase, fn: () => T): T {
    const prev = this._executionPhase;
    this._executionPhase = phase;
    try {
      return fn();
    } finally {
      this._executionPhase = prev;
    }
  }

  /** Monotonically increasing epoch incremented on every timeline rewind, fork, or seek. */
  get timelineEpoch(): number {
    return this._timelineEpoch;
  }

  /**
   * Advances `timelineEpoch` and synchronously interrupts all in-flight gameplay `app.fork` fibers
   * from earlier timeline branches while preserving engine-level `app.forkEngine` fibers.
   */
  advanceTimelineEpoch(): number {
    this._timelineEpoch += 1;
    if (this.timelineFibers) {
      for (const fiber of Array.from(this.timelineFibers)) {
        fiber.interruptUnsafe();
      }
    }
    return this._timelineEpoch;
  }

  /**
   * Guards asynchronous `World` write-backs against stale timeline branches and recycled `(slot, gen)` `EntityId`s.
   * Returns `false` without mutating the `World` if `timelineEpoch` moved on or `entity` is no longer alive.
   */
  commitOnTimeline(epoch: number, fn: (world: World) => void): boolean;
  commitOnTimeline(epoch: number, entity: EntityId, fn: (world: World) => void): boolean;
  commitOnTimeline(
    epoch: number,
    entityOrFn: EntityId | ((world: World) => void),
    maybeFn?: (world: World) => void,
  ): boolean {
    if (this._timelineEpoch !== epoch) return false;
    if (typeof entityOrFn === "function") {
      entityOrFn(this.world);
      return true;
    }
    if (!this.world.isAlive(entityOrFn)) return false;
    maybeFn!(this.world);
    return true;
  }

  /** Subscribes a presentation system to timeline seek/single-step notifications (`deltaSteps = targetStep - prevStep`). */
  onTimelineSeek(fn: TimelineSeekHandler): () => void {
    this.timelineSeekHandlers.push(fn);
    return () => {
      const i = this.timelineSeekHandlers.indexOf(fn);
      if (i >= 0) this.timelineSeekHandlers.splice(i, 1);
    };
  }

  /**
   * Notifies the App and all presentation systems of a timeline seek or single-step (`deltaSteps`).
   * Jumps (`deltaSteps !== 1` or outside `stepping_once`) advance `timelineEpoch`, interrupt stale
   * `app.fork` fibers, and align `OnceListener` watermarks so historical bursts never replay.
   */
  notifyTimelineSeek(deltaSteps: number): void {
    const isSingleStepForward = deltaSteps === 1 && this._executionPhase === "stepping_once";
    if (!isSingleStepForward) {
      this.advanceTimelineEpoch();
      for (const listener of this.onceListeners) {
        listener.onTimelineSeek(this.stepIndex);
      }
    }
    for (const fn of this.timelineSeekHandlers.slice()) {
      fn(deltaSteps);
    }
  }

  /** Active scene-asset pinning byte ceiling (`undefined` when unpinned). */
  get sceneAssetsPinBudget(): number | undefined {
    if (this.pinBudgets.length === 0) return undefined;
    return Math.max(...this.pinBudgets);
  }

  /** Pins old-scene assets in memory up to `maxBytes` (`512 MiB` default) until the returned disposer runs. */
  pinSceneAssets(options: PinSceneAssetsOptions = {}): () => void {
    const budget = options.maxBytes ?? DEFAULT_PIN_SCENE_ASSETS_MAX_BYTES;
    this.pinBudgets.push(budget);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const idx = this.pinBudgets.indexOf(budget);
      if (idx >= 0) this.pinBudgets.splice(idx, 1);
    };
  }

  /**
   * Starts an asynchronous gameplay/presentation `Effect` bound to the current `timelineEpoch`.
   * Interrupted when `timelineEpoch` advances (rewind/seek/branch) or when the App's `Scope` closes.
   * Throws in development builds if called during `step()`.
   */
  fork<A, E, R = never>(effect: Effect.Effect<A, E, R>): Fiber.Fiber<A, E> {
    if (process.env.NODE_ENV !== "production" && this.activeStepWhere !== undefined) {
      throw new Error(
        `[app] app.fork cannot be called during step() (${this.activeStepWhere}); fork from a frame callback or UI handler instead`,
      );
    }
    if (!this.forkRuntime) {
      throw new Error("[app] app.fork cannot be called before the App's layers are built");
    }
    return this.forkRuntime(effect);
  }

  /**
   * Starts an engine-level asynchronous `Effect` (such as WebGPU device recovery or scene asset loading)
   * bound to the App's `Scope` rather than `timelineEpoch`, so it survives timeline scrubbing.
   */
  forkEngine<A, E, R = never>(effect: Effect.Effect<A, E, R>): Fiber.Fiber<A, E> {
    if (process.env.NODE_ENV !== "production" && this.activeStepWhere !== undefined) {
      throw new Error(
        `[app] app.forkEngine cannot be called during step() (${this.activeStepWhere}); fork from a frame callback or layer instead`,
      );
    }
    if (!this.engineForkRuntime) {
      throw new Error("[app] app.forkEngine cannot be called before the App's layers are built");
    }
    return this.engineForkRuntime(effect);
  }

  /** The API of the backend implementing `service`; throws if no plugin provided one, or not on this device. */
  get<Id, TApi>(service: Context.Key<Id, TApi>): TApi {
    const p = this.provided.get(service.key);
    if (p) return p.api as TApi;
    const plugin = this.leftOut.get(service.key);
    throw new Error(
      plugin === undefined
        ? `[app] no backend provides "${service.key}"; add its plugin`
        : `[app] plugin "${plugin}" does not provide "${service.key}" on this device; use tryGet`,
    );
  }

  /** Like `get`, but undefined instead of an error: for what only some targets or devices have. */
  tryGet<Id, TApi>(service: Context.Key<Id, TApi>): TApi | undefined {
    return this.provided.get(service.key)?.api as TApi | undefined;
  }

  /** Every provided service with its backend and capabilities (for the editor and audits). */
  providedContracts(): readonly Provided<unknown>[] {
    return [...this.provided.values()];
  }

  get stepDt(): number {
    return this.world.resource(Time).dt;
  }

  get stepIndex(): number {
    return this.world.resource(Time).step;
  }

  setSystemEnabled(phase: string, name: string, enabled: boolean): void {
    this.schedule.setSystemEnabled(phase, name, enabled);
    const info = this.systems.find((s) => s.phase === phase && s.name === name);
    if (info) info.enabled = enabled;
  }

  /** Current effective state, or undefined when this App has no such hook. */
  stepHookEnabled(name: string): boolean | undefined {
    return this.stepHooks.find((h) => h.name === name)?.enabled;
  }

  private stepHook(name: string) {
    const hook = this.stepHooks.find((h) => h.name === name);
    if (!hook) throw new Error(`[app] no step hook named "${name}"`);
    return hook;
  }

  /** Changes on each effective suspension or resumption, even between consecutive events. */
  stepHookGeneration(name: string): number {
    return this.stepHook(name).generation;
  }

  setStepHookEnabled(name: string, enabled: boolean): void {
    const hook = this.stepHook(name);
    if (hook.suspension) hook.suspension.enabled = enabled;
    else if (hook.enabled !== enabled) {
      hook.enabled = enabled;
      hook.generation++;
    }
  }

  /** Keep a hook inactive until its last owner releases it, in any order. */
  suspendStepHook(name: string): () => void {
    const hook = this.stepHook(name);
    const suspension = (hook.suspension ??= { owners: 0, enabled: hook.enabled });
    suspension.owners++;
    if (hook.enabled) hook.generation++;
    hook.enabled = false;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--suspension.owners === 0) {
        if (suspension.enabled) hook.generation++;
        hook.enabled = suspension.enabled;
        delete hook.suspension;
      }
    };
  }

  /**
   * Runs one fixed simulation step. A replay can supply this step's input after the
   * completed tick is prepared and before any enabled `beforeStep` hook runs.
   */
  step(supplyInput?: StepHook): void {
    const now = this.profilerNow;
    // Systems that are disabled or skipped this step must not keep an old time.
    if (now) for (const info of this.systems) info.lastMs = 0;
    const start = now?.();
    this.world.beginStep();
    const prevStepping = this._isStepping;
    this._isStepping = true;
    const outer = this.activeStepWhere;
    if (process.env.NODE_ENV !== "production") this.activeStepWhere = "step()";
    let committed = false;
    try {
      try {
        this.runStep(supplyInput);
        this.world.commitStep();
        committed = true;
        for (const fn of this.afterSteps) fn();
      } finally {
        if (process.env.NODE_ENV !== "production") this.activeStepWhere = outer;
        this._isStepping = prevStepping;
        for (const fn of this.stepEnds) fn();
      }
    } catch (error) {
      if (committed) throw error;
      const explained = this.explainCapacityError(error);
      this.world.abortStep(
        explained instanceof CapacityError
          ? "capacity"
          : error instanceof UnconsumedEventError
            ? "unconsumed"
            : "error",
      );
      throw explained;
    }
    if (now && start !== undefined) this.lastStepMs = now() - start;
    for (const publish of this.committedSteps) publish();
  }

  /** Host millisecond profiler clock when `setProfiler` is active, or undefined when off. */
  get profilerClock(): (() => number) | undefined {
    return this.profilerNow;
  }

  /**
   * Times systems, frame callbacks, steps and frames with the given millisecond clock, e.g. `platform.clock.now`.
   * Pass undefined to turn it off. Times never enter the World, so hashes do not change.
   */
  setProfiler(now: (() => number) | undefined): void {
    this.profilerNow = now;
    this.lastStepMs = 0;
    this.lastFrameMs = 0;
    for (const info of this.systems) info.lastMs = 0;
    for (const info of this.frames) info.lastMs = 0;
  }

  private runStep(supplyInput?: StepHook): void {
    for (const prepare of this.beforeStepInputs) prepare();
    supplyInput?.(this);
    if (process.env.NODE_ENV !== "production") {
      for (const h of this.stepHooks) {
        if (!h.enabled) continue;
        const outer = this.activeStepWhere;
        this.activeStepWhere = `step hook "${h.name}"`;
        try {
          h.hook(this);
        } finally {
          this.activeStepWhere = outer;
        }
      }
    } else {
      for (const h of this.stepHooks) if (h.enabled) h.hook(this);
    }
    this.world.beginStepSystems();
    const time = this.world.resource(Time);
    this.schedule.run(time.dt);
    // Events live for one step: systems read them within the step, everything else uses onceEvent or onStepEvent.
    // Clearing keeps the step boundary free of pending events, which snapshot() requires.
    for (const sink of this.eventSinks) this.world.events.peek(sink.def, sink.fn);
    const silentOnce = this._executionPhase === "scrub_resim";
    for (const listener of this.onceListeners) listener.collect(this.world, time.step, silentOnce);
    try {
      this.checkUnconsumedEvents(time.step);
    } finally {
      this.world.events.clearAll();
    }
    this._stepMutationEpoch = this.world.mutationEpoch;
    time.elapsed += time.dt;
    time.step += 1;
    this.world.advanceTick();
  }

  /** Runs `n` steps (tests, headless simulation, replay fast-forward). */
  stepN(n: number): void {
    for (let i = 0; i < n; i++) this.step();
  }

  /**
   * Advances by real time: runs the steps owed, delivers `onceEvent`s, then runs the frame callbacks with the
   * interpolation alpha.
   * Call once per display frame.
   */
  frame(realSeconds: number, options?: FrameCallOptions): FrameInfo {
    this.world.assertCanStep();
    const prevOwner = this._frameOwner;
    const prevTimestamp = this._frameTimestampMs;
    const prevCycleId = this._frameCycleId;
    const prevStepStart = this._frameStepStart;
    const prevBudgetSampled = this.budgetSampledInFrame;
    this._frameOwner = options?.owner ?? "manual";
    this._frameTimestampMs = options?.timestampMs;
    this._frameCycleId = options?.cycleId;
    this._frameStepStart = this.stepIndex;
    this.budgetSampledInFrame = false;
    const now = this.profilerNow;
    const start = now?.();
    try {
      for (const fn of this.frameStarts) fn(realSeconds);
      if (this._executionPhase !== "playing") {
        this._displayAlpha = 1;
        if (this._executionPhase === "stepping_once") {
          this.deliverOnceEvents();
        } else {
          for (const listener of this.onceListeners) listener.discardPending();
        }
        this.tellPresentationTime();
        for (const entry of this.frameRunners) {
          if (entry.kind === "presentation") entry.run(NON_PLAYING_FRAME_INFO);
        }
        if (!this.budgetSampledInFrame && this.capacityTracker.hasWarningListeners()) {
          this.capacityTracker.sample(this.stepIndex);
        }
        if (now && start !== undefined) this.lastFrameMs = now() - start;
        return NON_PLAYING_FRAME_INFO;
      }
      const dt = this.time.advance(realSeconds);
      const { steps, alpha } = this.stepper?.(realSeconds) ?? this.runOwedSteps(dt);
      this._displayAlpha = alpha;
      const info: FrameInfo = {
        dt,
        realDt: realSeconds,
        alpha,
        steps,
      };
      this.deliverOnceEvents();
      this.tellPresentationTime();
      for (const entry of this.frameRunners) entry.run(info);
      if (!this.budgetSampledInFrame && this.capacityTracker.hasWarningListeners()) {
        this.capacityTracker.sample(this.stepIndex);
      }
      if (now && start !== undefined) this.lastFrameMs = now() - start;
      return info;
    } finally {
      this._frameOwner = prevOwner;
      this._frameTimestampMs = prevTimestamp;
      this._frameCycleId = prevCycleId;
      this._frameStepStart = prevStepStart;
      this.budgetSampledInFrame = prevBudgetSampled;
    }
  }

  private deliverOnceEvents(): void {
    // Callbacks can share presentation state. All replayed events must be claimed before any callback reads it.
    for (const listener of this.onceListeners) listener.reconcile(this.stepIndex);
    for (const listener of this.onceListeners) listener.dispatch();
  }

  /** Receives the elapsed real seconds before input sampling, simulation steps and event delivery. */
  onFrameStart(fn: (realDt: number) => void): () => void {
    this.frameStarts.push(fn);
    return () => {
      const index = this.frameStarts.indexOf(fn);
      if (index >= 0) this.frameStarts.splice(index, 1);
    };
  }

  /** Prepare derived state from the completed tick before any `beforeStep` hook writes new input. */
  onBeforeStepInputs(fn: () => void): void {
    this.beforeStepInputs.push(fn);
  }

  /** @internal The World's invalidation token after systems and event listeners, before the clock advances. */
  get stepMutationEpoch(): number {
    return this._stepMutationEpoch;
  }

  /** No step runs in the presentation World, so what is drawn of it by the time gets the time of the game. */
  private tellPresentationTime(): void {
    if (!this.shown) return;
    this.presentationTimes ??= [this.world.resource(Time), this.shown.resource(Time)];
    const [game, shown] = this.presentationTimes;
    shown.step = game.step;
    shown.dt = game.dt;
    shown.elapsed = game.elapsed;
  }

  /** The built-in stepper: a fixed-step accumulator. */
  private runOwedSteps(seconds: number): ReturnType<Stepper> {
    const dt = this.stepDt;
    const max = this.options.maxStepsPerFrame ?? 5;
    this.accumulator += seconds;
    let steps = 0;
    while (this.accumulator >= dt && steps < max) {
      this.step();
      this.accumulator -= dt;
      steps++;
    }
    if (this.accumulator >= dt) this.accumulator %= dt;
    return { steps, alpha: this.accumulator / dt };
  }

  /**
   * Replaces the built-in accumulator, e.g. with netcode that waits for other players or runs slightly faster to
   * catch up. It gets real seconds, and `app.time` has no effect: nothing holds a shared simulation back. Undefined
   * restores the built-in one, with no time owed.
   */
  setStepper(stepper: Stepper | undefined): void {
    if (stepper && this.stepper) throw new Error("[app] a stepper already owns this App");
    this.stepper = stepper;
    this.time.ignore(stepper !== undefined);
    this.accumulator = 0;
  }

  /**
   * Shows what happened in the simulation: sounds, particles, shake, screen flashes. Calls `fn` for each `def` event,
   * in the order of the steps, after the steps of a frame and before its frame callbacks.
   *
   * When a rollback runs steps again, `fn` gets only the events that were not there before. One that a correction moves
   * by up to `tolerance` steps is not shown again. Events are the same if `keyOf` gives the same key, and a step may have
   * several with one key. Build the key from what happened and to whom, e.g. the entity that was hit. Leave out entities
   * spawned in the same moment, which may get another id in the corrected step, and positions, which change a little.
   *
   * `ev` is a shallow copy that `fn` may keep; `nth` counts a key within its step, from 1. Events more than
   * `ROLLBACK_WINDOW` steps old are dropped, so a fast-forward does not play everything at once.
   */
  onceEvent<T extends object>(
    def: EventDef<string, T>,
    keyOf: (ev: Readonly<T>) => string | number,
    fn: OnceHandler<T>,
    options: OnceOptions = {},
  ): () => void {
    const listener = new OnceListener(def, keyOf, fn, this.options.rollback ?? false, options);
    const entry = listener as unknown as OnceListener<object>;
    this.onceListeners.add(entry);
    return () => {
      this.onceListeners.delete(entry);
    };
  }

  /**
   * Calls `fn` at the end of every step for each `def` event emitted during it (after all systems ran), and again when
   * a rollback runs the step again. The event object is pooled: copy what you need. For tests and tools; presentation
   * uses `onceEvent`, and gameplay systems read events inside the step.
   */
  onStepEvent<T extends object>(
    def: EventDef<string, T>,
    fn: (ev: Readonly<T>) => void,
  ): () => void {
    const sink = { def: def as EventDef<string, object>, fn: fn as (ev: object) => void };
    this.eventSinks.push(sink);
    return () => {
      const i = this.eventSinks.indexOf(sink);
      if (i >= 0) this.eventSinks.splice(i, 1);
    };
  }

  /**
   * Calls `fn` after every step, once the World is at the step boundary (safe to hash or snapshot).
   * It must not write to the World.
   * Use `committed` to publish observations only after all normal observers and cleanup hooks succeed.
   */
  onAfterStep(fn: () => void, options?: { readonly committed: true }): () => void {
    const listeners = options?.committed ? this.committedSteps : this.afterSteps;
    listeners.push(fn);
    return () => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  private checkUnconsumedEvents(step: number): void {
    if (!this.unconsumedTracker) return;
    const policy = this.options.unconsumedEvents;
    if (
      policy === undefined &&
      this.requiredEvents.size === 0 &&
      this.unconsumedListeners.length === 0
    ) {
      return;
    }
    const reports = this.unconsumedTracker.collect(step);
    if (reports.length === 0) return;

    const listeners =
      this.unconsumedListeners.length > 0 ? [...this.unconsumedListeners] : undefined;
    if (typeof policy === "function") {
      for (const report of reports) policy(report);
    }
    if (listeners) {
      for (const report of reports) {
        for (const fn of listeners) fn(report);
      }
    }

    let toThrow: UnconsumedEventReport[] | undefined;
    if (policy === "throw") {
      toThrow = reports;
    } else if (policy === undefined && this.requiredEvents.size > 0) {
      toThrow = reports.filter((r) => this.requiredEvents.has(r.event.id));
    }
    if (toThrow && toThrow.length > 0) {
      throw new UnconsumedEventError(formatUnconsumedError(toThrow));
    }
  }

  /**
   * Notifies `fn` right before `world.events.clearAll()` whenever an event channel emitted in the
   * step was neither read by a system (`drain`/`peek`) nor subscribed via `onceEvent`/`onStepEvent`.
   * Inactive in production unless `AppOptions.unconsumedEvents` is explicitly set.
   */
  onUnconsumedEvent(fn: UnconsumedEventHandler): () => void {
    if (!this.unconsumedTracker) return () => {};
    this.unconsumedListeners.push(fn);
    return () => {
      const i = this.unconsumedListeners.indexOf(fn);
      if (i >= 0) this.unconsumedListeners.splice(i, 1);
    };
  }

  /**
   * Calls `fn` when a step is over, even if it threw. For closing scopes opened in a step hook;
   * unlike `onAfterStep`, the World may be mid-step.
   */
  onStepEnd(fn: () => void): () => void {
    this.stepEnds.push(fn);
    return () => {
      const i = this.stepEnds.indexOf(fn);
      if (i >= 0) this.stepEnds.splice(i, 1);
    };
  }
}

export function createApp(options?: AppOptions): AppBuilder {
  return new AppBuilder(options);
}
