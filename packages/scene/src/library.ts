import {
  defineRuntimeResource,
  type AnyComponentDef,
  type AnyDataComponentDef,
  type BlueprintDef,
  type BlueprintEntry,
  type ComponentLifecycleHandlers,
  type ComponentSchema,
  type EntityId,
  type ObserveOptions,
  type TagDef,
  type TagLifecycleHandlers,
  type Unsubscribe,
  type World,
} from "@takten/ecs";
import type { App } from "@takten/core";
import { Context, Effect, Exit, Scope } from "effect";

import {
  hashOf,
  isSceneDataLayout,
  type AnySceneDefinition,
  type SceneHookContext,
  type SceneScreenHostApi,
  type SceneScreenMountRequest,
} from "./defineScene";
import { indexSceneDefinitions } from "./launch";
import type { CompiledPrefab, CompiledScene, LoadOptions, SceneData, SceneUiRef } from "./load";
import { SceneScoped, SceneState } from "./members";
import {
  spawnPrefab,
  type PrefabInstance,
  type PrefabOverrides,
  type SceneInstance,
} from "./spawn";

export { hashOf };

/** Typed scene-scoped runtime resource key; created/set within an active scene and disposed on leave. */
export interface SceneResourceDef<TName extends string = string, TValue = unknown> {
  readonly id: number;
  readonly name: TName;
  create?(scene: SceneContext): TValue;
  dispose?(value: TValue, scene: SceneContext): void;
}

let nextSceneResourceId = 1;

/** Defines a typed runtime resource scoped to a single active scene instance. */
export function defineSceneResource<const TName extends string, TValue>(
  name: TName,
  options?: {
    readonly create?: (scene: SceneContext) => TValue;
    readonly dispose?: (value: TValue, scene: SceneContext) => void;
  },
): SceneResourceDef<TName, TValue> {
  if (!name) throw new Error("[scene] SceneResource name must be a non-empty string");
  return {
    id: nextSceneResourceId++,
    name,
    create: options?.create,
    dispose: options?.dispose,
  };
}

/** Active scene instance lifecycle scope and resource container. */
export interface SceneContext {
  /** Spawns a scene-owned (`SceneScoped`) entity, ECS blueprint, or compiled prefab. */
  spawn(): EntityId;
  spawn(blueprint: BlueprintDef, overrides?: readonly BlueprintEntry[]): EntityId;
  spawn<TShape>(
    prefab: CompiledPrefab<TShape>,
    overrides?: PrefabOverrides<NoInfer<TShape>>,
    parent?: EntityId,
    options?: { readonly appearance?: string },
  ): PrefabInstance<Extract<keyof TShape, string>>;
  readonly file: string;
  readonly switches: number;
  readonly world: World;
  readonly instance: SceneInstance | undefined;
  /** Effect Closeable Scope tied to this scene instance (forked from `App.scope` when available). */
  readonly scope: Scope.Closeable;
  readonly disposed: boolean;
  get<TValue>(def: SceneResourceDef<string, TValue>): TValue;
  tryGet<TValue>(def: SceneResourceDef<string, TValue>): TValue | undefined;
  set<TValue>(def: SceneResourceDef<string, TValue>, value: TValue): void;
  has(def: SceneResourceDef): boolean;
  /** Registers a deterministic LIFO cleanup callback executed when leaving this scene or disposing the World. */
  onCleanup(fn: () => void): Unsubscribe;
  /** Registers `dispose(value)` on this scene's cleanup list and returns `value`. */
  acquire<TValue>(value: TValue, dispose: (value: TValue) => void): TValue;
  /** Subscribes to component/tag lifecycle events and automatically tears down on scene leave. */
  observe<TSchema extends ComponentSchema>(
    def: AnyDataComponentDef<TSchema>,
    handlers: ComponentLifecycleHandlers<TSchema>,
    options?: ObserveOptions,
  ): Unsubscribe;
  observe(def: TagDef, handlers: TagLifecycleHandlers, options?: ObserveOptions): Unsubscribe;
}

/** Handle returned by a `SceneUiHost` when mounting a scene-declared UI overlay. */
export interface MountedUiOverlay {
  unmount(): void;
}

export interface SceneUiMountContext {
  readonly scene: string;
  readonly switches: number;
  readonly context: SceneContext;
  readonly world: World;
}

/** Engine UI overlay host adapter contract plugged into `scenesPlugin` via `SceneUiOverlayHost` or `registerSceneUiHost`. */
export interface SceneUiHost<TNode = unknown> {
  mount(ref: SceneUiRef, context: SceneUiMountContext): MountedUiOverlay | (() => void) | void;
  mountScreen?<TScreenProps>(
    request: SceneScreenMountRequest<TScreenProps, TNode>,
  ): MountedUiOverlay | (() => void) | void;
}

