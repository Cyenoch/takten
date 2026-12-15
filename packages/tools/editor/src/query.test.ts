import { expect, test } from "bun:test";
import { bool, defineComponent, defineTag, eid, i32, u32, u8 } from "@takten/ecs";
import { ComponentRegistry } from "@takten/scene";

import { parseQuery, QueryError, type QuerySubject } from "./query";

const registry = new ComponentRegistry()
  .register(defineComponent("Health", { max: i32(10), immune: bool(false) }))
  .register(defineComponent("Sprite", { texture: u32(0), blend: u8(0) }), {
    fields: {
      texture: { asset: "texture", inSteps: false },
      blend: { enum: { normal: 0, add: 1 } },
    },
  })
  .register(defineComponent("Follow", { target: eid() }))
  .register(defineTag("Solid"));

const entities: readonly QuerySubject[] = [
  { id: "boss", components: { Health: { max: 90 }, Sprite: { blend: "add" }, Solid: {} } },
  { id: "slime-a/body", components: { Health: {}, Sprite: { texture: "slime/body.png" } } },
  { id: "slime-a/eye", components: { Sprite: {}, Follow: { target: "slime-a/body" } } },
  { id: "wall", components: { Solid: {} } },
];

const find = (text: string) => {
  const matches = parseQuery(text, registry);
  return entities.filter(matches).map((e) => e.id);
};

test("components combine with and, or, not and parentheses", () => {
  expect(find("Solid & !Sprite")).toEqual(["wall"]);
  // "and" binds tighter than "or".
  expect(find("Solid | Sprite & Follow")).toEqual(["boss", "slime-a/eye", "wall"]);
  expect(find("(Solid | Sprite) & Follow")).toEqual(["slime-a/eye"]);
  expect(find("  ")).toHaveLength(entities.length);
});

test("a comparison uses the default of a field the document leaves out, and skips entities without the component", () => {
  expect(find("Health.max > 40")).toEqual(["boss"]);
  expect(find("Health.max <= 10")).toEqual(["slime-a/body"]);
  expect(find("Health.max != 90")).toEqual(["slime-a/body"]);
  expect(find("Health.immune = false")).toEqual(["boss", "slime-a/body"]);
  expect(find("Sprite.blend = normal")).toEqual(["slime-a/body", "slime-a/eye"]);
  expect(find(`Sprite.texture = "slime/body.png"`)).toEqual(["slime-a/body"]);
  expect(find("Follow.target = slime-a/body")).toEqual(["slime-a/eye"]);
});

test("other words and quoted text search the id", () => {
  expect(find("SLIME & Health")).toEqual(["slime-a/body"]);
  expect(find(`"solid" | "wal"`)).toEqual(["wall"]);
});

test("a mistake is reported with its place in the text", () => {
  const mistake = (text: string) => {
    try {
      parseQuery(text, registry);
    } catch (error) {
      if (error instanceof QueryError) return [error.code, text.slice(error.at, error.end)];
      throw error;
    }
    return null;
  };
  expect(mistake("Solid & Helth.max > 4")).toEqual(["unknown-component", "Helth"]);
  expect(mistake("Health.maxx > 4")).toEqual(["unknown-field", "maxx"]);
  expect(mistake("Health.max > lots")).toEqual(["bad-value", "lots"]);
  expect(mistake("Sprite.blend = multiply")).toEqual(["bad-value", "multiply"]);
  expect(mistake("Sprite.blend > add")).toEqual(["bad-value", ">"]);
  expect(mistake("Solid & ")).toEqual(["syntax", ""]);
  expect(mistake("(Solid")).toEqual(["syntax", ""]);
  expect(mistake("Solid Sprite")).toEqual(["syntax", "Sprite"]);
  expect(mistake("Solid & %")).toEqual(["syntax", "%"]);
});
