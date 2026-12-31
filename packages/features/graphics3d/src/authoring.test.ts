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

test("a physical sky, linked lighting and an oriented probe round trip through a scene", () => {
  const build = (sky: object, reflection: object, transform: object = {}) => {
    const entities = {
      eye: {
        domain: "presentation",
        Transform3D: {},
        Camera3D: {},
        Sky3D: sky,
        Environment3D: { sourceMode: "sky", skyRefreshAngle: 0.1 },
      },
      hall: {
        domain: "presentation",
        Transform3D: transform,
        ReflectionProbe3D: { image: "hall.exr", layer: "actors", ...reflection },
      },
    };
    const source = parseDocument(JSON.stringify({ entities }), file, registry);
    const doc = parseDocument(serializeDocument(source, file, registry), file, registry);
    return buildScene(file, { registry, documents: new Map([[file, doc]]) }).presentation!.entities;
  };
  const sky = { mode: "physical", altitudeKm: 2, groundAlbedo: 0.25, aerialPerspective: true };
  const scene = build(sky, { priority: 4, blendDistance: 0.5 });
  expect(scene.find((row) => row.id === "eye")!.components).toMatchObject({
    Sky3D: sky,
    Environment3D: { sourceMode: "sky" },
  });
  expect(scene.find((row) => row.id === "hall")!.components.ReflectionProbe3D).toMatchObject({
    shape: "box",
    boxProjection: true,
    image: { asset: "texture", path: "hall.exr" },
    priority: 4,
    blendDistance: 0.5,
    layer: { names: "layer", value: "actors" },
  });
  expect(build({ image: "sky.hdr" }, { shape: "sphere" })[0]!.components.Sky3D).toMatchObject({
    mode: "image",
    image: { asset: "texture", path: "sky.hdr" },
  });
  expect(() => build({ ...sky, mieDirectionalG: 1 }, {})).toThrow(/mieDirectionalG/);
  expect(() => build(sky, { halfExtentX: 0 })).toThrow(/halfExtentX/);
  expect(() => build(sky, {}, { scaleY: 0 })).toThrow(/scaleY/);
});

test("versioned cameras preserve linear output and sparse overrides while new cameras default to PBR Neutral", () => {
  const saved = {
    entities: {
      a: { Environment3D: {} },
      b: { Environment3D: { toneMapping: "aces" } },
      c: {
        prefab: "rig",
        overrides: {
          left: { Environment3D: { toneMapping: "neutral" } },
          right: { Environment3D: { exposure: 2 } },
        },
      },
    },
  };
  const migrate = (source: string) =>
    serializeDocument(parseDocument(source, file, registry), file, registry);
  const text = migrate(JSON.stringify(saved));
  const { entities } = JSON.parse(text);
  expect(entities.a.Environment3D.toneMapping).toBe("linear");
  expect(entities.b.Environment3D.toneMapping).toBe("aces");
  expect(entities.c.overrides.left.Environment3D.toneMapping).toBe("linear");
  expect(entities.c.overrides.right.Environment3D).toEqual({ exposure: 2 });
  expect(migrate(text)).toBe(text);
  const type = registry.get("Environment3D")!;
  expect(type.fields.get("toneMapping")?.default).toBe("neutral");
  for (const toneMapping of ["neutral", "agx", "aces", "linear"]) {
    const eye = { Camera3D: {}, Transform3D: {}, Environment3D: { toneMapping } };
    const source = { entities: { eye }, versions: { Environment3D: type.version } };
    const doc = parseDocument(JSON.stringify(source), file, registry);
    const scene = buildScene(file, { registry, documents: new Map([[file, doc]]) });
    expect(scene.entities[0]!.components.Environment3D).toMatchObject({ toneMapping });
  }
});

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
    shadowFade: 0,
    shadowTolerance: 0,
  });
  expect(() => load({ transition: 1.01 }, 2)).toThrow(/transition/);
  expect(() => load({ near: 12, far: 11 }, 3)).toThrow(/far must exceed near/);
  expect(() => load({ near: 1, far: 1 }, 3)).toThrow(/far must exceed near/);
  expect(() => load({ near: 10, far: 10.0000001 }, 3)).toThrow(/far must exceed near/);
  expect(() => load({ tolerance: 0 }, 3)).toThrow(/tolerance/);
  expect(load({ shadowFar: 8, shadowFade: 2 }, 3)).toMatchObject({ shadowFar: 8, shadowFade: 2 });
  expect(() => load({ shadowFar: 4, shadowFade: 5 }, 3)).toThrow(/shadowFade/);
  expect(() => load({ shadowFade: 1 }, 3)).toThrow(/shadowFade/);
  expect(() => load({ shadowTolerance: -1 }, 3)).toThrow(/shadowTolerance/);
  expect(() => load({ shadowTolerance: 1 }, 3)).toThrow(/requires a base/);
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
    expect(saved.versions.Light3D).toBe(5);
    expect(saved.entities.sun.Light3D).toEqual({ ...light, shadowCascades: 1 });
  }
  const current = { Light3D: type.version };
  expect(load(light, { Light3D: 4 }).entities.sun.Light3D).toEqual(light);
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

