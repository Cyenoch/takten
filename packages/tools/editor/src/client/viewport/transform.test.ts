import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  ComponentRegistry,
  compileScene,
  parseDocument,
  resolveDocument,
  spawnScene,
} from "@takten/scene";
import { GlobalTransform2D, Inherit2D, Transform2D, transformPlugin } from "@takten/transform";

import { moveCommands, rotateCommands, transformStarts } from "./transform";
import type { Viewport } from "./types";

const FILE = "a.scene";
const registry = new ComponentRegistry().register(Transform2D).register(Inherit2D);

/** A bar below a tank: where it is in the world, and what the viewport knows of it. */
function scene(tank: object, inherit: object, bar: object) {
  const entities = {
    tank: { Transform2D: tank },
    bar: { parent: "tank", Transform2D: bar, Inherit2D: inherit },
  };
  const text = JSON.stringify({ entities });
  const documents = new Map([[FILE, parseDocument(text, FILE, registry)]]);
  const { world } = buildTestApp(createApp({ maxEntities: 8 }).use(transformPlugin));
  const compiled = compileScene(FILE, { documents, registry, resolveAsset: () => 0 });
  const instance = spawnScene(world, compiled);
  const matrix = (id: string) => world.get(instance.entities.get(id)!, GlobalTransform2D);
  const resolved = resolveDocument(documents, registry, FILE);
  const editor = { document: { kind: "ok", resolved }, ui: { state: { file: FILE } } };
  return { matrix, viewport: { editor, selection: ["bar"], matrix } as unknown as Viewport };
}

test("dragging and turning follow the pointer, whatever the entity inherits", () => {
  const bar = { x: 7, y: 8 };
  for (const tank of [{ x: 100, rotation: Math.PI / 2, scaleX: 2, scaleY: 2 }, { scaleX: -1 }]) {
    for (const inherit of [
      {},
      { position: false },
      { rotation: false },
      { rotation: false, scale: false },
    ]) {
      const { matrix, viewport } = scene(tank, inherit, bar);
      const starts = transformStarts(viewport, []);
      const from = matrix("bar");
      const fields = (commands: ReturnType<typeof moveCommands>) =>
        (commands[0]!.input as unknown as { fields: object }).fields;

      const moved = fields(moveCommands(viewport.editor, starts, { x: 10, y: 5 }));
      const to = scene(tank, inherit, moved).matrix("bar");
      expect([to.tx - from.tx, to.ty - from.ty].map(Math.round)).toEqual([10, 5]);

      const turned = fields(
        rotateCommands(viewport.editor, starts, { x: from.tx, y: from.ty }, 0.5),
      );
      const after = scene(tank, inherit, { ...bar, ...turned }).matrix("bar");
      const angle = Math.atan2(after.b, after.a) - Math.atan2(from.b, from.a);
      expect(Math.cos(angle - 0.5)).toBeCloseTo(1, 9);
    }
  }
});
