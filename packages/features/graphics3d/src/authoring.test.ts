import { expect, test } from "bun:test";
import { authoring as camera } from "@takten/camera/authoring";
import { CommandError, EditSession } from "@takten/commands";
import {
  buildScene,
  ComponentRegistry,
  fieldApplies,
  parseDocument,
  resolveDocument,
  serializeDocument,
} from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";

import { authoring } from "./authoring";

const registry = new ComponentRegistry({ names: { layer: ["actors"] } }).use(
  transform,
  camera,
  authoring,
);
const file = "stage.scene";
const entity = "stage/hero/body";

test("room shells opt into shadow-only selection without changing authored ranges", () => {
  const load = (fields: object, version: number) => {
    const part = {
      domain: "presentation",
      Transform3D: {},
      Primitive3D: {},
      VisibilityRange3D: fields,
    };
    const source = { versions: { VisibilityRange3D: version }, entities: { roof: part } };
    const doc = parseDocument(JSON.stringify(source), file, registry);
    return buildScene(file, { registry, documents: new Map([[file, doc]]) }).presentation!
      .entities[0]!.components.VisibilityRange3D;
  };
  expect(load({ far: 5, shadowFar: 12 }, 1)).toMatchObject({
    far: 5,
    shadowFar: 12,
    shadowOnly: false,
    transition: 0,
  });
  expect(load({ shadowOnly: true, transition: 0.25 }, 2)).toMatchObject({
    shadowOnly: true,
    transition: 0.25,
  });
  expect(() => load({ transition: 1.01 }, 2)).toThrow(/transition/);
});

test("saved directional lights keep their fitted volume while new lights follow the tier", () => {
  const type = registry.get("Light3D")!;
  expect(type.fields.get("shadowCascades")?.default).toBe(0);
  for (const field of [
    "shadowCascades",
    "shadowSplitLambda",
    "shadowCascadeBlend",
    "shadowCasterMargin",
  ]) {
    expect(fieldApplies(type, field, { kind: "spot", castShadow: true })).toBe(false);
    expect(fieldApplies(type, field, { kind: "directional", castShadow: true })).toBe(true);
  }
  const light = { kind: "directional", castShadow: true, shadowSize: 12 };
  const load = (fields: object, versions?: object) => {
    const source = { versions, entities: { sun: { Transform3D: {}, Light3D: fields } } };
    const doc = parseDocument(JSON.stringify(source), file, registry);
    return JSON.parse(serializeDocument(doc, file, registry));
  };
  for (const versions of [undefined, { Light3D: 2 }]) {
    const saved = load(light, versions);
    expect(saved.versions.Light3D).toBe(3);
    expect(saved.entities.sun.Light3D).toEqual({ ...light, shadowCascades: 1 });
  }
  const current = { Light3D: 3 };
  expect(load(light, current).entities.sun.Light3D).toEqual(light);
  const custom = {
    ...light,
    shadowCascades: 3,
    shadowSplitLambda: 0.5,
    shadowCascadeBlend: 0.2,
    shadowCasterMargin: 24,
  };
  expect(load(custom, current).entities.sun.Light3D).toEqual(custom);
  for (const invalid of [
    { shadowCascades: 5 },
    { shadowSplitLambda: 1.1 },
    { shadowCascadeBlend: -1 },
    { shadowCasterMargin: -1 },
  ])
    expect(() => load({ ...light, ...invalid }, current)).toThrow(/shadow/);
});

function buildLight(fields: object) {
  const source = { entities: { sun: { Transform3D: {}, Light3D: fields } } };
  const doc = parseDocument(JSON.stringify(source), file, registry);
  return buildScene(file, { registry, documents: new Map([[file, doc]]) });
}

test("landscape slots and brushes survive authoring beside an independent water material", () => {
  const ground = { slot: "path", layers: "earth.layers.png" };
  const build = (properties: object) => {
    const content = {
      domain: "presentation",
      Transform3D: {},
      Model3D: { source: "park.glb" },
      Surface3D: { slot: "water" },
      TerrainSurface3D: ground,
      Foliage3D: { slot: "reeds" },
      ...properties,
    };
    const doc = parseDocument(JSON.stringify({ entities: { park: content } }), file, registry);
    return buildScene(file, { registry, documents: new Map([[file, doc]]) }).presentation!
      .entities[0]!.components;
  };
  expect(build({})).toMatchObject({
    TerrainSurface3D: { slot: "path", layers: { asset: "texture", path: "earth.layers.png" } },
    Foliage3D: { slot: "reeds" },
  });
  expect(() => build({ TerrainSurface3D: { ...ground, layers: "bad.png" } })).toThrow(/layers/);
  expect(() => build({ TerrainSurface3D: { ...ground, slot: "water" } })).toThrow(/slot/);
  expect(() => build({ Foliage3D: { fadeStart: 4, fadeEnd: 4 } })).toThrow(/fadeEnd/);
});

