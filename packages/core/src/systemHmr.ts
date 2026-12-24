import type {
  AnyComponentDef,
  AnyEventDef,
  AnyRelationDef,
  AnyResourceDef,
  ComponentSchema,
  SystemFn,
} from "@takten/ecs";
import type { Context } from "effect";

import type { AnyAppBuilder, AnyPlugin, App, AppOptions, SystemFactory, SystemInfo } from "./app";
import type { Capabilities } from "./contract";

interface ServiceSelection {
  readonly backend: string;
  readonly capabilities: Capabilities;
}

/** @internal Build-derived source location of a system factory for dev HMR. */
export interface SystemSourceMeta {
  readonly modulePath: string;
  readonly exportName: string;
}

export interface HotSwapSystemEntry {
  readonly phase: string;
  readonly name: string;
  readonly factory: SystemFactory;
}

export interface HotSwapSystemsOptions {
  readonly expectedLayoutHash?: string;
  readonly components?: readonly AnyComponentDef[];
  readonly relations?: readonly AnyRelationDef[];
  readonly resources?: readonly AnyResourceDef[];
}

export type HotSwapFailureReason =
  | "production-disabled"
  | "step-active"
  | "layout-changed"
  | "schedule-changed"
  | "missing-system"
  | "factory-failed"
  | "restore-failed";

export type HotSwapSystemsResult =
  | {
      readonly swapped: true;
      readonly swappedSystems: readonly { readonly phase: string; readonly name: string }[];
      readonly layoutHash: string;
    }
  | {
      readonly swapped: false;
      readonly reason: HotSwapFailureReason;
      readonly layoutHash: string;
      readonly expectedLayoutHash?: string;
      readonly missingSystems?: readonly { readonly phase: string; readonly name: string }[];
      readonly error?: unknown;
    };

export type HotSwapPluginResult =
  | {
      readonly swapped: true;
      readonly plugin: string;
      readonly swappedSystems: readonly { readonly phase: string; readonly name: string }[];
      readonly layoutHash: string;
    }
  | {
      readonly swapped: false;
      readonly plugin: string;
      readonly reason: HotSwapFailureReason | "unknown-plugin" | "non-system-change";
      readonly layoutHash: string;
      readonly expectedLayoutHash?: string;
      readonly missingSystems?: readonly { readonly phase: string; readonly name: string }[];
      readonly error?: unknown;
    };

export interface PluginBuildBaseline {
  includes?: readonly AnyPlugin[];
  readonly components: string[];
  readonly presentationComponents: string[];
  readonly relations: string[];
  readonly resources: string[];
  readonly events: Set<string>;
  readonly phases: string[];
  readonly systems: string[];
  readonly frames: Set<string>;
  readonly stepHooks: Set<string>;
  readonly provides: Set<string>;
  readonly priorComponents: Set<string>;
  readonly priorRelations: Set<string>;
  readonly priorServices: Map<string, ServiceSelection>;
  observerCount: number;
  startupCount: number;
}

export interface RegisteredSystemSlot {
  readonly phase: string;
  readonly name: string;
  readonly info: SystemInfo;
  readonly meta?: SystemSourceMeta | undefined;
  fn: SystemFn;
}

export function createEmptyPluginBaseline(): PluginBuildBaseline {
  return {
    components: [],
    presentationComponents: [],
    relations: [],
    resources: [],
    events: new Set(),
    phases: [],
    systems: [],
    frames: new Set(),
    stepHooks: new Set(),
    provides: new Set(),
    priorComponents: new Set(),
    priorRelations: new Set(),
    priorServices: new Map(),
    observerCount: 0,
    startupCount: 0,
  };
}

function fieldSignature(field: ComponentSchema[string]): string {
  if ("isFixedArray" in field && field.isFixedArray) {
    return `${fieldSignature(field.element)}[${field.length}]`;
  }
  const scalar = field as {
    readonly kind: string;
    readonly stringBytes?: number;
    readonly symbols?: readonly string[];
  };
  if (scalar.symbols !== undefined) {
    return `sym(${scalar.kind},${scalar.symbols.map((s) => JSON.stringify(s)).join(",")})`;
  }
  if (scalar.stringBytes !== undefined) {
    return `str(${scalar.stringBytes})`;
  }
  return scalar.kind;
}

