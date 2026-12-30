import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { EditSession, parseData, projectCommands } from "@takten/commands";
import { parseDocument } from "@takten/scene";
import { importLdtk } from "@takten/tilemap/import";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { registry, dataKinds } from "../src/authoring";
import placement from "../place.json";
import { With } from "@takten/ecs";
import { Transform2D } from "@takten/transform";
import { Gate, Runner, Plate, Chest } from "../src/components";

test("reloading the linked rooms starts one actor and replays the plate, gate and chest", async () => {
  async function play() {
    const game = await createTestGame(import.meta.dir, { seed: 11, record: false });
    try {
      const { world } = game.app;
      const [hero] = game.entities(With(Runner));
      const [gate] = game.entities(With(Gate));
      const [plate] = game.entities(With(Plate));
      const [chest] = game.entities(With(Chest));
      if (!hero || !gate || !plate || !chest) throw new Error("missing room object");
      for (const type of [Runner, Gate, Plate, Chest])
        expect(game.entities(With(type))).toHaveLength(1);
      expect(world.getField(plate, Plate, "target")).toBe(gate);
      expect(world.getField(hero, Transform2D, "x")).toBe(44);
      expect(world.getField(gate, Gate, "open")).toBeFalse();
      game.hold("move.right");
      game.step(34);
      expect(world.getField(gate, Gate, "open")).toBeTrue();
      game.step(94);
      expect(world.getField(hero, Transform2D, "x")).toBeCloseTo(300);
      expect(world.getField(chest, Chest, "collected")).toBeTrue();
      return game.stateHash;
    } finally {
      game.close();
    }
  }
  expect(await play()).toBe(await play());
});

test("a reimported plate cannot target a chest in the saved scene", () => {
  const { name, input } = placement.commands[0]!;
  const root = join(import.meta.dir, "..");
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const paths = [
    input.file,
    ...readdirSync(join(root, "prefabs")).map((file) => "prefabs/" + file),
  ];
  const documents = new Map(paths.map((file) => [file, parseDocument(read(file), file, registry)]));
  const project = "maps/rooms.ldtk";
  const source = read(project).replace('"entityIid": "gate"', '"entityIid": "stash"');
  const { maps } = importLdtk({
    project,
    files: { [project]: source },
    tileset: "rooms.tileset.json",
  });
  const data = new Map(
    maps.map((map) => {
      const file = "assets/maps/" + map.region + ".objects.json";
      return [file, parseData(dataKinds[0]!, JSON.stringify(map), file)];
    }),
  );
  const session = new EditSession({
    registry,
    documents,
    data,
    kinds: dataKinds,
    commands: projectCommands({ registry, dataKinds }),
  });
  const before = session.documents.get(input.file);
  expect(() => session.dryRun(name, input, "user:rooms")).toThrow(
    /west-plate.*east-stash.*Gate.*Primitive2D/,
  );
  expect(() => session.run(name, input, "user:rooms")).toThrow(
    /west-plate.*east-stash.*Gate.*Primitive2D/,
  );
  expect(session.documents.get(input.file)).toBe(before);
});