test("a baked sun resolves its linear depth field independently of live shadow allocation", () => {
  const light = { kind: "directional", bakedShadow: "sun.layers.png", bakedTexelSize: 0.25 };
  expect(buildLight(light).entities[0]!.components["Light3D"]).toMatchObject({
    bakedShadow: { asset: "texture", path: "sun.layers.png" },
    bakedTexelSize: 0.25,
  });
  expect(() => buildLight({ ...light, kind: "spot" })).toThrow(/bakedShadow/);
  expect(() => buildLight({ ...light, bakedShadow: "color.png" })).toThrow(/bakedShadow/);
  expect(() => buildLight({ ...light, bakedHeightUnit: 0 })).toThrow(/bakedHeightUnit/);
});

test("local shadow controls are available on spots and points without directional sizing", () => {
  const type = registry.get("Light3D")!;
  for (const kind of ["spot", "point"]) {
    expect(fieldApplies(type, "castShadow", { kind })).toBe(true);
    expect(fieldApplies(type, "shadowNear", { kind, castShadow: true })).toBe(true);
    expect(fieldApplies(type, "shadowSize", { kind, castShadow: true })).toBe(false);
    expect(fieldApplies(type, "shadowFar", { kind, castShadow: true })).toBe(false);
    expect(fieldApplies(type, "lowShadow", { kind })).toBe(false);
  }
  expect(fieldApplies(type, "castShadow", { kind: "hemisphere" })).toBe(false);
});

test("only bounded local shadow casters can require direct visibility", () => {
  const type = registry.get("Light3D")!;
  for (const kind of ["point", "spot"]) {
    const local = { kind, range: 4, castShadow: true, occlusion: "required" };
    expect(fieldApplies(type, "occlusion", local)).toBe(true);
    expect(() => buildLight(local)).not.toThrow();
    expect(() => buildLight({ ...local, range: 0 })).toThrow(/occlusion/);
    expect(() => buildLight({ ...local, castShadow: false })).toThrow(/occlusion/);
  }
  const spot = { kind: "spot", range: 4, castShadow: true, occlusion: "required" };
  for (const angle of [0, Math.PI / 2, Math.PI / 2 - 1e-9]) {
    expect(() => buildLight({ ...spot, angle })).toThrow(/angle/);
  }
  expect(() => buildLight({ ...spot, angle: Math.PI / 2 - 1e-6 })).not.toThrow();
  expect(fieldApplies(type, "occlusion", { kind: "directional" })).toBe(false);
  expect(() =>
    buildLight({ kind: "directional", castShadow: true, occlusion: "required" }),
  ).toThrow(/occlusion/);
});

test("spot lights require a representable world direction through the anchor chain", () => {
  const spot = { kind: "spot" };
  const entities = {
    pole: { Transform3D: { scaleZ: 0 } },
    lamp: {
      parent: "pole",
      Transform3D: {},
      presentation: { components: { Light3D: spot } },
    },
    sideways: {
      parent: "pole",
      domain: "presentation",
      Transform3D: { qx: 1, qy: 0, qz: 1, qw: 0 },
      Light3D: spot,
    },
    local: { Transform3D: { scaleZ: 0 }, Light3D: spot },
    tiny: { Transform3D: { scaleZ: 1e-49 }, Light3D: spot },
    mirror: { Transform3D: { scaleX: 0, scaleZ: -1 }, Light3D: spot },
    point: { parent: "pole", Transform3D: {}, Light3D: { kind: "point" } },
  };
  const doc = parseDocument(JSON.stringify({ entities }), file, registry);
  const result = resolveDocument(new Map([[file, doc]]), registry, file);
  expect(result.diagnostics.map((issue) => issue.path)).toEqual([
    "/entities/lamp/presentation/components/Light3D/kind",
    "/entities/local/Light3D/kind",
    "/entities/tiny/Light3D/kind",
  ]);
});

