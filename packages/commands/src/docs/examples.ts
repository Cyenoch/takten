/** A scene with two entities and an instance of a prefab. */
export const sampleFiles = {
  "effects/sparks.particle.json": { count: 12, speed: 80 },
  "locales/en.messages": {
    "menu.quit": "Quit",
    "menu.start": "Start",
  },
  "prefabs/slime.prefab": {
    entities: {
      body: { Transform2D: {} },
      eye: { Transform2D: { y: -6 }, parent: "body" },
    },
    root: "body",
  },
  "scenes/room.scene": {
    entities: {
      flame: { Transform2D: { y: -10 }, parent: "lamp" },
      lamp: { Sprite: { layer: "ground" }, Transform2D: { x: 40 } },
      slime: { overrides: { eye: { Transform2D: { x: 2 } } }, prefab: "prefabs/slime" },
    },
  },
  "tables/weapons.csv": {
    fork: { $row: 0, id: "fork", damage: 38 },
    ladle: { $row: 1, id: "ladle", damage: 24 },
  },
} as const;

const file = "scenes/room.scene";

/** Input of every built-in command that works on the sample project; a test runs them. */
export const commandExamples: Readonly<Record<string, unknown>> = {
  "asset.add": {
    files: [{ from: ".takten/files/3f2a/torch.png", to: "assets/props/torch.png" }],
  },
  "asset.delete": { file: "assets/old.png", to: ".takten/files/9c1d/old.png" },
  "asset.rename": { from: "prefabs/slime.prefab", to: "prefabs/blob.prefab" },
  "component.add": { file, entity: "flame", component: "Sprite", fields: { layer: "floor" } },
  "component.remove": { file, entity: "lamp", component: "Sprite" },
  "component.set": { file, entity: "slime/eye", component: "Transform2D", fields: { x: 3 } },
  "data.set": { file: "effects/sparks.particle.json", path: ["count"], value: 20 },
  "document.write": { file: "scenes/empty.scene", document: { entities: {} } },
  "entity.create": { file, entity: "door", components: { Transform2D: { x: 200 } } },
  "entity.delete": { file, entity: "lamp" },
  "entity.duplicate": { file, entities: ["lamp"] },
  "entity.paste": {
    file,
    clipboard: { file, entities: [{ id: "lamp", source: { Transform2D: { x: 40 } } }] },
  },
  "entity.rename": { file, entity: "lamp", to: "torch" },
  "entity.reparent": { file, entity: "flame", parent: "slime/eye", keepGlobal: true },
  "i18n.key.delete": { key: "menu.quit" },
  "i18n.key.rename": { from: "menu.quit", to: "menu.exit" },
  "i18n.patch": {
    entries: [{ file: "locales/en.messages", key: "menu.start", value: "Play" }],
  },
  "names.rename": { names: "layer", from: "ground", to: "floor" },
  "override.apply": { file, entity: "slime/eye", component: "Transform2D", field: "x" },
  "override.revert": { file, entity: "slime/eye" },
  "prefab.extract": { file, entity: "lamp", prefab: "prefabs/lamp" },
  "prefab.instantiate": { file, entity: "slime-2", prefab: "prefabs/slime" },
  "prefab.makeLocal": { file, entity: "slime" },
  "table.patch": { file: "tables/weapons.csv", upsert: { fork: { damage: 42 } } },
  "table.row.delete": { file: "tables/weapons.csv", id: "ladle" },
  "table.row.insert": {
    file: "tables/weapons.csv",
    id: "spoon",
    after: "fork",
    values: { damage: 18 },
  },
  "table.row.move": { file: "tables/weapons.csv", id: "ladle", before: "fork" },
  "table.row.rename": { file: "tables/weapons.csv", from: "ladle", to: "spatula" },
};
