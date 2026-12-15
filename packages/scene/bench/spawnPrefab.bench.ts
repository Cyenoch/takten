import { heapStats } from "bun:jsc";
import { createWorld } from "@takten/ecs";
import { compilePrefab, spawnPrefab } from "@takten/scene";
import { prefabDocuments, registry, Solid } from "../src/fixtures/registry";

const prefab = compilePrefab("prefabs/wall.prefab", {
  documents: prefabDocuments,
  registry,
  resolveAsset: () => 0,
});
const world = createWorld({ maxEntities: 2000, components: [Solid] });
const app = { world };
const retained = [];
const readMaps = process.argv[2] === "maps";
Bun.gc(true);
const before = heapStats().objectTypeCounts;
for (let i = 0; i < 1000; i++) {
  const instance = spawnPrefab(app, prefab);
  if (!instance.root) throw new Error("missing root");
  if (readMaps && instance.entities.get("wall") !== instance.root) throw new Error("missing part");
  retained.push(instance);
}
Bun.gc(true);
const after = heapStats().objectTypeCounts;
const maps = (after.Map ?? 0) - (before.Map ?? 0);
console.log(
  `${retained.length} prefab instances, ${maps} retained maps (${readMaps ? "parts read" : "root only"})`,
);