test("shadow volumes validate active planes with their effective component defaults", () => {
  const build = (fields: object) =>
    buildLight({ castShadow: true, kind: "directional", ...fields });
  expect(() => build({ shadowNear: 0 })).toThrow(/shadowNear/);
  expect(() => build({ shadowFar: 0.1 })).toThrow(/shadowFar/);
  expect(() => build({ shadowSize: 0 })).toThrow(/shadowSize/);
  expect(() => build({ kind: "spot", range: 2, shadowNear: 2 })).toThrow(/shadowNear/);
  expect(() => build({ kind: "point", range: 0.1 })).toThrow(/shadowNear/);
  expect(() => build({ kind: "point", range: 0.100000001 })).toThrow(/shadowNear/);
  expect(() => build({ kind: "point", range: 2, shadowFar: 0 })).not.toThrow();
  expect(() => build({ kind: "spot", range: 0, shadowNear: 0 })).not.toThrow();
  expect(() => build({ castShadow: false, shadowNear: 0 })).not.toThrow();
});

test("mixed anchors report invalid shadows on the light that owns each field", () => {
  const sun = { kind: "directional", castShadow: true, shadowNear: 0 };
  const visual = { kind: "spot", bakedShadow: "sun.layers.png" };
  const entities = {
    beacon: {
      Transform3D: {},
      Light3D: sun,
      presentation: { components: { Light3D: visual } },
    },
    lamp: {
      Transform3D: {},
      Light3D: sun,
      presentation: { components: { Interior3D: {} } },
    },
  };
  const document = parseDocument(JSON.stringify({ entities }), file, registry);
  const result = resolveDocument(new Map([[file, document]]), registry, file);
  expect(result.diagnostics.map((issue) => issue.path)).toEqual([
    "/entities/beacon/Light3D/shadowNear",
    "/entities/beacon/presentation/components/Light3D/bakedShadow",
    "/entities/lamp/Light3D/shadowNear",
  ]);
});

function open() {
  const sources = {
    "actor.prefab": {
      root: "body",
      entities: {
        body: {
          Transform3D: { x: 2 },
          Model3D: { source: "actor.glb", scene: "Hero" },
          Surface3D: { slot: "Coat", kind: "physical", color: "#113355", clearcoat: 0.25 },
          ModelAnimation3D: { clip: "Idle", clip2: "Walk", weight: 0.2 },
        },
      },
    },
    "stage.prefab": {
      root: "eye",
      entities: {
        eye: { Transform3D: {}, Camera3D: {}, Environment3D: { image: "sky.png" } },
        hero: { parent: "eye", prefab: "actor" },
      },
    },
    [file]: { entities: { stage: { prefab: "stage" } } },
  };
  const documents = new Map(
    Object.entries(sources).map(
      ([name, raw]) => [name, parseDocument(JSON.stringify(raw), name, registry)] as const,
    ),
  );
  return new EditSession({ registry, documents });
}

test("a nested model keeps its part, both selectors and visual dependencies after save and reopen", () => {
  const session = open();
  const set = (part: string, component: string, fields: Record<string, string | number>) =>
    session.run("component.set", { file, entity: part, component, fields }, "user:a");
  set(entity, "Transform3D", { x: 4 });
  set(entity, "Surface3D", { anisotropy: 2 });
  set(entity, "ModelAnimation3D", { clip: "Walk", clip2: "Run", weight: 0.75 });
  set("stage/eye", "Environment3D", { image: "sun.png" });
  session.run("asset.rename", { from: "assets/sun.png", to: "assets/dawn.png" }, "user:a");
  const documents = new Map(
    [...session.documents].map(([name, doc]) => {
      const saved = serializeDocument(doc, name, registry);
      expect(saved).not.toMatch(/ModelClock3D|GlobalTransform3D|PrevTransform3D/);
      return [name, parseDocument(saved, name, registry)] as const;
    }),
  );
  const reopened = new EditSession({ registry, documents });
  const scene = buildScene(file, { registry, documents });
  const body = scene.entities.find((entry) => entry.id === entity)!;
  expect(body.components).toMatchObject({
    Transform3D: { x: 4 },
    Model3D: { source: { asset: "model3d", path: "actor.glb" }, scene: "Hero" },
    Surface3D: { slot: "Coat", color: 0x113355, kind: "physical", clearcoat: 0.25, anisotropy: 2 },
    ModelAnimation3D: { clip: "Walk", clip2: "Run", weight: 0.75 },
  });
  expect(body.components["Model3D"]?.["source"]).toEqual({ asset: "model3d", path: "actor.glb" });
  const eye = scene.entities.find((entry) => entry.id === "stage/eye")!;
  expect(eye.components["Environment3D"]?.["image"]).toEqual({
    asset: "texture",
    path: "dawn.png",
  });
  reopened.run("override.revert", { file, entity }, "user:a");
  expect(reopened.resolve(file).entities.get(entity)?.components).toMatchObject({
    Transform3D: { x: 2 },
    ModelAnimation3D: { clip: "Idle", clip2: "Walk", weight: 0.2 },
  });
});

