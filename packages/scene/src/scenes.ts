import {
  isNullEntity,
  Read,
  type EntityId,
  type SlotIndex,
  type Unsubscribe,
  type World,
  With,
} from "@takten/ecs";
import { FRAME_ORDER, type App, type Plugin } from "@takten/core";
import { ChildOf } from "@takten/transform";

import {
  EMPTY_PARAM_BYTES,
  SceneScreenHost,
  decodeSceneParams,
  encodeSceneParams,
  isSceneDataLayout,
  isSceneDefinition,
  readRawParamSlice,
  readSceneParamsBuffer,
  writeSceneParamsBuffer,
  type AnySceneDefinition,
  type SceneDefinition,
  type SceneParamsArgs,
  type SceneScreenHostApi,
  type SceneScreenMountRequest,
} from "./defineScene";
import {
  Library,
  SceneScopeImpl,
  SceneTransitionHandleImpl,
  SceneUiOverlayHost,
  disposeLibraryEffect,
  findCompiledLayout,
  findSceneData,
  hashOf,
  providedScene,
  sceneData,
  sceneEntityIdAt,
  sceneLabel,
  type MountedUiOverlay,
  type RegisteredScreenHost,
  type RegisteredUiHost,
  type SceneContext,
  type SceneEnterListener,
  type SceneLeaveEvent,
  type SceneLeaveListener,
  type SceneLibrary,
  type SceneTransitionHandle,
  type SceneTransitionListener,
  type SceneTransitionOutcome,
  type SceneUiHost,
} from "./library";
import { checkTargets, inputSceneHash, sceneIdentities } from "./identity";
import { initializePrefabSources } from "./dynamic";
import { createBindings, registerPresentation } from "./bindings";
import { indexSceneDefinitions } from "./launch";
import { loadScene, type CompiledScene, type LoadOptions, type SceneData } from "./load";
import { assertLoaded, createSceneLoading } from "./loading";
import {
  KeepOnSceneSwitch,
  NextSceneParams,
  Persistent,
  SceneInput,
  SceneOrigin,
  SceneParams,
  SceneScoped,
  SceneState,
} from "./members";
import {
  sceneInstance,
  spawnValidatedScene,
  validateSceneSpawn,
  type SceneInstance,
} from "./spawn";

declare const ENGINE_SPATIAL_SCENE: boolean;

export interface ProvideOptions extends Omit<LoadOptions, "components" | "relations"> {
  /** Scenes that are added later: file to what is missing, e.g. `load the subpackage "cave" first`. For errors only. */
  readonly notLoaded?: ReadonlyMap<string, string>;
}

function resolveWorld(target: World | Pick<App, "world">): World {
  return "world" in target ? target.world : target;
}

function readSceneInput(world: World): { hash: number; paramsBytes: Uint8Array } {
  const bytes = world.readRawResource(SceneInput);
  const hash = inputSceneHash(bytes);
  return { hash, paramsBytes: hash === 0 ? EMPTY_PARAM_BYTES : readRawParamSlice(bytes, 4) };
}

function clearSceneInput(world: World): void {
  const bytes = world.readRawResource(SceneInput);
  if (bytes[0] || bytes[1] || bytes[2] || bytes[3]) world.rawResource(SceneInput).fill(0);
}

function writeSceneInput(bytes: Uint8Array, hash: number, paramsBytes: Uint8Array): void {
  bytes[0] = hash & 0xff;
  bytes[1] = (hash >>> 8) & 0xff;
  bytes[2] = (hash >>> 16) & 0xff;
  bytes[3] = (hash >>> 24) & 0xff;
  writeSceneParamsBuffer(bytes, 4, paramsBytes);
}

function toUnmountFn(handle: MountedUiOverlay | (() => void) | void): (() => void) | undefined {
  if (typeof handle === "function") return handle;
  if (handle !== undefined) return () => handle.unmount();
  return undefined;
}

