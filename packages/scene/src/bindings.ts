import { Assets } from "@takten/assets";
import { type App, type FrameInfo } from "@takten/core";
import { NULL_ENTITY, Read, type EntityId, type World } from "@takten/ecs";
import { logger } from "@takten/log";
import { affine3D, type Affine3D, type Pose3D } from "@takten/math";
import {
  checkedPose3D,
  propagatePresentation3D,
  sampleTransform3D,
  setPresentationBasis3D,
  Transform3D,
} from "@takten/transform";
import { prefabSources } from "./dynamic";
import {
  Library,
  defineSceneResource,
  hashOf,
  findCompiledLayout,
  findSceneData,
  type SceneContext,
} from "./library";
import {
  entityAssetHandlesOf,
  loadPresentation,
  referenceInit,
  type CompiledPresentation,
  type CompiledReferences,
  type CompiledRelation,
  type SceneData,
} from "./load";
import { SceneOrigin, SceneScoped, SceneState } from "./members";
import {
  isPersistent,
  relationsOf,
  writeComponents,
  type SceneInstance,
  type SceneOwnership,
} from "./spawn";

export interface SceneBinding {
  readonly owner: SceneOwnership;
  readonly visit: number;
  readonly source: EntityId;
  readonly displayed: EntityId;
  readonly part: string;
}

/** Authored world transform at a presentation table index, before the display World exists. */
export function presentationTransform3D(scene: SceneData, index: number): Affine3D {
  const plan = scene.presentation;
  if (!plan?.entities[index])
    throw new Error(`[scene] ${scene.file}: no presentation part ${index}`);
  return authoredTransform3D(scene, index, plan);
}

/** Authored world transform, with the same defaults and parent order as spatial spawning. */
export function authoredTransform3D(
  scene: SceneData,
  index: number,
  plan?: SceneData["presentation"],
): Affine3D {
  const chain: Pose3D[] = [];
  for (let at = index; at >= 0;) {
    const link = plan?.links[at];
    if (link?.kind === "anchor") {
      // The display root carries a placeholder. Its basis comes from the game source.
      plan = undefined;
      at = scene.entities.findIndex((entity) => entity.id === link.source);
      if (at < 0) throw new Error(`[scene] ${scene.file}: missing anchor "${link.source}"`);
      continue;
    }
    const entity = (plan ?? scene).entities[at]!;
    const fields = entity.components.Transform3D;
    // Compiled components already contain every default. Normalize only a copy.
    if (fields) chain.push(checkedPose3D(entity.id, { ...fields } as Record<keyof Pose3D, number>));
    at = entity.parent;
  }
  const root = chain.pop();
  if (!root) return affine3D.identity();
  const world = affine3D.fromTRS(affine3D.identity(), root);
  const local = affine3D.identity();
  for (const pose of chain.reverse()) {
    affine3D.multiply(world, world, affine3D.fromTRS(local, pose));
  }
  return world;
}

export interface SceneEntities<K extends string> {
  readonly layout: string;
  get(world: World, id: K): EntityId | undefined;
  require(world: World, id: K): EntityId;
}

/** Generated references are bound to one occurrence, even when the same layout is re-entered. */
export function sceneEntitiesFor<K extends string>(layout: string) {
  return (instance: SceneInstance): SceneEntities<K> => {
    const visit = instance.world.resource(SceneState).switches;
    function get(world: World, id: K) {
      if (world !== instance.world || world.disposed || layout !== instance.file) return;
      const active = world.getResource(Library).active;
      if (active?.context.instance !== instance || active.switches !== visit) return;
      const entity = instance.entities.get(id);
      return entity !== undefined && world.isActive(entity) ? entity : undefined;
    }
    return {
      layout,
      get,
      require(world, id) {
        const entity = get(world, id);
        if (entity === undefined)
          throw new Error(
            `[scene] ${layout} instance ${instance.file} visit ${visit}: missing or expired game part "${id}"`,
          );
        return entity;
      },
    };
  };
}