test("rectangular lights expose their emitting dimensions and validate stored metre values", () => {
  const type = registry.get("Light3D")!;
  const panel = { kind: "rectArea" };
  expect(buildLight(panel).entities[0]!.components.Light3D).toMatchObject({
    ...panel,
    width: 1,
    height: 1,
  });
  expect(fieldApplies(type, "castShadow", panel)).toBe(false);
  for (const field of ["width", "height"]) {
    expect(fieldApplies(type, field, panel)).toBe(true);
    expect(fieldApplies(type, field, { kind: "spot" })).toBe(false);
    for (const size of [0, -1, 1e-50, 1e40])
      expect(() => buildLight({ ...panel, [field]: size })).toThrow(new RegExp("sun.*" + field));
  }
});

test("a version 3 light keeps PCF while soft shadows serialize a physical source size", () => {
  const load = (fields: object) => {
    const source = {
      versions: { Light3D: 3 },
      entities: { sun: { Transform3D: {}, Light3D: fields } },
    };
    const doc = parseDocument(JSON.stringify(source), file, registry);
    return buildScene(file, { registry, documents: new Map([[file, doc]]) }).entities[0]!.components
      .Light3D;
  };
  const sun = { kind: "directional", castShadow: true };
  expect(load(sun)).toMatchObject({ shadowMode: "pcf", shadowCascades: 0 });
  const soft = { ...sun, shadowMode: "pcss", lightSize: 0.125 };
  expect(load(soft)).toMatchObject(soft);
  expect(() => load({ ...soft, lightSize: -1 })).toThrow(/lightSize/);
  expect(() => load({ ...soft, lightSize: Math.PI / 2 })).toThrow(/lightSize/);
  expect(() => load({ ...soft, shadowMode: "soft" })).toThrow(/shadowMode/);
  for (const kind of ["point", "spot"])
    expect(load({ ...soft, kind, lightSize: 2, range: 8 })).toMatchObject({
      shadowMode: "pcss",
      lightSize: 2,
    });
});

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
  expect(() => build({ Foliage3D: { fadeStart: 4, fadeEnd: 4.0000001 } })).toThrow(/fadeEnd/);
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