function runCleanupList(unmounts: (() => void)[]): void {
  let firstError: unknown;
  let failed = false;
  for (let i = unmounts.length - 1; i >= 0; i--) {
    try {
      unmounts[i]!();
    } catch (error) {
      if (!failed) {
        failed = true;
        firstError = error;
      }
    }
  }
  if (failed) throw firstError;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

type SceneUiSource = Pick<SceneData | CompiledScene, "file" | "ui">;

function mountHostOnScene(
  entry: RegisteredUiHost,
  source: SceneUiSource | undefined,
  switches: number,
  context: SceneScopeImpl,
  world: World,
): void {
  entry.unmountActive();
  if (!source?.ui || source.ui.length === 0) return;
  const unmounts: (() => void)[] = [];
  try {
    for (const ref of source.ui) {
      const unmount = toUnmountFn(
        entry.host.mount(ref, { scene: source.file, switches, context, world }),
      );
      if (unmount) unmounts.push(unmount);
    }
  } catch (error) {
    try {
      runCleanupList(unmounts);
    } catch {
      // Keep the primary mount failure while cleaning up partial mounts.
    }
    throw error;
  }
  if (unmounts.length === 0) return;
  let active = true;
  const unmountAll = () => {
    if (!active) return;
    active = false;
    if (entry.unmountActive === unmountAll) entry.unmountActive = () => {};
    runCleanupList(unmounts);
  };
  entry.unmountActive = unmountAll;
  context.onCleanup(unmountAll);
}

function mountScreenOnTarget(
  unmountSlot: { unmountActive: () => void },
  mountFn: (req: SceneScreenMountRequest) => MountedUiOverlay | (() => void) | void,
  definition: AnySceneDefinition | undefined,
  switches: number,
  context: SceneScopeImpl,
  world: World,
  props: unknown,
): void {
  unmountSlot.unmountActive();
  if (!definition?.screen) return;
  const unmount = toUnmountFn(
    mountFn({
      scene: definition.id,
      switches,
      context,
      world,
      screen: definition.screen,
      props,
    }),
  );
  if (!unmount) return;
  let active = true;
  const wrapped = () => {
    if (!active) return;
    active = false;
    if (unmountSlot.unmountActive === wrapped) unmountSlot.unmountActive = () => {};
    unmount();
  };
  unmountSlot.unmountActive = wrapped;
  context.onCleanup(wrapped);
}

function mountUiEntryScreen(
  entry: RegisteredUiHost,
  definition: AnySceneDefinition,
  switches: number,
  context: SceneScopeImpl,
  world: World,
  props: unknown,
): void {
  const mountScreen = entry.host.mountScreen;
  if (!mountScreen) return;
  entry.unmountScreenActive ??= () => {};
  const slot = {
    get unmountActive() {
      return entry.unmountScreenActive!;
    },
    set unmountActive(fn: () => void) {
      entry.unmountScreenActive = fn;
    },
  };
  mountScreenOnTarget(
    slot,
    (req) => mountScreen.call(entry.host, req),
    definition,
    switches,
    context,
    world,
    props,
  );
}

function hasRegisteredScreenHost(library: SceneLibrary): boolean {
  return (
    library.serviceScreenHost !== undefined ||
    library.screenHosts.length > 0 ||
    library.serviceUiHost?.host.mountScreen !== undefined ||
    library.uiHosts.some((entry) => entry.host.mountScreen !== undefined)
  );
}

function mountAllUiHosts(
  library: SceneLibrary,
  data: SceneData | undefined,
  compiled: CompiledScene | undefined,
  definition: AnySceneDefinition | undefined,
  switches: number,
  context: SceneScopeImpl,
  world: World,
): void {
  const uiSource = data ?? compiled;
  if (library.serviceUiHost) {
    mountHostOnScene(library.serviceUiHost, uiSource, switches, context, world);
  }
  for (const entry of library.uiHosts) {
    mountHostOnScene(entry, uiSource, switches, context, world);
  }
  if (!definition?.screen) {
    library.serviceScreenHost?.unmountActive();
    for (const entry of library.screenHosts) entry.unmountActive();
    for (const entry of library.uiHosts) entry.unmountScreenActive?.();
    library.serviceUiHost?.unmountScreenActive?.();
    return;
  }
  if (!hasRegisteredScreenHost(library)) return;
  const props = definition.screenProps ? definition.screenProps(context) : {};
  if (library.serviceScreenHost) {
    mountScreenOnTarget(
      library.serviceScreenHost,
      (req) => library.serviceScreenHost!.host.mount(req),
      definition,
      switches,
      context,
      world,
      props,
    );
  }
  for (const entry of library.screenHosts) {
    mountScreenOnTarget(
      entry,
      (req) => entry.host.mount(req),
      definition,
      switches,
      context,
      world,
      props,
    );
  }
  if (library.serviceUiHost) {
    mountUiEntryScreen(library.serviceUiHost, definition, switches, context, world, props);
  }
  for (const entry of library.uiHosts) {
    mountUiEntryScreen(entry, definition, switches, context, world, props);
  }
}

function activateScene(
  library: SceneLibrary,
  world: World,
  hash: number,
  file: string,
  data: SceneData | undefined,
  compiled: CompiledScene | undefined,
  definition: AnySceneDefinition | undefined,
  switches: number,
  instance: SceneInstance | undefined,
  params: unknown,
  paramsBytes: Uint8Array,
  reason: "enter" | "restore",
): void {
  const context = new SceneScopeImpl(library, file, switches, world, instance, params);
  library.active = { hash, switches, paramsBytes, data, compiled, definition, context };
  const isStillCurrent = () => library.active?.context === context && !context.disposed;
  try {
    if (reason === "enter") {
      definition?.onEnter?.(context);
      if (!isStillCurrent()) return;
    }
    mountAllUiHosts(library, data, compiled, definition, switches, context, world);
    if (!isStillCurrent()) return;
  } catch (error) {
    if (library.active?.context === context) {
      library.active = null;
    }
    try {
      context.close();
    } catch {
      // Preserve the primary mount/enter error while releasing partial scene cleanups.
    }
    throw error;
  }
  const event = {
    file,
    switches,
    reason,
    isScrubbing: library.app?.executionPhase === "scrub_resim",
    context,
    instance,
    world,
  } as const;
  for (const listener of library.enterListeners.slice()) {
    listener(event);
  }
}

/** Destroyed parts retain their original IDs so rewinding the same visit can revive them. */
function sameLiveParts(
  world: World,
  library: SceneLibrary,
  instance: SceneInstance,
  hash: number,
  switches: number,
): boolean {
  let matched = 0;
  let conflict = false;
  world.query(Read(SceneOrigin)).each((eid, origin) => {
    if (origin.scene !== hash || origin.visit !== switches) return;
    const part = sceneEntityIdAt(library, hash, origin.index);
    if (part === undefined || instance.entities.get(part) !== eid) conflict = true;
    else matched++;
  });
  if (conflict) return false;
  if (matched === instance.entities.size) return true;
  // In a different App a formerly bound ID may now belong to a non-scene entity.
  let live = 0;
  for (const eid of instance.entities.values()) {
    if (world.isActive(eid)) live++;
  }
  return live === matched;
}

function reconstructInstance(
  library: SceneLibrary,
  world: World,
  hash: number,
  switches: number,
): SceneInstance | undefined {
  const found: { readonly index: number; readonly eid: EntityId }[] = [];
  world.query(Read(SceneOrigin)).each((eid, origin) => {
    if (origin.scene === hash && origin.visit === switches)
      found.push({ index: origin.index, eid });
  });
  if (found.length === 0 && !findSceneData(library, hash) && !findCompiledLayout(library, hash)) {
    return undefined;
  }
  found.sort((a, b) => a.index - b.index);
  const stableIds: string[] = [];
  const ids: EntityId[] = [];
  for (const item of found) {
    const id = sceneEntityIdAt(library, hash, item.index);
    if (id === undefined) continue;
    stableIds.push(id);
    ids.push(item.eid);
  }
  const label =
    findSceneData(library, hash)?.file ??
    findCompiledLayout(library, hash)?.file ??
    sceneLabel(library, hash) ??
    String(hash);
  return sceneInstance(world, label, stableIds, ids);
}

function closeActiveScene(library: SceneLibrary, world: World, reason: "leave" | "restore"): void {
  const active = library.active;
  if (!active) return;
  library.active = null;
  const event: SceneLeaveEvent = {
    file: active.context.file,
    switches: active.switches,
    reason,
    isScrubbing: library.app?.executionPhase === "scrub_resim",
    context: active.context,
    world,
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
  if (reason === "leave" && active.definition?.onLeave) {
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

function syncActiveOnRestore(library: SceneLibrary, world: World): void {
  const state = world.resource(SceneState);
  const restoredParamBytes =
    state.current === 0
      ? EMPTY_PARAM_BYTES
      : readRawParamSlice(world.readRawResource(SceneParams), 0);
  // Visit numbers are local to one run. A different App can allocate different IDs for the same parts.
  const active = library.active;
  if (
    active?.hash === state.current &&
    active.switches === state.switches &&
    bytesEqual(active.paramsBytes, restoredParamBytes) &&
    (!active.context.instance ||
      sameLiveParts(world, library, active.context.instance, state.current, state.switches))
  )
    return;
  closeActiveScene(library, world, "restore");
  if (state.current === 0) return;
  const definition = library.definitions.get(state.current);
  const data = findSceneData(library, state.current);
  const compiled = findCompiledLayout(library, state.current);
  if (!definition && !data) return;
  const file = definition?.id ?? data!.file;
  const params = decodeSceneParams(file, restoredParamBytes);
  const instance = reconstructInstance(library, world, state.current, state.switches);
  activateScene(
    library,
    world,
    state.current,
    file,
    data,
    compiled,
    definition,
    state.switches,
    instance,
    params,
    restoredParamBytes,
    "restore",
  );
}

function notifyTransition(
  library: SceneLibrary,
  handle: SceneTransitionHandleImpl,
  outcome: SceneTransitionOutcome,
): void {
  handle.settle(outcome);
  for (const listener of library.transitionListeners.slice()) {
    listener(outcome, handle);
  }
}

function ensureLibraryHandlers(library: SceneLibrary, app?: App): void {
  if (app) {
    if (library.app === undefined) library.app = app;
    if (library.options.components.size === 0 && app.components.size > 0) {
      library.options = {
        ...library.options,
        components: app.components,
        relations: app.relations,
      };
    }
  }
  library.onRestoreHandler ??= (world) => syncActiveOnRestore(library, world);
}

/**
 * Makes `requestScene` and `requestSceneChange` work. Add it before plugins whose systems in the
 * `first` phase read entities of the scene: that phase starts with the switch.
 */
export const scenesPlugin: Plugin = {
  name: "scenes",
  build(b) {
    b.component(SceneScoped, KeepOnSceneSwitch, SceneOrigin)
      .relation(ChildOf)
      .resource(SceneState, Library, SceneInput, SceneParams, NextSceneParams);
    b.beforeStep("scenes.sample", (app) => {
      initializePrefabSources(app);
      const library = app.world.getResource(Library);
      ensureLibraryHandlers(library, app);
      return () => {
        if (app.executionPhase === "scrub_resim") return;
        const pending = library.pendingTransition;
        if (!pending) return;
        library.pendingTransition = null;
        library.inFlightTransition = pending;
        writeSceneInput(app.world.rawResource(SceneInput), pending.hash, pending.paramsBytes);
      };
    });
    b.system("first", "scenes.switch", (app) => {
      const library = app.world.getResource(Library);
      ensureLibraryHandlers(library, app);
      const state = app.world.resource(SceneState);
      return () => {
        const { hash: inputHash, paramsBytes: inputParams } = readSceneInput(app.world);
        const target = inputHash !== 0 ? inputHash : state.next;
        if (target === 0) return;
        const paramsBytes =
          inputHash !== 0
            ? inputParams
            : readRawParamSlice(app.world.readRawResource(NextSceneParams), 0);
        const inFlight = library.inFlightTransition;
        library.inFlightTransition = null;
        if (inFlight && inFlight.hash !== target) {
          notifyTransition(library, inFlight.handle, {
            status: "superseded",
            file: inFlight.file,
          });
        }
        const activeHandle = inFlight && inFlight.hash === target ? inFlight.handle : undefined;
        try {
          assertLoaded(app, target);
          enter(app.world, target, undefined, paramsBytes);
        } catch (error) {
          if (activeHandle) {
            notifyTransition(library, activeHandle, {
              status: "failed",
              file: activeHandle.file,
              error,
            });
          }
          throw error;
        }
        if (activeHandle) {
          notifyTransition(library, activeHandle, {
            status: "completed",
            file: activeHandle.file,
            switches: state.switches,
          });
        }
      };
    });
    b.system("last", "scenes.consumeInput", () => clearSceneInput);
    b.startup((app) => {
      const library = app.world.getResource(Library);
      ensureLibraryHandlers(library, app);
      library.forkReady = true;
      app.onDispose(() => disposeLibraryEffect(library));
      const serviceHost = app.tryGet(SceneUiOverlayHost);
      if (serviceHost) {
        const entry: RegisteredUiHost = { host: serviceHost, unmountActive: () => {} };
        library.serviceUiHost = entry;
      }
      const serviceScreenHost = app.tryGet(SceneScreenHost);
      if (serviceScreenHost) {
        const entry: RegisteredScreenHost = { host: serviceScreenHost, unmountActive: () => {} };
        library.serviceScreenHost = entry;
      }
      if (library.active) {
        const active = library.active;
        if (library.serviceUiHost) {
          mountHostOnScene(
            library.serviceUiHost,
            active.data ?? active.compiled,
            active.switches,
            active.context,
            app.world,
          );
        }
        const hasStartupScreenHost =
          library.serviceScreenHost !== undefined ||
          library.serviceUiHost?.host.mountScreen !== undefined;
        if (active.definition?.screen && hasStartupScreenHost) {
          const props = active.definition.screenProps
            ? active.definition.screenProps(active.context)
            : {};
          if (library.serviceScreenHost) {
            mountScreenOnTarget(
              library.serviceScreenHost,
              (req) => library.serviceScreenHost!.host.mount(req),
              active.definition,
              active.switches,
              active.context,
              app.world,
              props,
            );
          }
          if (library.serviceUiHost) {
            mountUiEntryScreen(
              library.serviceUiHost,
              active.definition,
              active.switches,
              active.context,
              app.world,
              props,
            );
          }
        }
      }
      app.onStepEnd(() => {
        try {
          clearSceneInput(app.world);
          const inFlight = library.inFlightTransition;
          if (inFlight) {
            library.inFlightTransition = null;
            notifyTransition(library, inFlight.handle, {
              status: "failed",
              file: inFlight.file,
              error: new Error(
                `[scene] transition to "${inFlight.file}" did not execute before step end`,
              ),
            });
          }
        } finally {
          library.drainScopeCloses();
        }
      });
      library.drainScopeCloses();
    });
    if (typeof ENGINE_SPATIAL_SCENE === "undefined" || ENGINE_SPATIAL_SCENE)
      b.presentationFrame("scenes.bindings", createBindings, FRAME_ORDER.bindings);
    b.presentationFrame("scenes.assets", (app) => {
      const load = createSceneLoading(app);
      const library = app.world.getResource(Library);
      return () => {
        library.drainScopeCloses();
        load();
      };
    });
  },
};

/** Registers a `SceneDefinition` with the App/World's `SceneLibrary`. */
export function registerScene(target: World | Pick<App, "world">, scene: AnySceneDefinition): void {
  const world = resolveWorld(target);
  const library = world.getResource(Library);
  ensureLibraryHandlers(library);
  library.register(scene);
}

/** Registers multiple `SceneDefinition`s with the App/World's `SceneLibrary`. */
export function registerScenes(
  target: World | Pick<App, "world">,
  scenes: Iterable<AnySceneDefinition>,
): void {
  const world = resolveWorld(target);
  const library = world.getResource(Library);
  ensureLibraryHandlers(library);
  for (const scene of scenes) library.register(scene);
}

/** Plugin that registers typed `SceneDefinition` modules onto `SceneLibrary` at startup. */
export function sceneRegistryPlugin(scenes: Iterable<AnySceneDefinition>): Plugin {
  const list = [...scenes];
  return {
    name: "scenes.registry",
    requires: ["scenes"],
    build(b) {
      b.startup((app) => {
        registerScenes(app, list);
      });
    },
  };
}

/** Which scenes there are, and how they are loaded. Returns a function that adds more, e.g. from a subpackage. */
export function provideScenes(
  app: App,
  scenes: Iterable<SceneData | AnySceneDefinition>,
  options: ProvideOptions = { resolveAsset: () => 0 },
): (scene: SceneData | AnySceneDefinition) => void {
  const { notLoaded = new Map(), ...loadOptions } = options;
  const library = app.world.getResource(Library);
  ensureLibraryHandlers(library, app);
  const entries = [...scenes];
  const definitions = indexSceneDefinitions(
    [...library.definitions.values(), ...entries.filter(isSceneDefinition)],
    [...notLoaded.keys(), ...entries.flatMap((s) => (isSceneDefinition(s) ? [] : [s.file]))],
  );
  const layouts = new Map<number, SceneData>();
  for (const entry of entries) {
    if (!isSceneDefinition(entry)) layouts.set(hashOf(entry.file), entry);
  }
  for (const { layout } of definitions.values()) {
    if (layout !== undefined && isSceneDataLayout(layout) && !layouts.has(hashOf(layout.file))) {
      layouts.set(hashOf(layout.file), layout);
    }
  }
  // Stage the complete catalog before replacing any layout, resolver or prepared assets.
  const checkReplacement = (scenes: Map<number, SceneData>) => {
    const mismatch = checkTargets({ ...library, scenes }, sceneIdentities(app.world)!);
    if (mismatch) throw new Error("[scene] " + mismatch);
  };
  if (library.scenes.size) checkReplacement(layouts);
  library.scenes.clear();
  for (const [key, layout] of layouts) library.scenes.set(key, layout);
  for (const def of definitions.values()) library.definitions.set(def.hash, def);
  library.spawned.clear();
  library.prepared.clear();
  library.options = {
    presentationComponents: app.hasPresentation ? app.presentationComponents : null,
    ...loadOptions,
    components: app.components,
    relations: app.relations,
  };
  library.notLoaded = new Map(
    [...notLoaded].map(([file, why]) => [hashOf(file), `${file}: ${why}`]),
  );
  return (scene) => {
    if (isSceneDefinition(scene)) {
      library.register(scene);
      return;
    }
    const hash = hashOf(scene.file);
    indexSceneDefinitions([...library.definitions.values()], [scene.file]);
    const other = library.scenes.get(hash);
    if (other && other.file !== scene.file) {
      throw new Error(`[scene] ${scene.file} and ${other.file} have the same hash; rename one`);
    }
    if (other && other !== scene) checkReplacement(new Map(library.scenes).set(hash, scene));
    library.scenes.set(hash, scene);
  };
}

/** Destroys only entities explicitly owned by the leaving scene (`SceneScoped`), preserving caller-owned and `Persistent` entities. */
function leave(world: World): void {
  const library = world.getResource(Library);
  const stays = (entity: EntityId): boolean => {
    for (let at = entity; !isNullEntity(at); at = world.getTarget(at, ChildOf)) {
      if (world.has(at, Persistent)) return true;
    }
    return false;
  };
  // By slot: the order they go in decides which slots the next scene gets.
  const going = new Set<EntityId>();

  for (let slot = 1; slot <= world.maxEntities; slot++) {
    const entity = world.entityAtSlot(slot as SlotIndex);
    if (isNullEntity(entity)) continue;
    if (world.has(entity, SceneScoped) && !stays(entity)) {
      going.add(entity);
    }
  }
  closeActiveScene(library, world, "leave");
  for (const parent of going) {
    const survivors: EntityId[] = [];
    world.eachSource(parent, ChildOf, (child) => {
      if (!going.has(child)) survivors.push(child);
    });
    for (const child of survivors) world.unrelate(child, ChildOf);
  }
  for (const entity of going) {
    if (world.isAlive(entity)) world.destroyImmediate(entity);
  }
}

function enter(
  world: World,
  hash: number,
  file?: string,
  paramsBytes: Uint8Array = EMPTY_PARAM_BYTES,
): SceneInstance {
  const library = world.getResource(Library);
  ensureLibraryHandlers(library);
  const definition = library.definitions.get(hash);
  let data = findSceneData(library, hash);
  const compiled = findCompiledLayout(library, hash);
  if (!definition && !data) {
    data = sceneData(library, hash, file);
  } else if (definition && typeof definition.layout === "string" && !data) {
    data = sceneData(library, hash, definition.layout);
  }
  const resolvedFile = definition?.id ?? data!.file;
  const state = world.resource(SceneState);
  // Every time, not once ahead: `resolveAsset` may write to the World (texts are part of the state), and a
  // restored World has not seen what was written after the snapshot.
  const layoutToSpawn = data ? loadScene(data, library.options) : compiled;
  // Resolve the layout and params before disposing the previous scope.
  const params = decodeSceneParams(resolvedFile, paramsBytes);
  if (layoutToSpawn) validateSceneSpawn(world, layoutToSpawn);
  if (state.current !== 0 || library.active !== null) leave(world);
  const instance = layoutToSpawn
    ? spawnValidatedScene(world, layoutToSpawn, { ownership: "scene" })
    : undefined;
  if (library.app && (typeof ENGINE_SPATIAL_SCENE === "undefined" || ENGINE_SPATIAL_SCENE))
    registerPresentation(library.app, hash, layoutToSpawn?.presentation);
  state.current = hash;
  state.next = 0;
  state.switches++;
  writeSceneParamsBuffer(world.rawResource(SceneParams), 0, paramsBytes);
  writeSceneParamsBuffer(world.rawResource(NextSceneParams), 0, EMPTY_PARAM_BYTES);
  if (instance && layoutToSpawn) {
    layoutToSpawn.entities.forEach(({ id }, index) => {
      const entity = instance.entities.get(id) as EntityId;
      world.add(entity, SceneOrigin, { scene: hash, index, visit: state.switches });
    });
  }
  activateScene(
    library,
    world,
    hash,
    resolvedFile,
    data,
    compiled,
    definition,
    state.switches,
    instance,
    params,
    paramsBytes,
    "enter",
  );
  return instance ?? sceneInstance(world, resolvedFile, [], []);
}

function assertRegisteredTarget(
  world: World,
  target: string | AnySceneDefinition,
  params: unknown,
): { readonly hash: number; readonly file: string; readonly paramsBytes: Uint8Array } {
  if (!isSceneDefinition(target)) {
    const provided = providedScene(world, target);
    if (provided.file !== target) throw new Error(`[scene] layout "${target}" was not provided`);
    return { hash: hashOf(target), file: target, paramsBytes: EMPTY_PARAM_BYTES };
  }
  const library = world.getResource(Library);
  const registered = library.definitions.get(target.hash);
  if (registered !== target) {
    throw new Error(
      `[scene] scene "${target.id}" was not registered; call registerScene(app, scene) first`,
    );
  }
  if (typeof target.layout === "string") {
    providedScene(world, target.layout);
  }
  return {
    hash: target.hash,
    file: target.id,
    paramsBytes: encodeSceneParams(target.id, params),
  };
}

/** Leaves the scene and enters another at once. For setup code; systems use `requestScene` and presentation uses `requestSceneChange`. */
export function enterScene(target: World | Pick<App, "world">, file: string): SceneInstance;
export function enterScene<TParams, TScreenProps, TNode>(
  target: World | Pick<App, "world">,
  scene: SceneDefinition<TParams, TScreenProps, TNode>,
  ...params: SceneParamsArgs<TParams>
): SceneInstance;
export function enterScene(
  target: World | Pick<App, "world">,
  scene: string | AnySceneDefinition,
  params?: unknown,
): SceneInstance {
  const world = resolveWorld(target);
  const library = world.getResource(Library);
  const resolved = assertRegisteredTarget(world, scene, params);
  if (library.pendingTransition) {
    const pending = library.pendingTransition;
    library.pendingTransition = null;
    notifyTransition(library, pending.handle, { status: "superseded", file: pending.file });
  }
  return enter(world, resolved.hash, resolved.file, resolved.paramsBytes);
}

/**
 * Switches to a scene at the start of the next step; the one that runs now starts over. The last request wins.
 * Simulation state: call it from systems; presentation/UI should call `requestSceneChange` so the request is
 * pause/step-safe and captured by deterministic replay. Throws if the scene was not registered/provided.
 */
export function requestScene(world: World, file: string): void;
export function requestScene<TParams, TScreenProps, TNode>(
  world: World,
  scene: SceneDefinition<TParams, TScreenProps, TNode>,
  ...params: SceneParamsArgs<TParams>
): void;
export function requestScene(
  world: World,
  scene: string | AnySceneDefinition,
  params?: unknown,
): void {
  const { hash, paramsBytes } = assertRegisteredTarget(world, scene, params);
  world.resource(SceneState).next = hash;
  writeSceneParamsBuffer(world.rawResource(NextSceneParams), 0, paramsBytes);
}

/**
 * Queues a recordable, pause/single-step-safe scene transition from presentation, UI, or setup code.
 * Does not mutate the World while paused or mid-frame; captured into `SceneInput` on the next step so
 * `ReplayRecorder` / `ReplayPlayer` reproduce the transition on the exact same step.
 */
export function requestSceneChange(
  target: World | Pick<App, "world">,
  file: string,
): SceneTransitionHandle;
export function requestSceneChange<TParams, TScreenProps, TNode>(
  target: World | Pick<App, "world">,
  scene: SceneDefinition<TParams, TScreenProps, TNode>,
  ...params: SceneParamsArgs<TParams>
): SceneTransitionHandle;
export function requestSceneChange(
  target: World | Pick<App, "world">,
  scene: string | AnySceneDefinition,
  params?: unknown,
): SceneTransitionHandle {
  const world = resolveWorld(target);
  const { hash, file, paramsBytes } = assertRegisteredTarget(world, scene, params);
  const library = world.getResource(Library);
  ensureLibraryHandlers(library);
  const prev = library.pendingTransition;
  const handle = new SceneTransitionHandleImpl(library.nextTransitionId++, file, (self) => {
    if (library.pendingTransition?.handle !== self) return false;
    library.pendingTransition = null;
    notifyTransition(library, self, { status: "cancelled", file: self.file });
    return true;
  });
  library.pendingTransition = { hash, file, paramsBytes, handle };
  if (prev) {
    notifyTransition(library, prev.handle, { status: "superseded", file: prev.file });
  }
  return handle;
}

/** Active scene lifecycle `SceneContext` (scope, scene-scoped resources, cleanups), or undefined before any scene enters. */
export function currentSceneContext(target: World | Pick<App, "world">): SceneContext | undefined {
  const world = resolveWorld(target);
  if (!world.hasResource(Library)) return undefined;
  return world.getResource(Library).active?.context;
}

/** Subscribes to scene enter events (including restore across scene boundaries). */
export function onSceneEnter(
  target: World | Pick<App, "world">,
  listener: SceneEnterListener,
  options?: { readonly immediate?: boolean },
): Unsubscribe {
  const world = resolveWorld(target);
  const library = world.getResource(Library);
  ensureLibraryHandlers(library);
  library.enterListeners.push(listener);
  if (options?.immediate && library.active) {
    const active = library.active;
    listener({
      file: active.context.file,
      switches: active.switches,
      reason: "enter",
      isScrubbing: library.app?.executionPhase === "scrub_resim",
      context: active.context,
      instance: active.context.instance,
      world,
    });
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const idx = library.enterListeners.indexOf(listener);
    if (idx !== -1) library.enterListeners.splice(idx, 1);
  };
}

/** Subscribes to scene leave events (runs before the leaving scene's scope and entities are torn down). */
export function onSceneLeave(
  target: World | Pick<App, "world">,
  listener: SceneLeaveListener,
): Unsubscribe {
  const world = resolveWorld(target);
  const library = world.getResource(Library);
  ensureLibraryHandlers(library);
  library.leaveListeners.push(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const idx = library.leaveListeners.indexOf(listener);
    if (idx !== -1) library.leaveListeners.splice(idx, 1);
  };
}

/** Subscribes to completion/failure/cancellation outcomes of `requestSceneChange` transitions. */
export function onSceneTransition(
  target: World | Pick<App, "world">,
  listener: SceneTransitionListener,
): Unsubscribe {
  const world = resolveWorld(target);
  const library = world.getResource(Library);
  ensureLibraryHandlers(library);
  library.transitionListeners.push(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const idx = library.transitionListeners.indexOf(listener);
    if (idx !== -1) library.transitionListeners.splice(idx, 1);
  };
}

/**
 * Registers an imperative UI overlay host adapter with the scene lifecycle.
 * If a scene is already active, its declared overlays (and screen if `host.mountScreen` is provided) are mounted immediately.
 */
export function registerSceneUiHost(
  target: World | Pick<App, "world">,
  host: SceneUiHost,
): Unsubscribe {
  const world = resolveWorld(target);
  const library = world.getResource(Library);
  ensureLibraryHandlers(library);
  const entry: RegisteredUiHost = { host, unmountActive: () => {} };
  library.uiHosts.push(entry);
  if (library.active) {
    const active = library.active;
    try {
      mountHostOnScene(
        entry,
        active.data ?? active.compiled,
        active.switches,
        active.context,
        world,
      );
      if (active.definition?.screen && host.mountScreen) {
        const props = active.definition.screenProps
          ? active.definition.screenProps(active.context)
          : {};
        mountUiEntryScreen(entry, active.definition, active.switches, active.context, world, props);
      }
    } catch (error) {
      const idx = library.uiHosts.indexOf(entry);
      if (idx !== -1) library.uiHosts.splice(idx, 1);
      entry.unmountActive();
      entry.unmountScreenActive?.();
      throw error;
    }
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const idx = library.uiHosts.indexOf(entry);
    if (idx !== -1) library.uiHosts.splice(idx, 1);
    entry.unmountActive();
    entry.unmountScreenActive?.();
  };
}

/**
 * Registers a typed `SceneScreenHostApi` adapter with the scene lifecycle.
 * If a scene with a typed `screen` is already active, it is mounted immediately inside `SceneContext.scope`.
 */
export function registerSceneScreenHost(
  target: World | Pick<App, "world">,
  host: SceneScreenHostApi,
): Unsubscribe {
  const world = resolveWorld(target);
  const library = world.getResource(Library);
  ensureLibraryHandlers(library);
  const entry: RegisteredScreenHost = { host, unmountActive: () => {} };
  library.screenHosts.push(entry);
  if (library.active?.definition?.screen) {
    const active = library.active;
    try {
      const props = active.definition!.screenProps
        ? active.definition!.screenProps(active.context)
        : {};
      mountScreenOnTarget(
        entry,
        (req) => host.mount(req),
        active.definition,
        active.switches,
        active.context,
        world,
        props,
      );
    } catch (error) {
      const idx = library.screenHosts.indexOf(entry);
      if (idx !== -1) library.screenHosts.splice(idx, 1);
      entry.unmountActive();
      throw error;
    }
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const idx = library.screenHosts.indexOf(entry);
    if (idx !== -1) library.screenHosts.splice(idx, 1);
    entry.unmountActive();
  };
}

/** The scene that was entered last, and how many there were so far, which also changes when one starts over. */
export function currentScene(world: World): {
  readonly file: string | null;
  readonly switches: number;
} {
  const { current, switches } = world.resource(SceneState);
  return { file: sceneLabel(world.getResource(Library), current) ?? null, switches };
}

/** Parameters of the currently active scene (restored automatically across snapshots/scrub). */
export function currentSceneParams<TParams = unknown>(target: World | Pick<App, "world">): TParams {
  const world = resolveWorld(target);
  const library = world.getResource(Library);
  if (library.active) return library.active.context.params as TParams;
  const label = sceneLabel(library, world.resource(SceneState).current) ?? "active";
  return readSceneParamsBuffer(label, world.readRawResource(SceneParams), 0) as TParams;
}

/**
 * The id in its scene of an entity that a switch or `enterScene` spawned, e.g. `slime-a/eye`. Undefined for all others,
 * also those of `spawnPrefab`.
 */
export function sceneIdOf(world: World, entity: EntityId): string | undefined {
  if (!world.has(entity, SceneOrigin)) return undefined;
  const scene = world.getField(entity, SceneOrigin, "scene");
  const index = world.getField(entity, SceneOrigin, "index");
  return sceneEntityIdAt(world.getResource(Library), scene, index);
}

/** The layout and instance-qualified id that spawned this lifetime, even after a scene switch. */
export function sceneSourceOf(world: World, entity: EntityId) {
  const id = sceneIdOf(world, entity);
  if (id === undefined) return;
  const scene = world.getField(entity, SceneOrigin, "scene");
  const library = world.getResource(Library);
  const layout = findSceneData(library, scene) ?? findCompiledLayout(library, scene);
  return layout && { file: layout.file, entity: id };
}

/**
 * The entity with this id in its scene, or undefined if it is gone. If several are alive, because one was kept, it is
 * the one that was spawned last; once that is gone, the kept one. Looks through the entities of the scene: for tests, tools and setup, not every step.
 */
export function sceneEntity(world: World, id: string): EntityId | undefined {
  let found: EntityId | undefined;
  let latest = 0;
  world.query(With(SceneOrigin)).each((entity) => {
    const visit = world.getField(entity, SceneOrigin, "visit");
    if (visit <= latest || sceneIdOf(world, entity) !== id) return;
    found = entity;
    latest = visit;
  });
  return found;
}