interface Group {
  readonly plan: CompiledPresentation;
  readonly indices: number[];
  readonly root: number;
  readonly handles: Set<number>;
  incoming?: { from: number; link: CompiledReferences | CompiledRelation }[];
}

const partGroups = new WeakMap<CompiledPresentation, Map<string, Group>>();
const groups = new WeakMap<CompiledPresentation, Map<string, Group>>();
function groupsOf(plan: CompiledPresentation) {
  const known = groups.get(plan);
  if (known) return known;
  const result = new Map<string, Group>();
  const roots = new Map<number, Group>();
  plan.links.forEach((link, index) => {
    if (link.kind === "child") return;
    const key = link.kind === "scene" ? "" : link.source;
    const group = result.get(key) ?? { plan, indices: [], root: index, handles: new Set<number>() };
    result.set(key, group);
    roots.set(index, group);
  });
  const byPart = new Map<string, Group>();
  plan.entities.forEach((entity, index) => {
    let at = index;
    while (plan.entities[at]!.parent >= 0) at = plan.entities[at]!.parent;
    const group = roots.get(at)!;
    group.indices.push(index);
    byPart.set(entity.id, group);
    for (const handle of entityAssetHandlesOf(entity) ?? []) group.handles.add(handle);
  });
  // A source may be visible before a peer finishes loading. Index just the fields and
  // relations that must change when that peer joins or leaves the same occurrence.
  plan.entities.forEach((entity, from) => {
    if (!entity.references.length && !entity.relations.length) return;
    const owner = byPart.get(entity.id);
    const peer = (index: number) => {
      if (index < 0) return undefined;
      const target = byPart.get(plan.entities[index]!.id);
      return target === owner ? undefined : target;
    };
    for (const { def, fields } of entity.references) {
      for (const [field, indices] of Object.entries(fields)) {
        const peers = new Set((typeof indices === "number" ? [indices] : indices).map(peer));
        for (const target of peers) {
          if (target)
            (target.incoming ??= []).push({ from, link: { def, fields: { [field]: indices } } });
        }
      }
    }
    for (const link of entity.relations) {
      const target = peer(link.target);
      if (target) (target.incoming ??= []).push({ from, link });
    }
  });
  groups.set(plan, result);
  partGroups.set(plan, byPart);
  return result;
}

type DisplayStatus = "waitingAsset" | "live" | "dormant" | "failed" | "released";
interface Display {
  readonly source: EntityId;
  readonly root: EntityId;
  readonly visit: number;
  readonly appearance: number;
  readonly group: Group;
  readonly file: string;
  readonly ids: EntityId[];
  readonly occurrence: number;
  readonly bindings: Map<string, SceneBinding>;
  readonly release: (() => void) | undefined;
  status: DisplayStatus;
  seen: number;
}

const log = logger("scene.bindings");
const displays = new WeakMap<App, DisplaySet>();

class DisplaySet {
  readonly bySource = new Map<EntityId, Display>();
  readonly abandoned = new Set<number>();
  readonly byDisplay = new Map<EntityId, SceneBinding | string>();
  readonly staticPlans = new Map<number, CompiledPresentation | undefined>();
  private readonly occurrences = new WeakMap<
    CompiledPresentation,
    Map<number, { ids: EntityId[]; members: number }>
  >();
  private readonly publishing: Display[] = [];
  readonly assets;
  readonly origins;
  readonly world;
  readonly visual;
  readonly library;
  private frame = 0;
  private epoch: number;
  private restored: number;
  private dynamicQuery?: ReturnType<typeof querySources>;

  constructor(readonly app: App) {
    this.world = app.world;
    this.visual = app.presentation;
    this.library = app.world.getResource(Library);
    this.assets = app.tryGet(Assets);
    this.origins = this.world.query(Read(SceneOrigin));
    this.epoch = app.timelineEpoch;
    this.restored = this.world.restoreCount;
  }

  current() {
    return (
      !this.world.disposed &&
      this.epoch === this.app.timelineEpoch &&
      this.restored === this.world.restoreCount
    );
  }