/** Effect service key for providing a `SceneUiHost` adapter to `scenesPlugin`. */
export class SceneUiOverlayHost extends Context.Service<SceneUiOverlayHost, SceneUiHost>()(
  "@takten/scene/SceneUiOverlayHost",
) {}

export interface SceneEnterEvent {
  readonly file: string;
  readonly switches: number;
  readonly reason: "enter" | "restore";
  readonly isScrubbing: boolean;
  readonly context: SceneContext;
  readonly instance: SceneInstance | undefined;
  readonly world: World;
}

export interface SceneLeaveEvent {
  readonly file: string;
  readonly switches: number;
  readonly reason: "leave" | "restore" | "dispose";
  readonly isScrubbing: boolean;
  readonly context: SceneContext;
  readonly world: World;
}

export type SceneEnterListener = (event: SceneEnterEvent) => void;
export type SceneLeaveListener = (event: SceneLeaveEvent) => void;

export type SceneTransitionStatus = "pending" | "completed" | "superseded" | "failed" | "cancelled";

export type SceneTransitionOutcome =
  | { readonly status: "completed"; readonly file: string; readonly switches: number }
  | { readonly status: "superseded" | "cancelled"; readonly file: string }
  | { readonly status: "failed"; readonly file: string; readonly error: unknown };

export interface SceneTransitionHandle {
  readonly id: number;
  readonly file: string;
  readonly status: SceneTransitionStatus;
  readonly switches?: number;
  readonly error?: unknown;
  cancel(): boolean;
  readonly completed: Promise<SceneTransitionOutcome>;
}

export type SceneTransitionListener = (
  outcome: SceneTransitionOutcome,
  handle: SceneTransitionHandle,
) => void;

export interface PendingSceneTransition {
  readonly hash: number;
  readonly file: string;
  readonly paramsBytes: Uint8Array;
  readonly handle: SceneTransitionHandleImpl;
}

export class SceneTransitionHandleImpl implements SceneTransitionHandle {
  status: SceneTransitionStatus = "pending";
  switches?: number;
  error?: unknown;
  private promise?: Promise<SceneTransitionOutcome>;
  private resolveFn?: (outcome: SceneTransitionOutcome) => void;
  private settledOutcome?: SceneTransitionOutcome;

  constructor(
    readonly id: number,
    readonly file: string,
    private readonly onCancel: (self: SceneTransitionHandleImpl) => boolean,
  ) {}

  get completed(): Promise<SceneTransitionOutcome> {
    if (this.promise === undefined) {
      if (this.settledOutcome !== undefined) {
        this.promise = Promise.resolve(this.settledOutcome);
      } else {
        this.promise = new Promise<SceneTransitionOutcome>((resolve) => {
          this.resolveFn = resolve;
        });
      }
    }
    return this.promise;
  }

  cancel(): boolean {
    if (this.status !== "pending") return false;
    return this.onCancel(this);
  }

  settle(outcome: SceneTransitionOutcome): void {
    if (this.status !== "pending") return;
    this.status = outcome.status;
    if (outcome.status === "completed") this.switches = outcome.switches;
    if (outcome.status === "failed") this.error = outcome.error;
    this.settledOutcome = outcome;
    this.resolveFn?.(outcome);
  }
}

interface StoredSceneResource {
  readonly def: SceneResourceDef<string, unknown>;
  value: unknown;
}

export class SceneScopeImpl implements SceneHookContext<unknown> {
  readonly scope: Scope.Closeable;
  disposed = false;
  private readonly cleanups: (() => void)[] = [];
  private readonly resources = new Map<number, StoredSceneResource>();

  constructor(
    private readonly library: SceneLibrary,
    readonly file: string,
    readonly switches: number,
    readonly world: World,
    readonly instance: SceneInstance | undefined,
    readonly params: unknown = undefined,
  ) {
    // Independent Closeable so App.scope teardown closes active scene -> cleanups -> resources -> scope in order.
    this.scope = Scope.makeUnsafe("sequential");
  }

  get id(): string {
    return this.file;
  }

