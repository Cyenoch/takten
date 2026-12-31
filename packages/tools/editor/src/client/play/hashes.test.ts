import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoring } from "@takten/build";
import { captureSimulationAssets } from "@takten/build/content";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { terrainShape, type TerrainField } from "@takten/graphics3d";
import { terrainKind, terrainOf } from "@takten/graphics3d/authoring";
import { heightfieldAt } from "@takten/math";
import {
  Collider3D,
  geometryCatalog3D,
  Physics3D,
  physics3dPlugin,
  RigidBody3D,
} from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { parseDocument } from "@takten/scene";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import { createEditorTestHost } from "../../testing";
import { prepareProjectDocuments } from "../projectDocuments";
import { runHashes } from "./hashes";

setDefaultTimeout(60_000);

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "takten-editor-hashes-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

const START = "scenes/main.scene";
const FILES = {
  "takten.json": JSON.stringify({ name: "hashes" }),
  "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
  "src/authoring.ts": `import { animationKinds } from "@takten/animation/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry().use(transform);
export const dataKinds = animationKinds({ registry, events: [] });
`,
  [START]: `{"entities":{"a":{"Transform2D":{"x":3}}}}`,
  "scenes/cave.scene": `{"entities":{}}`,
  "assets/idle.clip.json": `{"tracks":{"Transform2D.x":{"keys":{"0":5}}}}`,
};

test("a run in the editor has the content hash of takten replay, asked for a scene or not", async () => {
  const folder = join(root, "animation");
  for (const [path, text] of Object.entries(FILES)) await Bun.write(join(folder, path), text);
  const env = await createEditorTestHost(folder);
  try {
    const project = await env.currentProject();
    const build = await env.build();
    const { contentHashFrom, animations } = await Effect.runPromise(build.generate());
    const { registry } = await loadAuthoring(project);
    const { client, close } = await env.openSession();
    try {
      const { documents } = client.state;
      const editor = {
        registry,
        project: { startScene: START, codeHash: "code", animationEvents: [] },
        documents,
        animations: Object.fromEntries(animations),
      };
      for (const scene of [undefined, START, "scenes/cave.scene"]) {
        expect(runHashes(editor, scene).contentHash).toBe(contentHashFrom(START, scene));
      }
    } finally {
      close();
    }
  } finally {
    await env.dispose();
  }
});

