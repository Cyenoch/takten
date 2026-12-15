import { expect, test } from "bun:test";

import {
  createWorld,
  defineComponent,
  defineRelation,
  eid,
  fixedArray,
  i32,
  u8,
  type EntityId,
  type World,
} from "@takten/ecs";
import { createRng } from "@takten/math";
import {
  ComponentRegistry,
  compileChanges,
  compileScene,
  normalizeDocument,
  parseDocument,
  patchScene,
  resolveDocument,
  serializeDocument,
  spawnScene,
  type DocumentSet,
  type SceneInstance,
} from "@takten/scene";
import {
  ChildOf,
  GlobalTransform2D,
  Inherit2D,
  PrevGlobalTransform2D,
  Transform2D,
} from "@takten/transform";

import { CommandError, EditSession, applyDocumentOps, type Source } from "./index";

const Follow = defineComponent("Follow", { target: eid(), path: fixedArray(i32(0), 4) });
const Look = defineComponent("Look", { layer: u8(0) });
const HeldBy = defineRelation("HeldBy", { onDeleteTarget: "cascade" });
const registry = new ComponentRegistry({ names: { layer: ["world", "ui"] } })
  .register(Transform2D)
  .register(Follow)
  .relation(HeldBy, { optional: true })
  .register(Look, { fields: { layer: { names: "layer" } } });

const ROOM = "room.scene";
const files = {
  "lid.prefab": { root: "lid", entities: { lid: { Transform2D: {} } } },
  "box.prefab": {
    root: "box",
    entities: {
      box: { Transform2D: { x: 1 } },
      lid: { prefab: "lid", parent: "box", overrides: { lid: { Transform2D: { y: 3 } } } },
      pin: {
        parent: "lid",
        HeldBy: { target: "box" },
        Follow: { target: "lid/lid", path: { a: 1 } },
      },
    },
  },
  "big.prefab": { base: "box", overrides: { box: { Transform2D: { scaleX: 2 } } } },
  [ROOM]: {
    entities: {
      a: { Transform2D: {}, Follow: { target: "b/pin" } },
      b: { prefab: "box", overrides: { pin: { Follow: { path: { a: null, b: 2 } } } } },
      c: { prefab: "big", parent: "a" },
      d: { parent: "b/lid", Look: { layer: "ui" }, HeldBy: { target: "a" } },
      // A problem that was there before anybody edits.
      e: { prefab: "box", overrides: { gone: { Transform2D: { x: 1 } } } },
    },
  },
  // A layer that is gone: an error, so this one cannot be shown.
  "old.scene": { entities: { f: { Look: { layer: "old" } }, g: { prefab: "big" } } },
};
const load = (): DocumentSet =>
  new Map(
    Object.entries(files).map(([file, raw]) => [
      file,
      parseDocument(JSON.stringify(raw), file, registry),
    ]),
  );

const createView = (): World =>
  createWorld({
    maxEntities: 4096,
    components: [Transform2D, GlobalTransform2D, PrevGlobalTransform2D, Inherit2D, Follow, Look],
    relations: [ChildOf, HeldBy],
  });

/** Everything about every entity, with stable ids instead of runtime ids. */
function contents(world: World, { entities, stableIds }: SceneInstance): unknown {
  const name = (id: EntityId) => stableIds.get(id) ?? null;
  return [...entities].map(([id, entity]) => {
    const { components } = world.inspect(entity)!;
    const { Follow: follow } = components;
    const target = follow && name(follow.target as EntityId);
    return [
      id,
      name(world.getTarget(entity, ChildOf)),
      name(world.getTarget(entity, HeldBy)),
      { ...components, target, Follow: follow?.path },
    ];
  });
}

