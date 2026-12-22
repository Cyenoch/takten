import { expect, test } from "bun:test";
import { ComponentRegistry } from "@takten/scene";
import { Schema } from "effect";

import { defineCommand, projectCommands, type AuthoringScript } from "./index";

test("a script uses the registered name and wire input of a custom command", () => {
  const sources = {
    registry: new ComponentRegistry(),
    commands: [
      defineCommand("game.place", "Place", Schema.Struct({ x: Schema.NumberFromString }), () => {}),
    ],
  };
  const script: AuthoringScript<typeof sources> = () => [
    { name: "game.place", input: { x: "3" } },
    { name: "entity.create", input: { file: "room.scene", entity: "lamp" } },
  ];
  type Call = ReturnType<typeof script>[number];
  // @ts-expect-error The source module has no command with this name.
  const unknown: Call = { name: "game.other", input: { x: "3" } };
  // @ts-expect-error Command inputs use the encoded field type.
  const wrong: Call = { name: "game.place", input: { x: 3 } };
  const extra: Call = {
    name: "entity.create",
    // @ts-expect-error Built-in inputs are checked too.
    input: { file: "room.scene", entity: "lamp", extra: true },
  };
  void [unknown, wrong, extra];
  expect(projectCommands(sources)[0]?.name).toBe(
    script({ revision: "1", files: {}, args: {}, seed: 0 })[0]?.name,
  );
});
