/**
 * One changed field in a scene with 4000 entities, every tenth of them an instance:
 * bun packages/commands/bench/edit.bench.ts
 */
import { createWorld, defineComponent, u32 } from "@takten/ecs";
import {
  ComponentRegistry,
  compileChanges,
  compileScene,
  parseDocument,
  patchScene,
  serializeDocument,
  spawnScene,
} from "@takten/scene";
import { ChildOf, GlobalTransform2D, PrevGlobalTransform2D, Transform2D } from "@takten/transform";

import { EditSession } from "../src";

const COUNT = 4000;
const RUNS = 300;
const WARM_UP = 50;
const file = "room.scene";
const prefab = "box.prefab";
const me = "user:bench";

const Look = defineComponent("Look", { picture: u32(0), tint: u32(0xffffff) });
const registry = new ComponentRegistry().register(Transform2D).register(Look, {
  fields: { picture: { asset: "texture", inSteps: false }, tint: { color: true } },
});

function entity(i: number): object {
  if (i % 10 === 0) return { prefab: "box", overrides: { box: { Transform2D: { x: i } } } };
  const parent = i % 7 === 1 ? { parent: `e${i - 1}` } : {};
  return { ...parent, Transform2D: { x: i, y: i * 2 }, Look: { picture: "a.png" } };
}
const raw = {
  [file]: {
    entities: Object.fromEntries(Array.from({ length: COUNT }, (_, i) => [`e${i}`, entity(i)])),
  },
  [prefab]: {
    root: "box",
    entities: { box: { Transform2D: {} }, lid: { parent: "box", Transform2D: { x: 1 } } },
  },
};
const documents = new Map(
  Object.entries(raw).map(([path, doc]) => [
    path,
    parseDocument(JSON.stringify(doc), path, registry),
  ]),
);
const session = new EditSession({ registry, documents });
const text = () => serializeDocument(session.documents.get(file) ?? {}, file, registry);
const original = text();

function measure(name: string, run: (i: number) => void, runs = RUNS): void {
  const times: number[] = [];
  for (let i = 0; i < WARM_UP + runs; i++) {
    const start = performance.now();
    run(i);
    if (i >= WARM_UP) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const at = (part: number) => (times[Math.floor(times.length * part)] as number).toFixed(2);
  process.stdout.write(`${name.padEnd(32)} p50 ${at(0.5)} ms  p95 ${at(0.95)} ms\n`);
}
const move = (id: string, x: number) => ({
  file,
  entity: id,
  component: "Transform2D",
  fields: { x },
});
const plain = (i: number) => `e${i % 10 === 0 ? 1 : i}`;

measure("set a field", (i) => session.run("component.set", move(plain(i), -i - 1), me));
measure("set a field of an instance", (i) =>
  session.run("component.set", move(`e${(i % 100) * 10}/lid`, i + 5), me),
);
measure("undo", () => session.undo(me));
while (session.undo(me));
if (text() !== original) throw new Error("undo did not bring the file back byte for byte");

const drag = session.begin(me);
const start = drag.mark();
measure("drag", (i) => {
  drag.bailTo(start);
  drag.run("component.set", move("e5", i + 9));
});
drag.bail();

const options = { registry, resolveAsset: () => 1 };
const newWorld = () =>
  createWorld({
    maxEntities: 8192,
    components: [Transform2D, GlobalTransform2D, PrevGlobalTransform2D, Look],
    relations: [ChildOf],
  });
const world = newWorld();
let shown = session.resolve(file);
let instance = spawnScene(world, compileScene(file, { ...options, documents: session.documents }));
measure("set a field and patch the World", (i) => {
  session.run("component.set", move(plain(i), -i - 7), me);
  const next = session.resolve(file);
  instance = patchScene(world, instance, compileChanges(shown, next, options));
  shown = next;
});
measure(
  "compile and spawn everything",
  () => {
    const fresh = newWorld();
    spawnScene(fresh, compileScene(file, { ...options, documents: session.documents }));
    fresh.dispose();
  },
  30,
);
