import { expect, test } from "bun:test";
import { EditSession } from "@takten/commands";
import { createWorld } from "@takten/ecs";
import {
  ComponentRegistry,
  compilePrefab,
  parseDocument,
  serializeDocument,
  spawnPrefab,
} from "@takten/scene";
import { authoring as transformAuthoring } from "@takten/transform/authoring";

import { authoring } from "./authoring";
import { Line2D } from "./index";

const file = "line.prefab";
const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(
  transformAuthoring,
  authoring,
);
const source = (points: Record<string, number>) =>
  JSON.stringify({
    root: "line",
    entities: { line: { Line2D: { pointCount: 3, points } } },
  });
const parse = (text: string) => parseDocument(text, file, registry);
function coordinates(text: string) {
  const documents = new Map([[file, parse(text)]]);
  const world = createWorld({ maxEntities: 1, components: [Line2D] });
  const prefab = compilePrefab(file, { documents, registry, resolveAsset: () => 0 });
  const { root } = spawnPrefab({ world }, prefab);
  world.flush();
  const line = world.get(root, Line2D);
  return line.points.slice(0, line.pointCount * 2);
}

test("omitted named coordinates preserve their positions in a compiled line", () => {
  expect(coordinates(source({ p2y: 7, p1x: 10, p0y: -5, p2x: 20 }))).toEqual([0, -5, 10, 0, 20, 7]);
});

test("an editor command and canonical save preserve the coordinates of a line through the origin", () => {
  const original = parse(source({ p0x: -10, p0y: -4, p2x: 10, p2y: 4 }));
  const session = new EditSession({ registry, documents: new Map([[file, original]]) });
  session.run(
    "component.set",
    { file, entity: "line", component: "Line2D", fields: { width: 3 } },
    "user:test",
  );
  const saved = serializeDocument(session.documents.get(file)!, file, registry);
  expect(serializeDocument(parse(saved), file, registry)).toBe(saved);
  expect(coordinates(saved)).toEqual([-10, -4, 0, 0, 10, 4]);
});
