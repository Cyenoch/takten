import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { TileLayer, Tilemaps } from "@takten/tilemap";

test("the key makes another map of the same size, closed at its edge", async () => {
  const game = await createTestGame(import.meta.dir);
  const [entity] = game.entities(TileLayer);
  if (!entity) throw new Error("the scene has no map");
  const layer = game.app.get(Tilemaps).layer(entity);
  const cells = () => {
    const found: (readonly [number, number, number])[] = [];
    layer.forEachCell((x, y, _tile, cell) => found.push([x, y, cell]));
    return found;
  };
  // The saved map was made with seed 1, and the seed is the step.
  game.step(10);
  const before = cells();
  expect(before).toHaveLength(36 * 24);

  game.platform.input.emit({ type: "keydown", code: "Space" });
  game.step(1);
  const after = cells();
  expect(after).toHaveLength(36 * 24);
  expect(after).not.toEqual(before);
  const wall = layer.get(0, 0);
  for (const [x, y, cell] of after) {
    if (x === 0 || y === 0 || x === 35 || y === 23) expect([x, y, cell]).toEqual([x, y, wall]);
  }
  game.close();
});