  private refreshIncoming({ group, ids }: Display) {
    if (!group.incoming || this.visual.disposed) return;
    for (const { from, link } of group.incoming) {
      const source = ids[from]!;
      if (!this.byDisplay.has(source)) continue;
      if ("fields" in link) {
        this.visual.set(source, link.def, referenceInit(link, ids));
      } else if (ids[link.target] !== NULL_ENTITY) {
        this.visual.relate(source, link.def, ids[link.target]!);
      }
    }
  }

  private retire(display: Display) {
    if (this.assets && display.status === "waitingAsset")
      for (const handle of display.group.handles) {
        for (const file of this.assets.frames(handle) ?? [handle])
          if (this.assets.status(file).state === "pending") this.abandoned.add(file);
      }
    display.status = "released";
    display.release?.();
    this.bySource.delete(display.source);
    const instances = this.occurrences.get(display.group.plan)!;
    const occurrence = instances.get(display.occurrence)!;
    if (--occurrence.members === 0) instances.delete(display.occurrence);
    for (const index of display.group.indices) {
      const entity = display.ids[index];
      if (entity === undefined || entity === NULL_ENTITY) continue;
      display.ids[index] = NULL_ENTITY;
      this.byDisplay.delete(entity);
      if (!this.visual.disposed && this.visual.isAlive(entity))
        this.visual.destroyImmediate(entity);
    }
    this.refreshIncoming(display);
  }

  clear() {
    for (const display of this.bySource.values()) this.retire(display);
  }

  plan(hash: number) {
    if (!this.staticPlans.has(hash)) {
      const data = findSceneData(this.library, hash);
      this.staticPlans.set(
        hash,
        data
          ? loadPresentation(data, this.library.options).presentation
          : findCompiledLayout(this.library, hash)?.presentation,
      );
    }
    return this.staticPlans.get(hash);
  }

  private prepare(
    group: Group,
    source: EntityId,
    root: EntityId,
    visit: number,
    appearance: number,
    file: string,
  ) {
    const prior = this.bySource.get(source);
    if (
      prior &&
      prior.group === group &&
      prior.root === root &&
      prior.visit === visit &&
      prior.appearance === appearance
    ) {
      prior.seen = this.frame;
      return;
    }
    if (prior) this.retire(prior);
    const occurrence = visit || root;
    let instances = this.occurrences.get(group.plan);
    if (!instances) this.occurrences.set(group.plan, (instances = new Map()));
    let shared = instances.get(occurrence);
    if (!shared) {
      shared = { ids: group.plan.entities.map(() => NULL_ENTITY), members: 0 };
      instances.set(occurrence, shared);
    }
    shared.members++;
    const release = group.handles.size ? this.assets?.retain(group.handles) : undefined;
    this.bySource.set(source, {
      source,
      root,
      visit,
      appearance,
      file,
      group,
      seen: this.frame,
      release,
      occurrence,
      ids: shared.ids,
      bindings: new Map(),
      status: "waitingAsset",
    });
  }

  private ready(display: Display) {
    if (display.source !== NULL_ENTITY && !this.world.has(display.source, Transform3D)) {
      display.status = "dormant";
      return false;
    }
    if (!this.assets) return true;
    for (const handle of display.group.handles) {
      for (const file of this.assets.frames(handle) ?? [handle]) {
        const status = this.assets.status(file);
        if (status.state === "failed") {
          if (display.status !== "failed")
            log.error("Presentation asset failed", {
              file: display.file,
              part: display.group.plan.entities[display.group.root]!.id,
              asset: this.assets.nameOf(file),
              error: status.error,
            });
          display.status = "failed";
          return false;
        }
        if (status.state !== "loaded") {
          display.status = "waitingAsset";
          return false;
        }
      }
    }
    return true;
  }