function schemasMatch(a: ComponentSchema, b: ComponentSchema): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (key !== keysB[i]) return false;
    if (fieldSignature(a[key]!) !== fieldSignature(b[key]!)) return false;
  }
  return true;
}

function componentDefsMatch(a: AnyComponentDef, b: AnyComponentDef): boolean {
  if (a === b) return true;
  if (a.name !== b.name || a.storage !== b.storage) return false;
  if (a.storage === "tag" || b.storage === "tag") return a.storage === b.storage;
  if (
    a.storage === "sparse" &&
    b.storage === "sparse" &&
    (a.capacity !== b.capacity ||
      a.slotOrder !== b.slotOrder ||
      a.compatibility !== b.compatibility)
  )
    return false;
  return schemasMatch(a.schema, b.schema);
}

function relationDefsMatch(a: AnyRelationDef, b: AnyRelationDef): boolean {
  if (a === b) return true;
  if (a.name !== b.name || a.exclusive !== b.exclusive) return false;
  if (!a.exclusive && !b.exclusive && a.capacity !== b.capacity) return false;
  return true;
}

function resourceDefsMatch(a: AnyResourceDef, b: AnyResourceDef): boolean {
  if (a === b) return true;
  if (a.name !== b.name || a.kind !== b.kind) return false;
  if (a.kind === "binary" && b.kind === "binary") return schemasMatch(a.schema, b.schema);
  if (a.kind === "raw" && b.kind === "raw") {
    return a.byteLength === b.byteLength && a.align === b.align;
  }
  if (a.kind === "resizableRaw" && b.kind === "resizableRaw") {
    return a.maxByteLength === b.maxByteLength;
  }
  return true;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function arraysEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function phaseNamesOf(entries: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const entry of entries) {
    const sep = entry.indexOf("\0");
    names.add(sep < 0 ? entry : entry.slice(0, sep));
  }
  return names;
}

function pushUniqueName(list: string[], name: string): void {
  if (!list.includes(name)) list.push(name);
}

function verifySchemaCompatibility(app: App, options: HotSwapSystemsOptions): boolean {
  if (options.components) {
    for (const def of options.components) {
      const live = app.components.get(def.name);
      if (!live || !componentDefsMatch(def, live)) return false;
    }
  }
  if (options.relations) {
    for (const def of options.relations) {
      const live = app.relations.get(def.name);
      if (!live || !relationDefsMatch(def, live)) return false;
    }
  }
  if (options.resources) {
    for (const def of options.resources) {
      const live = app.resources.get(def.name);
      if (!live || !resourceDefsMatch(def, live)) return false;
    }
  }
  return true;
}