function queryTerrain(field: TerrainField) {
  const geometry = geometryCatalog3D([
    { name: "ridge", kind: "heightfield", ...terrainShape(field) },
  ]);
  const builder = createApp({ maxEntities: 8, deterministic: true, rollback: true })
    .use(transformPlugin)
    .use(physics3dPlugin({ geometry, backend: rapierPhysics3d() }));
  return runTest(
    Effect.map(buildApp(builder), (app) => {
      const { world } = app;
      const id = world.spawn();
      addTransform3D(world, id);
      world.add(id, RigidBody3D, { type: "fixed" });
      world.add(id, Collider3D, { shape: "heightfield", geometry: 0 });
      app.step();
      const origin = { x: -1, y: 4, z: 0.5 };
      const down = { x: 0, y: -1, z: 0 };
      const physics = app.get(Physics3D);
      const ray = physics.ray(origin, down, 5);
      const sweep = physics.sweep({ shape: "sphere", radius: 0.125 }, origin, down, 5);
      expect(ray).toHaveLength(1);
      expect(sweep).toHaveLength(1);
      expect(ray[0]!.point!.y).toBeCloseTo(heightfieldAt(field, origin.x, origin.z)!, 6);
      return { ray, sweep, hash: world.stateHash(), fingerprint: geometry.fingerprint };
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
}

test("recordings include declared terrain heights and placements from the same Play or CLI capture", async () => {
  const folder = join(root, "ridge");
  const source = "hills/ridge.terrain.json";
  const file = "assets/" + source;
  const survey = "hills/survey.terrain.json";
  const field = { columns: 1, rows: 1, width: 4, depth: 2, heights: [0, 0, 0, 0] };
  const terrain = (y = 0, name = source, stride = 1) =>
    JSON.stringify({
      entities: {
        hill: {
          parent: "mount",
          domain: "presentation",
          Transform3D: {},
          Terrain3D: { source: name, stride },
        },
        mount: { domain: "presentation", Transform3D: { y } },
      },
    });
  const files = {
    ...FILES,
    "src/authoring.ts": `import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics, simulationTerrainKind } from "@takten/graphics3d/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({names:{layer:["default"]}}).use(transform, camera, graphics);
export const dataKinds = [simulationTerrainKind(["hills/survey.terrain.json"])];
`,
    [START]: terrain(),
    [file]: JSON.stringify(field),
    ["assets/" + survey]: JSON.stringify(field),
    "assets/art.terrain.json": JSON.stringify(field),
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(folder, path), text);
  const env = await createEditorTestHost(folder);
  try {
    const project = await env.currentProject();
    const build = await env.build();
    const disk = await Effect.runPromise(build.generate());
    const { registry, dataKinds } = await loadAuthoring(project);
    const { client, close } = await env.openSession();
    try {
      const { data, documents } = client.state;
      const editor = {
        registry,
        project: { startScene: START, codeHash: "code", navigation3D: [] },
      };
      const hash = (next = data, text = terrain(), kinds = dataKinds) => {
        const changed = new Map(documents).set(START, parseDocument(text, START, registry));
        return runHashes(
          {
            ...editor,
            documents: changed,
            simulation: captureSimulationAssets({
              data: next,
              dataKinds: kinds,
              assetsFolder: "assets/",
              scenes: prepareProjectDocuments(editor, changed).documents,
            }),
            animations: Object.fromEntries(disk.animations),
          },
          START,
        ).contentHash;
      };
      const base = hash();
      expect(base).toBe(disk.contentHashFrom(START, START));
      const raised = { ...field, heights: [0, 0.75, 0, 0] };
      expect(hash(new Map(data).set(file, { ...field, width: 6 }))).not.toBe(base);
      expect(hash(new Map(data).set("assets/" + survey, raised))).not.toBe(base);
      expect(hash(new Map(data).set("assets/art.terrain.json", raised))).toBe(base);
      expect(hash(new Map(data).set(file, { ...field, colors: [0, 1, 2, 3] }))).toBe(base);
      expect(hash(data, terrain(1.25))).not.toBe(base);
      expect(hash(data, terrain(0, survey))).not.toBe(base);
      expect(hash(data, terrain(0, source, 2))).toBe(base);
      expect(hash(new Map([...data].reverse()))).toBe(base);
      expect(hash(data, terrain(), [terrainKind])).toBe(
        hash(new Map(data).set(file, raised), terrain(1.25), [terrainKind]),
      );
      expect(() => hash(data, terrain(0, "missing.terrain.json"))).toThrow(
        "assets/missing.terrain.json",
      );
      const density = [0, 0.75, 0, 0];
      const original = await queryTerrain(field);
      await client.request({
        type: "run",
        name: "terrain.stroke",
        input: {
          file,
          stroke: { mode: "density", radius: 0.5, strength: 0.75, points: [{ x: -2, z: 1 }] },
        },
      });
      expect(client.state.data.get(file)).toEqual({ ...field, density });
      expect(await queryTerrain(terrainOf(client.state.data.get(file)!, file))).toEqual(original);
      expect(hash(client.state.data)).toBe(base);
      const painted = await client.request({ type: "list" });
      await client.request({ type: "save", files: [file], expectedRevision: painted.revision });
      const savedPaint = await Effect.runPromise(build.generate());
      expect(savedPaint.contentHashFrom(START, START)).toBe(base);
      await client.request({
        type: "run",
        name: "terrain.stroke",
        input: {
          file,
          stroke: { mode: "raise", radius: 0.5, strength: 0.75, points: [{ x: -2, z: 1 }] },
        },
      });
      const edited = hash(client.state.data);
      expect(edited).not.toBe(base);
      expect(client.state.data.get(file)).toEqual({ ...raised, density });
      const changed = await queryTerrain(terrainOf(client.state.data.get(file)!, file));
      expect(changed.ray[0]!.point!.y).toBeCloseTo(0.5625, 6);
      expect(changed.fingerprint).not.toBe(original.fingerprint);
      const { revision } = await client.request({ type: "list" });
      await client.request({ type: "save", files: [file], expectedRevision: revision });
      const saved = await Effect.runPromise(build.generate());
      expect(saved.contentHashFrom(START, START)).toBe(edited);
      expect(disk.contentHashFrom(START, START)).toBe(base);
    } finally {
      close();
    }
  } finally {
    await env.dispose();
  }
});