  private publish(display: Display) {
    const {
      source,
      visit,
      ids,
      group: { plan, indices },
    } = display;
    const owner = (): SceneOwnership =>
      isPersistent(this.world, source)
        ? "persistent"
        : this.world.has(source, SceneScoped)
          ? "scene"
          : "caller";

    for (const index of indices) {
      const entity = plan.entities[index]!;
      const displayed = ids[index]!;
      writeComponents(this.visual, display.file, entity, displayed, ids, "caller");
      for (const { def, target } of relationsOf(entity))
        if (target >= 0 && ids[target] !== NULL_ENTITY)
          this.visual.relate(displayed, def, ids[target]!);
      if (source === NULL_ENTITY) {
        this.byDisplay.set(displayed, entity.id);
        continue;
      }
      const binding = {
        get owner() {
          return owner();
        },
        visit,
        source,
        displayed,
        part: entity.id,
      };
      display.bindings.set(entity.id, binding);
      this.byDisplay.set(displayed, binding);
    }
    display.status = "live";
    this.refreshIncoming(display);
  }

  reconcile(alpha: number) {
    if (!this.current()) {
      this.clear();
      this.epoch = this.app.timelineEpoch;
      this.restored = this.world.restoreCount;
    }
    // A late loader installation counts as a use in the registry. Relinquish that use on completion.
    if (this.assets)
      for (const handle of this.abandoned) {
        const status = this.assets.status(handle).state;
        if (status === "pending") continue;
        this.abandoned.delete(handle);
        if (status === "loaded") this.assets.release([handle]);
      }
    this.frame++;
    const active = this.library.active;
    if (active) {
      const plan = this.plan(active.hash);
      const free = plan && groupsOf(plan).get("");
      if (free)
        this.prepare(free, NULL_ENTITY, NULL_ENTITY, active.switches, 0, active.context.file);
    }
    this.origins.each((source, { scene, index, visit }) => {
      const plan = this.plan(scene);
      if (!plan) return;
      const layout = findSceneData(this.library, scene) ?? findCompiledLayout(this.library, scene);
      if (!layout) return;
      const group = groupsOf(plan).get(layout.entities[index]!.id);
      if (group) this.prepare(group, source, source, visit, 0, layout.file);
    });
    const catalog = prefabSources(this.world);
    if (catalog) {
      this.dynamicQuery ??= querySources(this.world, catalog);
      this.dynamicQuery.each((source, { prefabKey, partIndex, instanceRoot, appearanceKey }) => {
        const definition = catalog.definitions.get(prefabKey)!;
        const plans = catalog.plans.get(prefabKey)!;
        let plan = plans.get(appearanceKey) ?? plans.get(0);
        if (!plan) {
          const data = catalog.documents.get(prefabKey);
          if (data?.presentation) {
            plan = loadPresentation(data, this.library.options).presentation;
            if (plan) plans.set(0, plan);
          }
        }
        const group = plan && groupsOf(plan).get(definition.parts[partIndex]!);
        if (group) this.prepare(group, source, instanceRoot, 0, appearanceKey, definition.file);
      });
    }
    for (const display of this.bySource.values()) {
      if (
        display.seen !== this.frame ||
        (display.status === "live" &&
          display.source !== NULL_ENTITY &&
          !this.world.has(display.source, Transform3D))
      ) {
        this.retire(display);
        continue;
      }
      if (display.status !== "live") {
        if (!this.ready(display)) continue;
        this.publishing.push(display);
      }
    }
    // All peers of this instance must have ids before any relation or entity field is written.
    for (const display of this.publishing)
      for (const index of display.group.indices) display.ids[index] = this.visual.spawn();
    for (const display of this.publishing) this.publish(display);
    this.publishing.length = 0;
    for (const display of this.bySource.values()) {
      if (display.status === "live" && display.source !== NULL_ENTITY)
        setPresentationBasis3D(
          this.visual,
          display.ids[display.group.root]!,
          sampleTransform3D(this.world, display.source, alpha),
        );
    }
  }
}

function querySources(world: World, catalog: NonNullable<ReturnType<typeof prefabSources>>) {
  return world.query(Read(catalog.component));
}

export function createBindings(app: App) {
  if (!app.hasPresentation) return () => {};
  const set = new DisplaySet(app);
  displays.set(app, set);
  app.onDispose(() => {
    set.clear();
    displays.delete(app);
  });
  return (frame: FrameInfo) => set.reconcile(frame.alpha);
}