/** @internal Attaches dev-only system snapshot HMR methods onto an `App` instance. */
export function attachAppSystemHmr(
  app: App,
  systemSlots: Map<string, RegisteredSystemSlot>,
  pluginBaselines: ReadonlyMap<string, PluginBuildBaseline> | undefined,
  options: AppOptions,
): void {
  const hotSwapSystems = (
    updatedSystems: readonly HotSwapSystemEntry[],
    swapOptions: HotSwapSystemsOptions = {},
  ): HotSwapSystemsResult => {
    const actualLayoutHash = app.layoutHash;
    if (app.isStepping) {
      return { swapped: false, reason: "step-active", layoutHash: actualLayoutHash };
    }
    if (
      swapOptions.expectedLayoutHash !== undefined &&
      swapOptions.expectedLayoutHash !== actualLayoutHash
    ) {
      return {
        swapped: false,
        reason: "layout-changed",
        layoutHash: actualLayoutHash,
        expectedLayoutHash: swapOptions.expectedLayoutHash,
      };
    }
    if (!verifySchemaCompatibility(app, swapOptions)) {
      return {
        swapped: false,
        reason: "layout-changed",
        layoutHash: actualLayoutHash,
      };
    }

    if (updatedSystems.length === 0) {
      return {
        swapped: false,
        reason: "missing-system",
        layoutHash: actualLayoutHash,
        missingSystems: [],
      };
    }

    const matched: { readonly slot: RegisteredSystemSlot; readonly entry: HotSwapSystemEntry }[] =
      [];
    const missingSystems: { readonly phase: string; readonly name: string }[] = [];
    const seenKeys = new Set<string>();
    for (const entry of updatedSystems) {
      const key = `${entry.phase}\0${entry.name}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const slot = systemSlots.get(key);
      if (!slot) {
        missingSystems.push({ phase: entry.phase, name: entry.name });
      } else {
        matched.push({ slot, entry });
      }
    }
    if (missingSystems.length > 0) {
      return {
        swapped: false,
        reason: "missing-system",
        layoutHash: actualLayoutHash,
        missingSystems,
      };
    }

    let snapshot: Uint8Array;
    try {
      snapshot = app.world.snapshot();
    } catch (error) {
      return {
        swapped: false,
        reason: "restore-failed",
        layoutHash: actualLayoutHash,
        error,
      };
    }

    const nextFns: SystemFn[] = [];
    try {
      for (const { entry } of matched) {
        const fn = entry.factory(app);
        if (typeof fn !== "function") {
          throw new TypeError(
            `[app/hmr] system "${entry.name}" in phase "${entry.phase}" factory did not return a function`,
          );
        }
        nextFns.push(fn);
      }
    } catch (error) {
      return {
        swapped: false,
        reason: "factory-failed",
        layoutHash: actualLayoutHash,
        error,
      };
    }

    const prevFns = matched.map(({ slot }) => slot.fn);
    for (let i = 0; i < matched.length; i++) {
      matched[i]!.slot.fn = nextFns[i]!;
    }

    try {
      app.world.restore(snapshot);
    } catch (error) {
      for (let i = 0; i < matched.length; i++) {
        matched[i]!.slot.fn = prevFns[i]!;
      }
      return {
        swapped: false,
        reason: "restore-failed",
        layoutHash: actualLayoutHash,
        error,
      };
    }

    return {
      swapped: true,
      swappedSystems: matched.map(({ slot }) => ({ phase: slot.phase, name: slot.name })),
      layoutHash: actualLayoutHash,
    };
  };

  const hotSwapPlugin = (plugin: AnyPlugin): HotSwapPluginResult => {
    const actualLayoutHash = app.layoutHash;
    const baseline = pluginBaselines?.get(plugin.name);
    if (!baseline || !app.plugins.includes(plugin.name)) {
      return {
        swapped: false,
        plugin: plugin.name,
        reason: "unknown-plugin",
        layoutHash: actualLayoutHash,
      };
    }

    const collected = createEmptyPluginBaseline();
    const components: AnyComponentDef[] = [];
    const relations: AnyRelationDef[] = [];
    const resources: AnyResourceDef[] = [];
    const systems: HotSwapSystemEntry[] = [];
    const knownPhases = new Set(app.phases);
    let nonSystemChange = false;

    const knownComponents = new Set(baseline.priorComponents);
    const knownRelations = new Set(baseline.priorRelations);
    const knownServices = new Map(baseline.priorServices);

    type PublicAppBuilder = Omit<
      AnyAppBuilder,
      "checkCapabilities" | "instantiateShell" | "inspect"
    >;
    type BuilderCollector = {
      readonly [K in keyof PublicAppBuilder]: PublicAppBuilder[K] extends (
        ...args: infer A
      ) => infer R
        ? (...args: A) => R extends AnyAppBuilder ? BuilderCollector : R
        : PublicAppBuilder[K];
    };

    const collector: BuilderCollector = {
      options,
      use() {
        nonSystemChange = true;
        return collector;
      },
      has: (name: string) => app.plugins.includes(name),
      hasService: (service: Context.Key<any, any>) => knownServices.has(service.key),
      serviceBackend: (service: Context.Key<any, any>) => knownServices.get(service.key)?.backend,
      serviceCapabilities: (service: Context.Key<any, any>) =>
        knownServices.get(service.key)?.capabilities,
      override(service: Context.Key<any, any>, spec: ServiceSelection) {
        if (!knownServices.has(service.key)) {
          return collector.provide(service, spec as never);
        }
        knownServices.set(service.key, spec);
        collected.provides.add(`override:${service.key}:${spec.backend}`);
        return collector;
      },
      hasComponent: (name: string) => knownComponents.has(name),
      hasRelation: (name: string) => knownRelations.has(name),
      component(...defs: AnyComponentDef[]) {
        for (const def of defs) {
          knownComponents.add(def.name);
          pushUniqueName(collected.components, def.name);
          if (!components.includes(def)) components.push(def);
        }
        return collector;
      },
      presentationComponent(...defs: AnyComponentDef[]) {
        for (const def of defs) {
          knownComponents.add(def.name);
          pushUniqueName(collected.presentationComponents, def.name);
        }
        return collector;
      },
      includePresentationComponentsInPreview() {
        nonSystemChange = true;
        return collector;
      },
      relation(...defs: AnyRelationDef[]) {
        for (const def of defs) {
          knownRelations.add(def.name);
          pushUniqueName(collected.relations, def.name);
          if (!relations.includes(def)) relations.push(def);
        }
        return collector;
      },
      resource(...defs: AnyResourceDef[]) {
        for (const def of defs) {
          pushUniqueName(collected.resources, def.name);
          if (!resources.includes(def)) resources.push(def);
        }
        return collector;
      },
      event(...defs: AnyEventDef[]) {
        for (const def of defs) collected.events.add(def.name);
        return collector;
      },
      requireEvent(...defs: AnyEventDef[]) {
        for (const def of defs) collected.events.add(`required:${def.name}`);
        return collector;
      },
      phase(name: string, where: string | { readonly before: string }) {
        const pos = typeof where === "string" ? `after:${where}` : `before:${where.before}`;
        collected.phases.push(`${name}\0${pos}`);
        knownPhases.add(name);
        return collector;
      },
      system(phase: string, name: string, factory: SystemFactory) {
        if (!knownPhases.has(phase)) {
          throw new Error(`[app] system "${name}" (${plugin.name}): unknown phase "${phase}"`);
        }
        collected.systems.push(`${phase}\0${name}`);
        systems.push({ phase, name, factory });
        return collector;
      },
      frame(name: string) {
        collected.frames.add(name);
        return collector;
      },
      presentationFrame(name: string) {
        collected.frames.add(name);
        return collector;
      },
      beforeStep(name: string) {
        collected.stepHooks.add(name);
        return collector;
      },
      onAdd() {
        collected.observerCount++;
        return collector;
      },
      onRemove() {
        collected.observerCount++;
        return collector;
      },
      observe() {
        collected.observerCount++;
        return collector;
      },
      startup() {
        collected.startupCount++;
        return collector;
      },
      layer() {
        collected.provides.add(`layer:${collected.provides.size}`);
        return collector;
      },
      provide(service: Context.Key<any, unknown>, spec: ServiceSelection) {
        knownServices.set(service.key, spec);
        collected.provides.add(`service:${service.key}:${spec.backend}`);
        return collector;
      },
    };

    try {
      plugin.build(collector as unknown as AnyAppBuilder);
    } catch (error) {
      return {
        swapped: false,
        plugin: plugin.name,
        reason: "factory-failed",
        layoutHash: actualLayoutHash,
        error,
      };
    }

    if (
      !arraysEqual(collected.components, baseline.components) ||
      !arraysEqual(collected.presentationComponents, baseline.presentationComponents) ||
      !arraysEqual(collected.relations, baseline.relations) ||
      !arraysEqual(collected.resources, baseline.resources)
    ) {
      return {
        swapped: false,
        plugin: plugin.name,
        reason: "layout-changed",
        layoutHash: actualLayoutHash,
      };
    }
    if (
      nonSystemChange ||
      !arraysEqual(plugin.includes ?? [], baseline.includes ?? []) ||
      !setsEqual(collected.events, baseline.events) ||
      !setsEqual(phaseNamesOf(collected.phases), phaseNamesOf(baseline.phases)) ||
      !setsEqual(collected.frames, baseline.frames) ||
      !setsEqual(collected.stepHooks, baseline.stepHooks) ||
      !setsEqual(collected.provides, baseline.provides) ||
      collected.observerCount !== baseline.observerCount ||
      collected.startupCount !== baseline.startupCount
    ) {
      return {
        swapped: false,
        plugin: plugin.name,
        reason: "non-system-change",
        layoutHash: actualLayoutHash,
      };
    }
    if (!arraysEqual(collected.phases, baseline.phases)) {
      return {
        swapped: false,
        plugin: plugin.name,
        reason: "schedule-changed",
        layoutHash: actualLayoutHash,
      };
    }
    if (!setsEqual(new Set(collected.systems), new Set(baseline.systems))) {
      return {
        swapped: false,
        plugin: plugin.name,
        reason: "missing-system",
        layoutHash: actualLayoutHash,
      };
    }
    if (!arraysEqual(collected.systems, baseline.systems)) {
      return {
        swapped: false,
        plugin: plugin.name,
        reason: "schedule-changed",
        layoutHash: actualLayoutHash,
      };
    }

    const swapped = hotSwapSystems(systems, {
      expectedLayoutHash: actualLayoutHash,
      components,
      relations,
      resources,
    });
    return swapped.swapped
      ? {
          swapped: true,
          plugin: plugin.name,
          swappedSystems: swapped.swappedSystems,
          layoutHash: swapped.layoutHash,
        }
      : {
          ...swapped,
          plugin: plugin.name,
        };
  };

  const hotSwapSystemModule = (
    modulePath: string,
    nextExports: Record<string, unknown>,
    swapOptions?: { readonly excludeKeys?: ReadonlySet<string> },
  ): HotSwapSystemsResult => {
    const actualLayoutHash = app.layoutHash;
    const allMatching: RegisteredSystemSlot[] = [];
    for (const slot of systemSlots.values()) {
      if (slot.meta?.modulePath === modulePath) allMatching.push(slot);
    }
    if (allMatching.length === 0) {
      return {
        swapped: false,
        reason: "missing-system",
        layoutHash: actualLayoutHash,
        missingSystems: [],
      };
    }
    const excludeKeys = swapOptions?.excludeKeys;
    const matching = excludeKeys
      ? allMatching.filter((slot) => !excludeKeys.has(`${slot.phase}\0${slot.name}`))
      : allMatching;
    if (matching.length === 0) {
      return {
        swapped: true,
        swappedSystems: [],
        layoutHash: actualLayoutHash,
      };
    }
    const entries: HotSwapSystemEntry[] = [];
    const missingSystems: { readonly phase: string; readonly name: string }[] = [];
    for (const slot of matching) {
      const exportName = slot.meta?.exportName;
      const candidate = exportName ? nextExports[exportName] : undefined;
      if (typeof candidate !== "function") {
        missingSystems.push({ phase: slot.phase, name: slot.name });
      } else {
        entries.push({
          phase: slot.phase,
          name: slot.name,
          factory: candidate as SystemFactory,
        });
      }
    }
    if (missingSystems.length > 0) {
      return {
        swapped: false,
        reason: "missing-system",
        layoutHash: actualLayoutHash,
        missingSystems,
      };
    }
    return hotSwapSystems(entries, { expectedLayoutHash: actualLayoutHash });
  };

  Object.assign(app, { hotSwapSystems, hotSwapPlugin, hotSwapSystemModule });
}