  spawn(): EntityId;
  spawn(blueprint: BlueprintDef, overrides?: readonly BlueprintEntry[]): EntityId;
  spawn<TShape>(
    prefab: CompiledPrefab<TShape>,
    overrides?: PrefabOverrides<NoInfer<TShape>>,
    parent?: EntityId,
    options?: { readonly appearance?: string },
  ): PrefabInstance<Extract<keyof TShape, string>>;
  spawn(
    target?: BlueprintDef | CompiledPrefab<unknown>,
    overrides?: readonly BlueprintEntry[] | PrefabOverrides<unknown>,
    parent?: EntityId,
    options?: { readonly appearance?: string },
  ): EntityId | PrefabInstance<string> {
    this.assertOpen("spawn");
    if (target === undefined) {
      const eid = this.world.spawn();
      if (this.world.hasResource(SceneState)) this.world.addTag(eid, SceneScoped);
      return eid;
    }
    if ("entries" in target) {
      const eid = this.world.spawnBlueprint(
        target,
        overrides as readonly BlueprintEntry[] | undefined,
      );
      if (this.world.hasResource(SceneState)) this.world.addTag(eid, SceneScoped);
      return eid;
    }
    return spawnPrefab(
      { world: this.world },
      target,
      overrides as PrefabOverrides<unknown> | undefined,
      parent,
      { ...options, ownership: "scene" },
    );
  }

  resource<TValue>(def: SceneResourceDef<string, TValue>): TValue;
  resource<TValue>(def: SceneResourceDef<string, TValue>, value: TValue): TValue;
  resource<TValue>(def: SceneResourceDef<string, TValue>, value?: TValue): TValue {
    if (arguments.length >= 2) {
      this.set(def, value as TValue);
      return value as TValue;
    }
    return this.get(def);
  }

  private assertOpen(op: string): void {
    if (this.disposed) {
      throw new Error(
        `[scene] ${this.file} (visit ${this.switches}): cannot ${op} after scene leave`,
      );
    }
  }

  get<TValue>(def: SceneResourceDef<string, TValue>): TValue {
    this.assertOpen(`get resource "${def.name}"`);
    const existing = this.resources.get(def.id);
    if (existing !== undefined) return existing.value as TValue;
    if (def.create === undefined) {
      throw new Error(
        `[scene] ${this.file}: SceneResource "${def.name}" has no value (provide create() or call scene.set first)`,
      );
    }
    const value = def.create(this);
    this.resources.set(def.id, {
      def: def as SceneResourceDef<string, unknown>,
      value,
    });
    return value;
  }

  tryGet<TValue>(def: SceneResourceDef<string, TValue>): TValue | undefined {
    const existing = this.resources.get(def.id);
    return existing !== undefined ? (existing.value as TValue) : undefined;
  }

  set<TValue>(def: SceneResourceDef<string, TValue>, value: TValue): void {
    this.assertOpen(`set resource "${def.name}"`);
    const existing = this.resources.get(def.id);
    if (existing !== undefined) {
      const old = existing.value;
      existing.value = value;
      existing.def.dispose?.(old, this);
      return;
    }
    this.resources.set(def.id, {
      def: def as SceneResourceDef<string, unknown>,
      value,
    });
  }

  has(def: SceneResourceDef): boolean {
    return this.resources.has(def.id);
  }

  onCleanup(fn: () => void): Unsubscribe {
    if (this.disposed) {
      fn();
      return () => {};
    }
    let active = true;
    const wrapped = () => {
      if (!active) return;
      active = false;
      fn();
    };
    this.cleanups.push(wrapped);
    return () => {
      if (!active) return;
      active = false;
      const idx = this.cleanups.indexOf(wrapped);
      if (idx !== -1) this.cleanups.splice(idx, 1);
    };
  }

  acquire<TValue>(value: TValue, dispose: (value: TValue) => void): TValue {
    this.onCleanup(() => dispose(value));
    return value;
  }