/** Random edits, undo and drags, all of them checked. Returns how often each kind worked. */
function editRandomly(seed: number, done: Map<string, number>): number {
  const random = createRng(seed);
  const int = (from: number, to: number) => from + Math.floor(random() * (to - from));
  const pick = <T>(list: readonly T[]): T => list[int(0, list.length)] as T;
  const session = new EditSession({ registry, documents: load() });
  let client = session.documents;
  session.subscribe((event) => (client = applyDocumentOps(client, event.ops)));

  // The room as an editor shows it: spawned once, then only patched.
  const options = { registry, resolveAsset: () => 0 };
  const view = createView();
  let shown = session.resolve(ROOM);
  const compiled = () => compileScene(ROOM, { ...options, documents: session.documents });
  let instance = spawnScene(view, compiled());
  let patches = 0;
  const showRoom = (what: string) => {
    const resolved = session.resolve(ROOM);
    if (resolved === shown || resolved.diagnostics.some((d) => d.severity === "error")) return;
    instance = patchScene(view, instance, compileChanges(shown, resolved, options));
    shown = resolved;
    patches++;
    const fresh = createView();
    const spawned = spawnScene(fresh, compiled());
    expect(contents(view, instance), what).toEqual(contents(fresh, spawned));
    expect(view.aliveCount).toBe(fresh.aliveCount);
    fresh.dispose();
  };

  const ids = (file: string) => {
    const { entities, instances } = session.resolve(file);
    return [...entities.keys(), ...instances.keys()];
  };
  const edit = (file: string): [string, object] => {
    const entity = pick(ids(file));
    const x = int(-3, 4);
    const edits: [string, object][] = [
      ["component.set", { entity, component: "Transform2D", fields: { x } }],
      ["component.set", { entity, component: "Transform2D", fields: { x, scaleX: x } }],
      ["component.set", { entity, component: "Follow", fields: { target: pick(ids(file)) } }],
      ["component.set", { entity, component: "HeldBy", fields: { target: pick(ids(file)) } }],
      ["component.set", { entity, component: "Follow", fields: { path: { a: x, [`k${x}`]: 1 } } }],
      ["component.add", { entity, component: pick(["Follow", "HeldBy", "Look", "Transform2D"]) }],
      [
        "component.remove",
        { entity, component: pick(["Follow", "HeldBy", "Look", "Transform2D"]) },
      ],
      ["override.revert", { entity }],
      ["override.apply", { entity, component: "Transform2D" }],
      ["entity.create", { entity: `n${x}`, parent: entity, components: { Transform2D: {} } }],
      ["entity.delete", { entity }],
      ["entity.rename", { entity, to: `r${x}` }],
      ["entity.reparent", { entity, parent: pick(ids(file)) }],
      ["entity.duplicate", { entities: [entity] }],
      ["prefab.instantiate", { entity: `i${x}`, parent: entity, prefab: pick(["box", "big"]) }],
      ["prefab.makeLocal", { entity }],
    ];
    const [name, input] = pick(edits);
    return [name, { file, ...input }];
  };
  const attempt = (action: () => void): boolean => {
    try {
      action();
      return true;
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      return false;
    }
  };

  for (let step = 0; step < 200; step++) {
    const file = int(0, 3) > 0 ? ROOM : pick([...session.documents.keys()]);
    const source = pick<Source>(["user:a", "agent:b"]);
    const [name, input] = edit(file);
    const action = int(0, 10);
    const what = action < 2 ? "undo" : action === 2 ? "redo" : action === 3 ? "drag" : name;
    const ok = attempt(() => {
      if (what === "undo" || what === "redo") session[what](source);
      else if (what === "drag") {
        const drag = session.begin(source);
        const start = drag.mark();
        attempt(() => drag.run(name, input));
        drag.bailTo(start);
        attempt(() => drag.run(...edit(file)));
        if (step % 2 === 0) drag.commit();
        else drag.bail();
      } else session.run(name, input, source);
    });
    if (ok) done.set(what, (done.get(what) ?? 0) + 1);

    showRoom(`seed ${seed} step ${step} ${what}`);
    for (const [path, doc] of session.documents) {
      const { entities, instances, root, diagnostics } = session.resolve(path);
      const fresh = resolveDocument(session.documents, registry, path);
      expect([...entities], `seed ${seed} step ${step} ${what} ${path}`).toEqual([
        ...fresh.entities,
      ]);
      expect(new Map(instances)).toEqual(new Map(fresh.instances));
      expect([root, diagnostics]).toEqual([fresh.root, fresh.diagnostics]);
      expect(doc).toEqual(normalizeDocument(doc, path, registry));
      const text = serializeDocument(doc, path, registry);
      expect(serializeDocument(client.get(path) ?? {}, path, registry)).toBe(text);
    }
  }
  return patches;
}

test("after any edit, what was reused or patched is what starting over gives", () => {
  const done = new Map<string, number>();
  let patches = 0;
  for (let seed = 1; seed <= 8; seed++) patches += editRandomly(seed, done);
  expect(patches).toBeGreaterThan(300);
  // Every kind of edit has to have worked at least once for this to mean anything.
  expect(done.size).toBe(15);
});

test("an edit leaves every other entity the same object, also through a prefab", () => {
  const session = new EditSession({ registry, documents: load() });
  const changed = (action: () => void) => {
    const before = session.resolve(ROOM).entities;
    action();
    const after = session.resolve(ROOM).entities;
    return [...after.keys()].filter((id) => after.get(id) !== before.get(id));
  };
  const set = (file: string, entity: string, fields: object) =>
    session.run("component.set", { file, entity, component: "Transform2D", fields }, "user:a");

  expect(changed(() => set(ROOM, "a", { x: 5 }))).toEqual(["a"]);
  expect(changed(() => set(ROOM, "b/lid/lid", { y: 9 }))).toEqual(["b/lid/lid"]);
  // The last override is gone, so the value of the prefab shows again.
  const revert = { file: ROOM, entity: "b/lid/lid" };
  expect(changed(() => session.run("override.revert", revert, "user:a"))).toEqual(["b/lid/lid"]);
  expect(session.resolve(ROOM).entities.get("b/lid/lid")?.components).toEqual({
    Transform2D: { y: 3 },
  });
  const inPrefab = changed(() => set("box.prefab", "box", { x: 8 }));
  expect(inPrefab).toEqual(["b/box", "c/box", "e/box"]);
  expect(changed(() => session.undo("user:a"))).toEqual(["b/box", "c/box", "e/box"]);
});

test("redoing a change inside an instance that somebody else made local is a conflict", () => {
  const session = new EditSession({ registry, documents: load() });
  const inside = { file: ROOM, entity: "c/box", component: "Look" };
  session.run("component.add", inside, "agent:b");
  session.undo("agent:b");
  session.run("prefab.makeLocal", { file: ROOM, entity: "c" }, "user:a");
  const { documents } = session;
  expect(() => session.redo("agent:b")).toThrow("cannot redo");
  expect(session.documents).toBe(documents);
});