const initialPresentation = /* @__PURE__ */ defineSceneResource("scene.initialPresentation", {
  create: (): Array<() => void> | null => [],
});

/** Register during scene entry to configure loaded parts once before startup propagates transforms. */
export function onInitialPresentation(context: SceneContext, setup: () => void) {
  context.get(initialPresentation)?.push(setup);
}

/** Publish loaded visuals at the committed pose before the renderer warms its first view. */
export function prepareScenePresentation(app: App) {
  if (!app.hasPresentation) return;
  const set = displays.get(app);
  set?.reconcile(1);
  const context = set?.library.active?.context;
  const callbacks = context?.tryGet(initialPresentation);
  context?.set(initialPresentation, null);
  if (callbacks) for (const setup of callbacks) setup();
  propagatePresentation3D(app.presentation);
}

export function registerPresentation(
  app: App,
  hash: number,
  plan: CompiledPresentation | undefined,
) {
  displays.get(app)?.staticPlans.set(hash, plan);
}

export function presentationOf(
  app: App,
  source: EntityId,
  part?: string,
): SceneBinding | undefined {
  const set = displays.get(app);
  if (!set?.current() || !app.world.isActive(source)) return;
  const display = set.bySource.get(source);
  if (!display || display.status !== "live") return;
  const binding = display.bindings.get(part ?? display.group.plan.entities[display.group.root]!.id);
  return binding && app.presentation.isActive(binding.displayed) ? binding : undefined;
}

export function sourceOfPresentation(app: App, displayed: EntityId): SceneBinding | undefined {
  const binding = displays.get(app)?.byDisplay.get(displayed);
  if (
    binding &&
    typeof binding !== "string" &&
    presentationOf(app, binding.source, binding.part) === binding
  )
    return binding;
  return undefined;
}

export function presentationPart(app: App, scene: SceneInstance, id: string): EntityId | undefined {
  const set = displays.get(app);
  if (!set?.current() || set.library.active?.context.instance !== scene) return;
  const free = set.bySource.get(NULL_ENTITY);
  if (free?.status === "live" && free.visit === set.library.active.switches) {
    const index = free.group.indices.find((index) => free.group.plan.entities[index]!.id === id);
    if (index !== undefined && app.presentation.isActive(free.ids[index]!)) return free.ids[index];
  }
  const plan = set.plan(set.library.active.hash);
  const group = plan && partGroups.get(plan)?.get(id);
  if (!group) return undefined;
  const source = scene.entities.get(group.plan.entities[group.root]!.id);
  return source === undefined ? undefined : presentationOf(app, source, id)?.displayed;
}

/** Resolve only parts of this scene visit, including visuals without a simulation source. */
export function presentationPartId(
  app: App,
  scene: SceneInstance,
  displayed: EntityId,
): string | undefined {
  const entry = displays.get(app)?.byDisplay.get(displayed);
  const id = typeof entry === "string" ? entry : entry?.part;
  return id !== undefined && presentationPart(app, scene, id) === displayed ? id : undefined;
}

/** Reject a physical edit before replacing the currently published presentation. */
export function refreshScenePresentation(app: App, next: SceneData): "refreshed" | "restart" {
  const library = app.world.getResource(Library);
  const active = library.active;
  if (!active) return "restart";
  const current = findSceneData(library, active.hash);
  if (!current || next.file !== current.file) return "restart";
  const game = ({ file, entities, fields, ui, dynamicBinding, root, formatVersion }: SceneData) =>
    JSON.stringify([file, entities, fields, ui, dynamicBinding, root, formatVersion]);
  if (game(current) !== game(next)) return "restart";
  const plan = loadPresentation(next, library.options).presentation;
  // An embedded definition may share a file name with an independent direct layout.
  const key = hashOf(next.file);
  if (library.scenes.get(key) === current) library.scenes.set(key, next);
  registerPresentation(app, active.hash, plan);
  return "refreshed";
}

/** Capture metadata, independent of the deterministic recording hash. */
export function presentationRevision(app: App): string | undefined {
  const set = displays.get(app);
  const active = set?.library.active;
  return active && set ? set.plan(active.hash)?.revision : undefined;
}