  observe<TSchema extends ComponentSchema>(
    def: AnyDataComponentDef<TSchema>,
    handlers: ComponentLifecycleHandlers<TSchema>,
    options?: ObserveOptions,
  ): Unsubscribe;
  observe(def: TagDef, handlers: TagLifecycleHandlers, options?: ObserveOptions): Unsubscribe;
  observe(
    def: AnyComponentDef,
    handlers: ComponentLifecycleHandlers<ComponentSchema> | TagLifecycleHandlers,
    options?: ObserveOptions,
  ): Unsubscribe {
    this.assertOpen(`observe "${def.name}"`);
    const unsubWorld =
      def.storage === "tag"
        ? this.world.observe(def, handlers as TagLifecycleHandlers, options)
        : this.world.observe(def, handlers as ComponentLifecycleHandlers<ComponentSchema>, options);
    const unsubCleanup = this.onCleanup(unsubWorld);
    return () => {
      unsubCleanup();
      unsubWorld();
    };
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    let firstError: unknown;
    let failed = false;
    const capture = (fn: () => void) => {
      try {
        fn();
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    };

    while (this.cleanups.length > 0) {
      const fn = this.cleanups.pop()!;
      capture(fn);
    }

    const resEntries = [...this.resources.values()];
    this.resources.clear();
    for (let i = resEntries.length - 1; i >= 0; i--) {
      const entry = resEntries[i]!;
      if (entry.def.dispose) {
        capture(() => entry.def.dispose!(entry.value, this));
      }
    }

    const eff = Scope.closeUnsafe(this.scope, Exit.void);
    if (eff !== undefined) {
      this.library.scheduleScopeClose(eff);
    }
    if (failed) throw firstError;
  }
}

export interface ActiveSceneEntry {
  readonly hash: number;
  readonly switches: number;
  readonly paramsBytes: Uint8Array;
  readonly data?: SceneData;
  readonly compiled?: CompiledScene;
  readonly definition?: AnySceneDefinition;
  readonly context: SceneScopeImpl;
}

export interface RegisteredUiHost {
  readonly host: SceneUiHost;
  unmountActive: () => void;
  unmountScreenActive?: () => void;
}

export interface RegisteredScreenHost {
  readonly host: SceneScreenHostApi;
  unmountActive: () => void;
}

export interface SceneLibrary {
  readonly scenes: Map<number, SceneData>;
  readonly definitions: Map<number, AnySceneDefinition>;
  register(scene: AnySceneDefinition): void;
  options: LoadOptions;
  notLoaded: ReadonlyMap<number, string>;
  /** What `prepareScene` was told that code spawns in a scene. */
  readonly spawned: Map<number, readonly SceneData[]>;
  /** Scenes that `prepareScene` loaded since the last switch. */
  readonly prepared: Set<number>;
  app?: App;
  forkReady: boolean;
  active: ActiveSceneEntry | null;
  readonly uiHosts: RegisteredUiHost[];
  serviceUiHost?: RegisteredUiHost;
  readonly screenHosts: RegisteredScreenHost[];
  serviceScreenHost?: RegisteredScreenHost;
  readonly enterListeners: SceneEnterListener[];
  readonly leaveListeners: SceneLeaveListener[];
  readonly transitionListeners: SceneTransitionListener[];
  nextTransitionId: number;
  pendingTransition: PendingSceneTransition | null;
  inFlightTransition: PendingSceneTransition | null;
  readonly pendingCloseEffects: Effect.Effect<void>[];
  scheduleScopeClose(effect: Effect.Effect<void>): void;
  drainScopeCloses(): void;
  onRestoreHandler?: (world: World) => void;
}

export function createSceneLibrary(): SceneLibrary {
  const scenes = new Map<number, SceneData>();
  const definitions = new Map<number, AnySceneDefinition>();
  const library: SceneLibrary = {
    scenes,
    definitions,
    register(scene) {
      const hash = scene.hash;
      if (definitions.get(hash) === scene) return;
      const delayed = library.notLoaded.get(hash);
      if (delayed)
        throw new Error(`[scene] definition "${scene.id}" collides with layout ${delayed}`);
      indexSceneDefinitions(
        [...definitions.values(), scene],
        [...scenes.values()].map((s) => s.file),
      );
      definitions.set(hash, scene);
      if (scene.layout !== undefined && isSceneDataLayout(scene.layout)) {
        const layoutHash = hashOf(scene.layout.file);
        const other = scenes.get(layoutHash)?.file;
        if (!other) scenes.set(layoutHash, scene.layout);
      }
    },
    options: {
      components: new Map(),
      relations: new Map(),
      resolveAsset: () => 0,
    },
    notLoaded: new Map(),
    spawned: new Map(),
    prepared: new Set(),
    forkReady: false,
    active: null,
    uiHosts: [],
    screenHosts: [],
    enterListeners: [],
    leaveListeners: [],
    transitionListeners: [],
    nextTransitionId: 1,
    pendingTransition: null,
    inFlightTransition: null,
    pendingCloseEffects: [],
    scheduleScopeClose(effect) {
      const safe = Effect.uninterruptible(effect);
      if (this.app && this.forkReady && !this.app.isStepping) {
        this.app.forkEngine(safe);
      } else {
        this.pendingCloseEffects.push(safe);
      }
    },
    drainScopeCloses() {
      if (!this.app || !this.forkReady || this.app.isStepping) return;
      while (this.pendingCloseEffects.length > 0) {
        const eff = this.pendingCloseEffects.shift()!;
        this.app.forkEngine(Effect.uninterruptible(eff));
      }
    },
  };
  return library;
}

function closeLibraryForDispose(library: SceneLibrary): void {
  if (library.pendingTransition) {
    const pending = library.pendingTransition;
    library.pendingTransition = null;
    pending.handle.settle({ status: "cancelled", file: pending.file });
  }
  if (library.inFlightTransition) {
    const inFlight = library.inFlightTransition;
    library.inFlightTransition = null;
    inFlight.handle.settle({ status: "cancelled", file: inFlight.file });
  }
  const active = library.active;
  if (active === null) return;
  library.active = null;
  const event: SceneLeaveEvent = {
    file: active.context.file,
    switches: active.switches,
    reason: "dispose",
    isScrubbing: library.app?.executionPhase === "scrub_resim",
    context: active.context,
    world: active.context.world,
  };
  let firstError: unknown;
  let failed = false;
  for (const listener of library.leaveListeners.slice()) {
    try {
      listener(event);
    } catch (error) {
      if (!failed) {
        failed = true;
        firstError = error;
      }
    }
  }
  if (active.definition?.onLeave) {
    try {
      active.definition.onLeave(active.context);
    } catch (error) {
      if (!failed) {
        failed = true;
        firstError = error;
      }
    }
  }
  try {
    active.context.close();
  } catch (error) {
    if (!failed) {
      failed = true;
      firstError = error;
    }
  }
  if (failed) throw firstError;
}

export function disposeLibraryEffect(library: SceneLibrary): Effect.Effect<void> {
  return Effect.uninterruptible(
    Effect.gen(function* () {
      const wasForkReady = library.forkReady;
      library.forkReady = false;
      let firstError: unknown;
      let failed = false;
      try {
        closeLibraryForDispose(library);
      } catch (error) {
        failed = true;
        firstError = error;
      } finally {
        library.forkReady = wasForkReady;
      }
      while (library.pendingCloseEffects.length > 0) {
        const eff = library.pendingCloseEffects.shift()!;
        yield* Effect.uninterruptible(eff);
      }
      if (failed) throw firstError;
    }),
  );
}

function disposeLibrary(library: SceneLibrary): void {
  let firstError: unknown;
  let failed = false;
  try {
    closeLibraryForDispose(library);
  } catch (error) {
    failed = true;
    firstError = error;
  }
  library.drainScopeCloses();
  if (library.forkReady) library.pendingCloseEffects.length = 0;
  if (failed) throw firstError;
}

export const Library = defineRuntimeResource("SceneLibrary", {
  create: createSceneLibrary,
  onRestore: (library, world) => library.onRestoreHandler?.(world),
  dispose: disposeLibrary,
});

export function findSceneData(library: SceneLibrary, hash: number): SceneData | undefined {
  const direct = library.scenes.get(hash);
  if (direct) return direct;
  const layout = library.definitions.get(hash)?.layout;
  if (layout === undefined) return undefined;
  if (typeof layout === "string") return library.scenes.get(hashOf(layout));
  return isSceneDataLayout(layout) ? layout : undefined;
}

export function findCompiledLayout(library: SceneLibrary, hash: number): CompiledScene | undefined {
  const layout = library.definitions.get(hash)?.layout;
  if (layout === undefined || typeof layout === "string" || isSceneDataLayout(layout)) {
    return undefined;
  }
  return layout;
}

export function sceneLabel(library: SceneLibrary, hash: number): string | undefined {
  return library.definitions.get(hash)?.id ?? library.scenes.get(hash)?.file;
}

export function sceneEntityIdAt(
  library: SceneLibrary,
  hash: number,
  index: number,
): string | undefined {
  return (
    findSceneData(library, hash)?.entities[index]?.id ??
    findCompiledLayout(library, hash)?.entities[index]?.id
  );
}

export function sceneData(library: SceneLibrary, hash: number, file?: string): SceneData {
  const scene = findSceneData(library, hash);
  if (scene) return scene;
  const layout = library.definitions.get(hash)?.layout;
  const missingHash = typeof layout === "string" ? hashOf(layout) : hash;
  const missingName = typeof layout === "string" ? layout : (file ?? sceneLabel(library, hash));
  const why = library.notLoaded.get(missingHash);
  if (why !== undefined) throw new Error(`[scene] not loaded: ${why}`);
  throw new Error(
    `[scene] ${missingName ?? "the requested scene"} was not provided; there are: ${[...library.scenes.values()].map((s) => s.file).join(", ")}`,
  );
}

/** The data that `provideScenes` or its function got, e.g. for `sceneAssets`. Throws if it is not there yet. */
export const providedScene = (world: World, file: string): SceneData =>
  sceneData(world.getResource(Library), hashOf(file), file);