test("v2 materials migrate without overriding the quality tier and reject invalid anisotropy", () => {
  const raw = {
    versions: { Surface3D: 2 },
    entities: { floor: { Transform3D: {}, Primitive3D: {}, Surface3D: { wrapU: "repeat" } } },
  };
  const doc = parseDocument(JSON.stringify(raw), file, registry);
  const saved = JSON.parse(serializeDocument(doc, file, registry));
  expect(saved.versions.Surface3D).toBe(3);
  expect(saved.entities.floor.Surface3D).toEqual({ wrapU: "repeat" });
  const session = new EditSession({ registry, documents: new Map([[file, doc]]) });
  const original = session.documents;
  for (const anisotropy of [-1, 1.5, 17]) {
    expect(() =>
      session.run(
        "component.set",
        {
          file,
          entity: "floor",
          component: "Surface3D",
          fields: { anisotropy },
        },
        "user:a",
      ),
    ).toThrow();
    expect(session.documents).toBe(original);
  }
});

test("invalid selectors and blend weights leave the document untouched", () => {
  const session = open();
  const before = session.documents;
  for (const fields of [{ clip: "狐".repeat(86) }, { clip2: "狐".repeat(86) }, { weight: 1.1 }]) {
    expect(() =>
      session.run(
        "component.set",
        { file, entity, component: "ModelAnimation3D", fields },
        "user:a",
      ),
    ).toThrow();
  }
  expect(session.documents).toBe(before);
});

test("opening endpoints and bounds are resolved per occurrence before committing edits", () => {
  const entities = {
    room: { domain: "presentation", Transform3D: {}, Interior3D: {} },
    window: { domain: "presentation", Opening3D: { from: "room", width: 0.25, height: 0.5 } },
  };
  const document = parseDocument(JSON.stringify({ entities }), file, registry);
  const session = new EditSession({ registry, documents: new Map([[file, document]]) });
  const before = session.documents;
  expect(registry.get("Interior3D")!.fields.get("skyVisibility")?.default).toBe(1);
  expect(registry.get("Opening3D")!.fields.get("skyReach")?.default).toBe(2.5);
  for (const [id, component, field, value] of [
    ["room", "Interior3D", "skyVisibility", -0.01],
    ["room", "Interior3D", "skyVisibility", 1.01],
    ["window", "Opening3D", "skyReach", -1],
  ] as const) {
    try {
      session.run(
        "component.set",
        { file, entity: id, component, fields: { [field]: value } },
        "user:a",
      );
      throw new Error("accepted invalid sky lighting");
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      expect(error.issues[0]).toMatchObject({
        file,
        path: `/entities/${id}/${component}/${field}`,
      });
    }
    expect(session.documents).toBe(before);
  }
  for (const fields of [{ width: 0 }, { u: 0.5 }, { to: "room" }]) {
    expect(() =>
      session.run(
        "component.set",
        { file, entity: "window", component: "Opening3D", fields },
        "user:a",
      ),
    ).toThrow();
    expect(session.documents).toBe(before);
  }
  expect(() =>
    session.run("component.remove", { file, entity: "room", component: "Interior3D" }, "user:a"),
  ).toThrow(/Interior3D/);
  expect(session.documents).toBe(before);
  session.run(
    "component.set",
    { file, entity: "room", component: "Interior3D", fields: { skyVisibility: 0.18 } },
    "user:a",
  );
  session.run(
    "component.set",
    { file, entity: "window", component: "Opening3D", fields: { skyReach: 0 } },
    "user:a",
  );
  const saved = JSON.parse(serializeDocument(session.documents.get(file)!, file, registry));
  expect(saved.entities.room.Interior3D).toEqual({ skyVisibility: 0.18 });
  expect(saved.entities.window.Opening3D).toEqual({ ...entities.window.Opening3D, skyReach: 0 });
});
