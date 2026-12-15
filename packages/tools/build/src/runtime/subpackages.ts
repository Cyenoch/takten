interface SubpackageRegistryState {
  readonly known: Set<string>;
  readonly loaded: Set<string>;
  readonly modules: Map<string, unknown>;
}

const REGISTRY_KEY = "__taktenSubpackages";

function registry(): SubpackageRegistryState {
  const host = globalThis as Record<string, unknown>;
  let current = host[REGISTRY_KEY] as SubpackageRegistryState | undefined;
  if (!current) {
    current = {
      known: new Set<string>(),
      loaded: new Set<string>(),
      modules: new Map<string, unknown>(),
    };
    host[REGISTRY_KEY] = current;
  }
  return current;
}

/**
 * Declares code subpackage names for a newly initialized platform instance,
 * resetting their loaded flags so unloaded access always fails explicitly.
 * Bundled into games: no Bun APIs here.
 */
export function configureCodeSubpackages(names: readonly string[]): void {
  const state = registry();
  for (const name of names) {
    state.known.add(name);
    state.loaded.delete(name);
    state.modules.delete(name);
  }
}

/**
 * Registers the evaluated exports of a code subpackage entry script (`subpackages/<name>/game.js` or dynamic chunk).
 * Bundled into games: no Bun APIs here.
 */
export function registerSubpackageModule(name: string, moduleExports: unknown): void {
  const state = registry();
  state.known.add(name);
  state.modules.set(name, moduleExports);
}

/**
 * Marks a code subpackage as ready after `platform.loadSubpackage(name)` finishes,
 * failing explicitly if the subpackage entry module never registered itself.
 * Bundled into games: no Bun APIs here.
 */
export function activateSubpackageModule(name: string): void {
  const state = registry();
  if (!state.modules.has(name)) {
    throw new Error(
      `[subpackages] subpackage "${name}" finished loading but did not register its entry module`,
    );
  }
  state.loaded.add(name);
}

/**
 * Synchronously returns the exports of a loaded code subpackage, or throws an explicit error if called before
 * `platform.loadSubpackage(name)` has completed.
 * Bundled into games: no Bun APIs here.
 */
export function getSubpackage<T = Record<string, unknown>>(name: string): T {
  const state = registry();
  if (!state.known.has(name) && !state.modules.has(name)) {
    throw new Error(`[subpackages] unknown code subpackage "${name}"`);
  }
  if (!state.loaded.has(name) || !state.modules.has(name)) {
    throw new Error(
      `[subpackages] subpackage "${name}" is not loaded; await platform.loadSubpackage("${name}") first`,
    );
  }
  return state.modules.get(name) as T;
}

/**
 * Creates a typed lazy namespace proxy for `@project/subpackages` whose every access checks `getSubpackage(name)`.
 * Bundled into games: no Bun APIs here.
 */
export function createSubpackageProxy<T extends object>(name: string): T {
  const proxyTarget = {} as T;
  const proxy: T = new Proxy(proxyTarget, {
    get(_target, prop, receiver) {
      const mod = getSubpackage<T>(name);
      return Reflect.get(mod, prop, receiver === proxy ? mod : receiver);
    },
    has(_target, prop) {
      return prop in getSubpackage<T>(name);
    },
    ownKeys(target) {
      const modKeys = Reflect.ownKeys(getSubpackage<T>(name));
      const targetKeys = Reflect.ownKeys(target);
      if (targetKeys.length === 0) return modKeys;
      return [...new Set<string | symbol>([...modKeys, ...targetKeys])];
    },
    getOwnPropertyDescriptor(target, prop) {
      const targetDesc = Reflect.getOwnPropertyDescriptor(target, prop);
      if (targetDesc && !targetDesc.configurable) return targetDesc;
      const desc = Reflect.getOwnPropertyDescriptor(getSubpackage<T>(name), prop);
      if (!desc) return targetDesc;
      return desc.configurable ? desc : { ...desc, configurable: true };
    },
  });
  return proxy;
}