test("mixed anchors validate scattering against the surface in each world", () => {
  const basic = { kind: "basic", subsurfaceMode: "thin" };
  const entities = {
    leaf: {
      Transform3D: {},
      Primitive3D: {},
      Surface3D: basic,
      presentation: { components: { Interior3D: {} } },
    },
    tree: {
      Transform3D: {},
      Billboard3D: {},
      Surface3D: { subsurfaceMode: "thin" },
      presentation: { components: { Primitive3D: {}, Surface3D: basic } },
    },
  };
  const doc = parseDocument(JSON.stringify({ entities }), file, registry);
  const result = resolveDocument(new Map([[file, doc]]), registry, file);
  expect(result.diagnostics.map((issue) => issue.path)).toEqual([
    "/entities/leaf/Surface3D/subsurfaceMode",
    "/entities/tree/Surface3D/subsurfaceMode",
    "/entities/tree/presentation/components/Surface3D/subsurfaceMode",
  ]);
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
  const set = (
    part: string,
    component: string,
    fields: Record<string, string | number | boolean>,
  ) => session.run("component.set", { file, entity: part, component, fields }, "user:a");
  set(entity, "Transform3D", { x: 4 });
  set(entity, "Surface3D", { anisotropy: 2, deblock: true });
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
    Surface3D: {
      slot: "Coat",
      color: 0x113355,
      kind: "physical",
      clearcoat: 0.25,
      anisotropy: 2,
      deblock: true,
    },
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
  expect(saved.versions.Surface3D).toBe(10);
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

test("surface migrations retain authored coverage and accept hashed cutouts", () => {
  for (const alphaMode of ["opaque", "mask", "blend", "hash"]) {
    const raw = {
      versions: { Surface3D: alphaMode === "hash" ? 5 : 4 },
      entities: { card: { Transform3D: {}, Primitive3D: {}, Surface3D: { alphaMode } } },
    };
    const doc = parseDocument(JSON.stringify(raw), file, registry);
    const saved = JSON.parse(serializeDocument(doc, file, registry));
    expect(saved.versions.Surface3D).toBe(10);
    expect(saved.entities.card.Surface3D.alphaMode ?? "opaque").toBe(alphaMode);
  }
});

test("v6 surfaces acquire neutral map settings and resolve renamed PBR inputs on lit slots", () => {
  const raw = {
    versions: { Surface3D: 6 },
    entities: {
      floor: {
        Transform3D: {},
        Primitive3D: {},
        Surface3D: { kind: "physical", transmission: 0.2 },
      },
    },
  };
  const doc = parseDocument(JSON.stringify(raw), file, registry);
  const saved = JSON.parse(serializeDocument(doc, file, registry));
  expect(saved.versions.Surface3D).toBe(10);
  expect(saved.entities.floor.Surface3D).toEqual(raw.entities.floor.Surface3D);
  const type = registry.get("Surface3D")!;
  for (const key of ["aoMapIntensity", "lightMapIntensity"]) {
    expect(type.fields.get(key)?.default).toBe(1);
  }
  const session = new EditSession({ registry, documents: new Map([[file, doc]]) });
  const set = (fields: object) =>
    session.run(
      "component.set",
      { file, entity: "floor", component: "Surface3D", fields },
      "user:a",
    );
  const maps = ["roughnessMap", "metalnessMap", "aoMap", "lightMap"];
  for (const key of maps) {
    expect(fieldApplies(type, key, { kind: "basic" })).toBeFalse();
    expect(fieldApplies(type, key, { kind: "physical" })).toBeTrue();
    expect(fieldApplies(type, key, { kind: "standard" })).toBeTrue();
  }
  set({
    ...Object.fromEntries(maps.map((name) => [name, "coat.png"])),
    aoMapIntensity: 0.5,
    lightMapIntensity: 3,
  });
  session.run("asset.rename", { from: "assets/coat.png", to: "assets/tile.png" }, "user:a");
  const floor = buildScene(file, { registry, documents: session.documents }).entities[0]!;
  expect(floor.components.Surface3D).toMatchObject({
    ...Object.fromEntries(maps.map((name) => [name, { asset: "texture", path: "tile.png" }])),
    aoMapIntensity: 0.5,
    lightMapIntensity: 3,
  });
  for (const fields of [
    { aoMapIntensity: -1 },
    { aoMapIntensity: 1.2 },
    { lightMapIntensity: -0.1 },
  ])
    expect(() => set(fields)).toThrow();
});

test("v7 surfaces default to no scattering and resolve the authored thickness map", () => {
  const doc = parseDocument(
    JSON.stringify({
      versions: { Surface3D: 7 },
      entities: { leaf: { Transform3D: {}, Primitive3D: {}, Surface3D: { side: "double" } } },
    }),
    file,
    registry,
  );
  const saved = JSON.parse(serializeDocument(doc, file, registry));
  expect(saved.versions.Surface3D).toBe(10);
  expect(saved.entities.leaf.Surface3D).toEqual({ side: "double" });
  const type = registry.get("Surface3D")!;
  expect(type.fields.get("subsurfaceMode")?.default).toBe("none");
  expect(fieldApplies(type, "subsurfaceMode", { kind: "basic" })).toBeFalse();
  expect(fieldApplies(type, "subsurfaceRadius", { subsurfaceMode: "thin" })).toBeFalse();
  expect(fieldApplies(type, "subsurfaceRadius", { subsurfaceMode: "separable" })).toBeTrue();
  const session = new EditSession({ registry, documents: new Map([[file, doc]]) });
  const set = (fields: object) =>
    session.run(
      "component.set",
      { file, entity: "leaf", component: "Surface3D", fields },
      "user:a",
    );
  set({
    subsurfaceMode: "separable",
    subsurfaceColor: "#336699",
    subsurfaceRadius: 0.125,
    thicknessMap: "wax.png",
  });
  session.run("asset.rename", { from: "assets/wax.png", to: "assets/shell.png" }, "user:a");
  const leaf = buildScene(file, { registry, documents: session.documents }).entities[0]!;
  expect(leaf.components.Surface3D).toMatchObject({
    subsurfaceMode: "separable",
    subsurfaceColor: 0x336699,
    subsurfaceRadius: 0.125,
    thicknessMap: { asset: "texture", path: "shell.png" },
  });
  for (const fields of [
    { subsurfaceRadius: 0 },
    { subsurfaceRadius: -1 },
    { subsurfaceMode: "wax" },
    { kind: "basic" },
  ])
    expect(() => set(fields)).toThrow();
});

test("paired terrain arrays and independent splats survive authoring and asset renames", () => {
  const fields = {
    layers: "bank.layers.png",
    albedoLayers: "paint.layers.png",
    splatMap: "weights.srgba.png",
    splatMap2: "paths.srgba.png",
    triplanarSlopeThreshold: 0.45,
    triplanarSharpness: 8,
    hexTiling: true,
    hexContrast: 2.5,
    detailNormalMap: "sand.png",
  };
  const tile = {
    domain: "presentation",
    Transform3D: {},
    Terrain3D: { source: "survey" },
    Surface3D: { texture: "white.png" },
    TerrainSurface3D: fields,
  };
  const doc = parseDocument(JSON.stringify({ entities: { tile } }), file, registry);
  const session = new EditSession({ registry, documents: new Map([[file, doc]]) });
  session.run(
    "asset.rename",
    { from: "assets/paths.srgba.png", to: "assets/trail.srgba.png" },
    "user:a",
  );
  const scene = buildScene(file, { registry, documents: session.documents });
  expect(scene.presentation!.entities[0]!.components.TerrainSurface3D).toMatchObject({
    ...fields,
    layers: { asset: "texture", path: "bank.layers.png" },
    albedoLayers: { asset: "texture", path: "paint.layers.png" },
    splatMap: { asset: "texture", path: "weights.srgba.png" },
    splatMap2: { asset: "texture", path: "trail.srgba.png" },
    detailNormalMap: { asset: "texture", path: "sand.png" },
  });
  for (const change of [
    { splatMap: "" },
    { albedoLayers: "bad.png" },
    { splatMap2: "bad.layers.png" },
    { triplanarSharpness: 0 },
  ]) {
    expect(() =>
      session.run(
        "component.set",
        { file, entity: "tile", component: "TerrainSurface3D", fields: change },
        "user:a",
      ),
    ).toThrow(CommandError);
  }
});

test("v8 surfaces keep their UVs and resolve edited relief maps and contact range", () => {
  const surface = { wrapU: "repeat", uvScaleX: 3, normalMap: "rock.png" };
  const doc = parseDocument(
    JSON.stringify({
      versions: { Surface3D: 8 },
      entities: { rock: { Transform3D: {}, Primitive3D: {}, Surface3D: surface } },
    }),
    file,
    registry,
  );
  const saved = JSON.parse(serializeDocument(doc, file, registry));
  expect(saved.versions.Surface3D).toBe(10);
  expect(saved.entities.rock.Surface3D).toEqual(surface);
  const type = registry.get("Surface3D")!;
  expect(type.fields.get("hexTiling")?.default).toBe(false);
  expect(type.fields.get("terrainBlendRange")?.default).toBe(0);
  expect(type.fields.get("parallaxScale")?.default).toBe(0);
  expect(type.fields.get("parallaxSteps")?.default).toBe(16);
  expect(fieldApplies(type, "hexRotation", { hexTiling: false })).toBeFalse();
  expect(fieldApplies(type, "heightMap", { kind: "basic" })).toBeFalse();
  const session = new EditSession({ registry, documents: new Map([[file, doc]]) });
  const set = (fields: object) =>
    session.run(
      "component.set",
      {
        file,
        entity: "rock",
        component: "Surface3D",
        fields,
      },
      "user:a",
    );
  const settings = {
    hexTiling: true,
    hexScale: 2,
    hexRotation: 0.5,
    hexContrast: 3,
    detailScale: 8,
    detailFadeEnd: 12,
    terrainBlendRange: 0.25,
    parallaxScale: 0.125,
    parallaxSteps: 24,
    parallaxSelfShadow: true,
  };
  set({ ...settings, detailMap: "paint.png", detailNormalMap: "rock.png", heightMap: "top.png" });
  session.run("asset.rename", { from: "assets/top.png", to: "assets/height.png" }, "user:a");
  const rock = buildScene(file, { registry, documents: session.documents }).entities[0]!;
  expect(rock.components.Surface3D).toMatchObject({
    ...settings,
    detailMap: { asset: "texture", path: "paint.png" },
    detailNormalMap: { asset: "texture", path: "rock.png" },
    heightMap: { asset: "texture", path: "height.png" },
  });
  for (const fields of [
    { hexScale: 0 },
    { hexContrast: -1 },
    { hexRotation: 2 },
    { detailFadeEnd: 0 },
    { terrainBlendRange: -1 },
    { parallaxScale: -1 },
    { parallaxSteps: 0 },
    { parallaxSteps: 25 },
  ])
    expect(() => set(fields)).toThrow(CommandError);
});

test("v9 surfaces retain terrain detail and accept authored toon, ink, silhouette and weather", () => {
  const surface = { detailMap: "stone.png", terrainBlendRange: 0.1 };
  const doc = parseDocument(
    JSON.stringify({
      versions: { Surface3D: 9 },
      entities: {
        eye: { Transform3D: {}, Camera3D: {}, Ink3D: {}, WeatherSurface3D: { wetness: 0.8 } },
        actor: {
          Transform3D: {},
          Primitive3D: {},
          Surface3D: surface,
          Silhouette3D: { color: "#1199ff" },
        },
      },
    }),
    file,
    registry,
  );
  const saved = JSON.parse(serializeDocument(doc, file, registry));
  expect(saved.versions.Surface3D).toBe(10);
  expect(saved.entities.actor.Surface3D).toEqual(surface);
  const type = registry.get("Surface3D")!;
  expect(type.fields.get("weatherMask")?.default).toBe(1);
  expect(fieldApplies(type, "rampMap", { kind: "physical" })).toBeFalse();
  expect(fieldApplies(type, "roughness", { kind: "toon" })).toBeTrue();
  const session = new EditSession({ registry, documents: new Map([[file, doc]]) });
  const set = (entity: string, component: string, fields: object) =>
    session.run("component.set", { file, entity, component, fields }, "user:a");
  set("actor", "Surface3D", { kind: "toon", rampMap: "blue.png", toonSteps: 4, weatherMask: 0 });
  session.run("asset.rename", { from: "assets/blue.png", to: "assets/bands.png" }, "user:a");
  const scene = buildScene(file, { registry, documents: session.documents });
  expect(scene.entities.find((row) => row.id === "actor")!.components).toMatchObject({
    Surface3D: {
      kind: "toon",
      rampMap: { asset: "texture", path: "bands.png" },
      toonSteps: 4,
      weatherMask: 0,
    },
    Silhouette3D: { color: 0x1199ff },
  });
  expect(() => set("actor", "Surface3D", { toonSteps: 1 })).toThrow(CommandError);
  expect(() => set("actor", "Silhouette3D", { opacity: 1.1 })).toThrow(CommandError);
  expect(() => set("eye", "Ink3D", { depthThreshold: 0 })).toThrow(CommandError);
  expect(() => set("eye", "WeatherSurface3D", { snowSlopeStart: 0.9 })).toThrow(CommandError);
  expect(() =>
    set("eye", "WeatherSurface3D", { snowSlopeStart: 0.55, snowSlopeEnd: 0.55000001 }),
  ).toThrow(CommandError);
});

test("physical transmission and ordered transparency round-trip with bounded optical inputs", () => {
  const glass = {
    kind: "physical",
    transmission: 0.9,
    ior: 1.33,
    thickness: 0.2,
    attenuationColor: "#80c0ff",
    attenuationDistance: 1.5,
    ordered: true,
  };
  const load = (fields: object) =>
    parseDocument(
      JSON.stringify({
        versions: { Surface3D: 5 },
        entities: { glass: { Transform3D: {}, Primitive3D: {}, Surface3D: fields } },
      }),
      file,
      registry,
    );
  const saved = JSON.parse(serializeDocument(load(glass), file, registry));
  expect(saved.entities.glass.Surface3D).toEqual(glass);
  for (const bad of [
    { transmission: 1.1 },
    { ior: 0.95 },
    { thickness: -1 },
    { attenuationDistance: -1 },
  ])
    expect(() => load({ ...glass, ...bad })).toThrow();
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

test("missing spatial references in source documents cannot silently become exterior or ungrouped parts", () => {
  for (const [name, fields] of [
    ["Interior3D", { front: "missing" }],
    ["Opening3D", { from: "room", to: "missing" }],
    ["VisibilityRange3D", { chunk: "missing" }],
    ["VisibilityRange3D", { zone: "missing" }],
  ] as const) {
    const entities = {
      room: { domain: "presentation", Transform3D: {}, Interior3D: {} },
      part: { domain: "presentation", Transform3D: {}, [name]: fields },
    };
    const doc = parseDocument(JSON.stringify({ entities }), file, registry);
    const documents = new Map([[file, doc]]);
    expect(() => buildScene(file, { documents, registry })).toThrow(/part.*missing/);
  }
});

test("an opening must fit both sides of a shared boundary after resolving parent transforms", () => {
  const entities = {
    floor: { Transform3D: { scaleX: -3, scaleY: 2, qx: 0.6, qw: 0.8 } },
    hall: { domain: "presentation", parent: "floor", Transform3D: {}, Interior3D: {} },
    lift: {
      domain: "presentation",
      parent: "floor",
      Transform3D: { x: 0.25, z: 1, scaleX: 0.5 },
      Interior3D: {},
    },
    door: {
      domain: "presentation",
      Opening3D: { from: "hall", to: "lift", face: "front", u: 0.25, width: 0.5 },
    },
  };
  const doc = parseDocument(JSON.stringify({ entities }), file, registry);
  const session = new EditSession({ registry, documents: new Map([[file, doc]]) });
  expect(session.resolve(file).diagnostics).toEqual([]);
  const snapshot = session.documents;
  for (const [entity, component, fields] of [
    ["door", "Opening3D", { u: 0 }],
    ["lift", "Transform3D", { z: 0 }],
    ["lift", "Transform3D", { z: 1.1 }],
    ["lift", "Transform3D", { qx: 0.6, qw: 0.8 }],
    ["hall", "Transform3D", { scaleZ: 0 }],
  ] as const) {
    expect(() =>
      session.run("component.set", { file, entity, component, fields }, "user:a"),
    ).toThrow(/door.*lift|nonsingular/);
    expect(session.documents).toBe(snapshot);
    expect(session.history).toHaveLength(0);
  }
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
