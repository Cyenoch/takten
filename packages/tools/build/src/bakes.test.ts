import { expect, test } from "bun:test";
import { readdir, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { loadProject, temporaryFolder } from "@takten/tools-host";
import { bakeFingerprint, cachedBake, cachedDocumentMaps3D } from "@takten/build/bakes";
import { bakeDocumentMaps3D } from "@takten/build/navigation3d";
import { openPlayHost } from "@takten/build/play";
import type { MapRecipe3D } from "@takten/navigation/spatial/map";
import { geometryCatalog3D } from "@takten/physics3d";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import { authoring as transforms } from "@takten/transform/authoring";
import { Effect, Exit, Scope } from "effect";
import { BuildServiceKey, captureBuildInputs, savedBuildInputs } from "./index";
import { compileServerDocuments } from "./scenes";
import { keepRead } from "./bundle";

test("frozen projects retain the exact field bytes when the source changes", async () => {
  await using folder = await temporaryFolder("takten-baked-field-");
  const file = join(folder.path, "terrain.land");
  const entry = join(folder.path, "surface.ts");
  const expected = Uint8Array.of(0, 255, 0, 128, 34, 8);
  await Bun.write(file, expected);
  await Bun.write(
    entry,
    'import data from "./terrain.land" with { type: "bytes" }; export default data;',
  );
  const read = new Map<string, Uint8Array>();
  const build = async (target: "browser" | "bun") => {
    const result = await Bun.build({
      entrypoints: [entry],
      target,
      plugins: [keepRead(read, Object.fromEntries(read))],
    });
    const output = join(folder.path, target + ".mjs");
    await Bun.write(output, result.outputs[0]!);
    return (await import(output)).default;
  };
  expect(await build("browser")).toEqual(expected);
  await Bun.write(file, Uint8Array.of(1));
  expect(await build("bun")).toEqual(expected);
});

test("project bakes reuse complete binary outputs by file content and exact input views", async () => {
  await using folder = await temporaryFolder("takten-bakes-");
  const root = folder.path;
  const script = join(root, "paint.ts");
  await Bun.write(script, "paint()");
  const pixels = Uint8Array.of(8, 1, 2, 9);
  let runs = 0;
  const bake = (file: string, ...inputs: (string | ArrayBufferView)[]) =>
    cachedBake(root, { name: "terrain", files: [file], inputs }, () => ({
      color: pixels.subarray(1, 3),
      mask: Uint8Array.of(++runs),
    }));

  const cold = await bake("paint.ts", "ab", "c", pixels.subarray(1, 3));
  expect(cold.hit).toBe(false);
  cold.outputs.color.fill(0);
  await Bun.write(script, "paint()");
  const warm = await bake(script, "ab", "c", Uint8Array.of(1, 2));
  expect(warm).toEqual({
    hit: true,
    outputs: { color: Uint8Array.of(1, 2), mask: Uint8Array.of(1) },
  });
  expect(warm.outputs.color.buffer.byteLength).toBe(2);
  expect(runs).toBe(1);
  expect((await bake(script, "a", "bc", Uint8Array.of(1, 2))).hit).toBe(false);
  await Bun.write(script, "shade()");
  expect((await bake(script, "ab", "c", Uint8Array.of(1, 2))).hit).toBe(false);
  await Bun.write(join(root, "other.ts"), "shade()");
  expect((await bake("other.ts", "ab", "c", Uint8Array.of(1, 2))).hit).toBe(false);
  expect(bakeFingerprint("1")).not.toBe(bakeFingerprint(Uint8Array.of(49)));
  expect(bakeFingerprint(new Float32Array([0]))).not.toBe(bakeFingerprint(new Uint32Array([0])));
});

test("an engine input resolved through a project alias shares the script cache", async () => {
  await using folder = await temporaryFolder("takten-bake-alias-");
  const root = join(folder.path, "game");
  const alias = join(folder.path, "workspace");
  const script = join(root, "bake.ts");
  await Bun.write(script, "export const size = 64");
  await symlink(root, alias, "dir");
  const make = () => ({ map: Uint8Array.of(64) });
  await cachedBake(alias, { name: "map", files: [script] }, make);
  expect((await cachedBake(root, { name: "map", files: ["bake.ts"] }, make)).hit).toBe(true);
});

test("one producer supplies concurrent callers and a failed producer releases its lease", async () => {
  await using folder = await temporaryFolder("takten-bakes-");
  let runs = 0;
  const bake = () =>
    cachedBake(folder.path, { name: "water" }, async () => {
      const water = Uint8Array.of(++runs);
      await Bun.sleep(30);
      return { water };
    });
  await expect(
    cachedBake(folder.path, { name: "water" }, () => {
      throw new Error("failed to encode water");
    }),
  ).rejects.toThrow("failed to encode water");
  const results = await Promise.all([bake(), bake(), bake()]);
  expect(results.filter(({ hit }) => !hit)).toHaveLength(1);
  expect(results.map(({ outputs }) => outputs.water[0])).toEqual([1, 1, 1]);
  expect(runs).toBe(1);
});

test("damaged or swapped entries are replaced in full", async () => {
  await using folder = await temporaryFolder("takten-bakes-");
  const dir = join(folder.path, ".takten/cache/bakes");
  const bake = (name: string) =>
    cachedBake(folder.path, { name }, () => ({
      color: Buffer.from(name),
      mask: Uint8Array.of(10),
    }));
  const first = await bake("sky");
  const entries = async () => (await readdir(dir)).filter((path) => !path.endsWith(".lock"));
  const [a] = await entries();
  await bake("sea");
  const b = (await entries()).find((file) => file !== a)!;
  const path = join(dir, a!);
  const foreign = await Bun.file(join(dir, b)).bytes();
  const modified = await Bun.file(path).bytes();
  modified[modified.length - 2] = modified.at(-2)! ^ 1;
  for (const bad of [modified, modified.subarray(0, 8), foreign]) {
    await Bun.write(path, bad);
    expect(await bake("sky")).toEqual(first);
    expect((await bake("sky")).hit).toBe(true);
  }
});

test("editing a declared input during generation cannot publish mixed bytes", async () => {
  await using folder = await temporaryFolder("takten-bakes-");
  const path = join(folder.path, "height.bin");
  const inputs = { name: "height", files: [path] };
  await Bun.write(path, "first");
  await expect(
    cachedBake(folder.path, inputs, async () => {
      await Bun.write(path, "second");
      return { height: await Bun.file(path).bytes() };
    }),
  ).rejects.toThrow(/height.*changed/);
  await Bun.write(path, "first");
  const result = await cachedBake(folder.path, inputs, async () => ({
    height: await Bun.file(path).bytes(),
  }));
  expect(result.hit).toBe(false);
  expect(new TextDecoder().decode(result.outputs.height)).toBe("first");
});

test("a cache entry replaced by a link during regeneration cannot overwrite another file", async () => {
  await using folder = await temporaryFolder("takten-bakes-");
  const { path: root } = folder;
  const dir = join(root, ".takten/cache/bakes");
  const source = join(root, "source.bin");
  await Bun.write(source, "original");
  const inputs = { name: "preview" };
  const make = () => ({ preview: Uint8Array.of(42) });
  await cachedBake(root, inputs, make);
  const record = join(
    dir,
    (await readdir(dir)).find((file) => !file.endsWith(".lock"))!,
  );
  await Bun.write(record, "damaged");
  await expect(
    cachedBake(root, inputs, async () => {
      await unlink(record);
      await symlink(source, record);
      return make();
    }),
  ).rejects.toThrow(/regular file/);
  expect(await Bun.file(source).text()).toBe("original");
});

const recipe: MapRecipe3D = {
  scene: "terrain.scene",
  profile: { radius: 0.4, height: 1.8, climb: 0.3, slope: 45, cellSize: 0.2, cellHeight: 0.1 },
};

function terrain(peak: number, friction: number, x = 0, membership = "world") {
  const heights = new Float32Array(25);
  heights[12] = peak;
  const land = geometryCatalog3D([
    {
      name: "land",
      kind: "heightfield",
      columns: 4,
      rows: 4,
      width: 16,
      depth: 16,
      heights,
    },
  ]);
  const registry = new ComponentRegistry({ names: { physics3d: ["world", "actor", "shelf"] } }).use(
    transforms,
    physics3dAuthoring(land),
  );
  const entities = {
    ground: {
      Transform3D: { x },
      RigidBody3D: { type: "fixed" },
      Collider3D: { shape: "heightfield", geometry: "land", friction, membership },
    },
  };
  const doc = parseDocument(JSON.stringify({ entities }), recipe.scene, registry);
  return { registry, documents: new Map([[recipe.scene, doc]]) };
}

test("navigation reuses selected collision by map, preserving validation and clean bytes", async () => {
  await using folder = await temporaryFolder("takten-navigation-");
  const hits: boolean[] = [];
  const compile = async (
    { documents, registry }: ReturnType<typeof terrain>,
    ...recipes: MapRecipe3D[]
  ) => {
    const cached = await cachedDocumentMaps3D(folder.path, recipes, documents, registry, (_, hit) =>
      hits.push(hit),
    );
    expect(cached).toEqual(bakeDocumentMaps3D(recipes, documents, registry));
    return cached;
  };
  const first = await compile(terrain(0, 0.2), recipe);
  const renamed = { ...recipe, name: "outside" };
  const changed = { ...renamed, profile: { ...recipe.profile, cellSize: 0.3 } };
  const other = await compile(terrain(0, 0.7), renamed);
  expect(other.outside).toEqual(first[recipe.scene]);
  const hill = terrain(0.5, 0.2);
  await compile(hill, recipe);
  await compile(hill, recipe, changed);
  await compile(terrain(0.5, 0.2, 2), recipe);
  expect(hits).toEqual([false, true, false, true, false, false]);
  await expect(compile(hill, { ...recipe, layers: 65537 })).rejects.toThrow("layer mask");
  await expect(compile(hill, { ...recipe, layers: 2 })).rejects.toThrow("no selected");
  await expect(compile(hill, recipe, recipe)).rejects.toThrow("duplicate map");
  await expect(compile(hill, { ...recipe, scene: "absent.scene" })).rejects.toThrow("absent.scene");
  await expect(compile(hill, { ...recipe, name: "__proto__" })).rejects.toThrow("__proto__");
});

test("a cached map follows the effective ledge membership and climb limit", async () => {
  await using folder = await temporaryFolder("takten-ledges-");
  const hits: boolean[] = [];
  const compile = async (membership: string, climb?: number) => {
    const { documents, registry } = terrain(1.8, 0.2, 0, membership);
    const map = {
      ...recipe,
      layers: 1,
      ledge: climb === undefined ? undefined : { layers: 4, climb },
    };
    const result = await cachedDocumentMaps3D(folder.path, [map], documents, registry, (_, hit) =>
      hits.push(hit),
    );
    expect(result).toEqual(bakeDocumentMaps3D([map], documents, registry));
    return result[recipe.scene]!.digest;
  };
  const original = await compile("world", 0);
  const limited = await compile("shelf world", 0);
  expect(limited).not.toBe(original);
  expect(await compile("actor shelf world", 0)).toBe(limited);
  await compile("shelf world", 0.2);
  await compile("shelf world");
  await compile("world");
  expect(await compile("world", 0)).toBe(original);
  expect(hits).toEqual([false, false, true, false, false, true, true]);
  await expect(compile("world", 0.8)).rejects.toThrow(/ledge/);
});

test("bounds, area costs and off-mesh links invalidate only their own map", async () => {
  await using folder = await temporaryFolder("takten-navigation-");
  const { registry, documents } = terrain(0, 0.2);
  const compare = async (limit: number, cost: number, extraCost: number, expected: boolean[]) => {
    const recipes: MapRecipe3D[] = [
      recipe,
      {
        ...recipe,
        name: "path",
        bounds: { min: [-limit, -limit], max: [limit, limit] },
        areas: [{ name: "mud", min: [-4, -1, -4], max: [0, 1, 4], cost }],
        links: [
          {
            name: "jump",
            action: "leap",
            extraCost,
            start: { point: [-2, 0, 0], horizontal: 1, vertical: 1 },
            end: { point: [2, 0, 0], horizontal: 1, vertical: 1 },
          },
        ],
      },
    ];
    const hits: boolean[] = [];
    const maps = await cachedDocumentMaps3D(folder.path, recipes, documents, registry, (_, hit) =>
      hits.push(hit),
    );
    expect(maps).toEqual(bakeDocumentMaps3D(recipes, documents, registry));
    expect(hits).toEqual(expected);
  };
  await compare(7, 2, 1, [false, false]);
  await compare(6, 2, 1, [true, false]);
  await compare(6, 3, 1, [true, false]);
  await compare(6, 3, 2, [true, false]);
  await compare(7, 2, 1, [true, true]);
});

test("navigation follows the selected geometry through catalog reordering and changes to compound parts", async () => {
  await using folder = await temporaryFolder("takten-navigation-");
  const hits: boolean[] = [];
  const compile = async (ground: string, hx: number, extra: number) => {
    const land = geometryCatalog3D([
      {
        name: "floor",
        kind: "compound",
        parts: [{ shape: "box", hx, hy: 0.25, hz: 6, x: 0, y: 0, z: 0 }],
      },
      ...(extra
        ? [
            {
              name: "apron",
              kind: "heightfield" as const,
              rows: 1,
              columns: 1,
              width: 3,
              depth: 3,
              heights: [0, extra, 0, 0],
            },
          ]
        : []),
    ]);
    const registry = new ComponentRegistry({ names: { physics3d: ["world", "sky"] } }).use(
      transforms,
      physics3dAuthoring(land),
    );
    const entities = {
      [ground]: {
        Transform3D: {},
        RigidBody3D: { type: "fixed" },
        Collider3D: { shape: "compound", geometry: "floor" },
      },
      roof: {
        Transform3D: { y: 3 },
        RigidBody3D: { type: "fixed" },
        Collider3D: { membership: "sky", hx: extra + 1 },
      },
    };
    const doc = parseDocument(JSON.stringify({ entities }), recipe.scene, registry);
    const documents = new Map([[recipe.scene, doc]]);
    const recipes = [{ ...recipe, layers: 1 }];
    const maps = await cachedDocumentMaps3D(folder.path, recipes, documents, registry, (_, hit) =>
      hits.push(hit),
    );
    expect(maps).toEqual(bakeDocumentMaps3D(recipes, documents, registry));
  };
  await compile("floor", 5, 0);
  await compile("floor", 5, 1);
  await compile("floor", 6, 1);
  await compile("changed", 6, 1);
  expect(hits).toEqual([false, true, false, false]);
});

async function writeTerrainProject(root: string) {
  const scene = (x: number) =>
    JSON.stringify({
      entities: {
        floor: {
          Transform3D: { x },
          RigidBody3D: { type: "fixed" },
          Collider3D: { hx: 5, hy: 0.25, hz: 5 },
        },
      },
    });
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({ name: "terrain", startScene: recipe.scene }),
  );
  await Bun.write(join(root, "src/main.ts"), "export const inputs = [];");
  await Bun.write(
    join(root, "src/authoring.ts"),
    `
    import { ComponentRegistry } from "@takten/scene";
    import { authoring } from "@takten/transform/authoring";
    import { physics3dAuthoring } from "@takten/physics3d/authoring";
    export const registry = new ComponentRegistry({names:{physics3d:["world"]}}).use(authoring, physics3dAuthoring());
    export const navigation3D = [${JSON.stringify(recipe)}];
  `,
  );
  await Bun.write(join(root, recipe.scene), scene(0));
  await Bun.write(join(root, ".takten/documents.ts"), "saved");
  return scene;
}

test("closing a snapshot drains its bake and leaves the shared key available", async () => {
  await using folder = await temporaryFolder("takten-cancel-bake-");
  await writeTerrainProject(folder.path);
  const inputs = { name: "preview", files: [recipe.scene, import.meta.path] };
  const scope = Scope.makeUnsafe();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const events: string[] = [];
  try {
    const { host } = await Effect.runPromise(
      captureBuildInputs(folder.path).pipe(Scope.provide(scope)),
    );
    const { root } = await Effect.runPromise(host.project.current);
    await Effect.runPromise(
      Scope.addFinalizer(
        scope,
        Effect.sync(() => events.push("release")),
      ),
    );
    const pending = cachedBake(root, inputs, async () => {
      started.resolve();
      await resume.promise;
      const data = await Bun.file(join(root, recipe.scene)).bytes();
      events.push("read");
      return { data };
    });
    await Promise.race([started.promise, pending]);
    const closing = Effect.runPromise(Scope.close(scope, Exit.void));
    resume.resolve();
    await expect(pending).rejects.toThrow();
    await closing;
    expect(events).toEqual(["read", "release"]);
    const saved = await cachedBake(folder.path, inputs, () => ({ data: Uint8Array.of(42) }));
    expect(saved.hit).toBeFalse();
  } finally {
    resume.resolve();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("staged Play bakes in the explicit owner and refuses a non-project cache root", async () => {
  await using owner = await temporaryFolder("takten-owner-");
  await using stage = await temporaryFolder("takten-stage-");
  const scene = await writeTerrainProject(stage.path);
  await writeTerrainProject(owner.path);
  await Bun.write(join(stage.path, recipe.scene), scene(4));
  const play = (bakeRoot: string) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* openPlayHost(stage.path, { bakeRoot });
          return (yield* host.build.generate()).navigation3D;
        }),
      ),
    );
  const maps = await play(owner.path);
  const registry = new ComponentRegistry({ names: { physics3d: ["world"] } }).use(
    transforms,
    physics3dAuthoring(),
  );
  const documents = new Map([[recipe.scene, parseDocument(scene(4), recipe.scene, registry)]]);
  const hits: boolean[] = [];
  const cached = await cachedDocumentMaps3D(owner.path, [recipe], documents, registry, (_, hit) =>
    hits.push(hit),
  );
  expect(hits).toEqual([true]);
  expect(cached).toEqual(maps!);
  expect(await Bun.file(join(owner.path, ".takten/documents.ts")).text()).toBe("saved");
  expect(await readdir(join(stage.path, ".takten"))).not.toContain("cache");
  await expect(play(join(owner.path, "src"))).rejects.toThrow(/takten\.json/);
});

test("server and isolated client builds populate the owning project's map cache without publishing drafts", async () => {
  await using folder = await temporaryFolder("takten-build-maps-");
  const root = folder.path;
  const scene = await writeTerrainProject(root);
  const project = await loadProject(root);
  const saved = savedBuildInputs(project);
  const server = await compileServerDocuments(project, new Map());
  const draft = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const view = yield* captureBuildInputs(
          root,
          Effect.succeed({
            source: "session" as const,
            revision: "draft",
            files: { [recipe.scene]: scene(2) },
            deleted: [],
          }),
        );
        yield* view.host.project.refresh(new Set(["takten.json"]));
        const build = yield* view.host.service(BuildServiceKey);
        return (yield* build.generate()).navigation3D;
      }),
    ),
  );
  expect(draft).not.toEqual(server.navigation3D);
  const registry = new ComponentRegistry({ names: { physics3d: ["world"] } }).use(
    transforms,
    physics3dAuthoring(),
  );
  const hits: boolean[] = [];
  for (const [x, expected] of [
    [0, server.navigation3D],
    [2, draft],
  ] as const) {
    const documents = new Map([[recipe.scene, parseDocument(scene(x), recipe.scene, registry)]]);
    const maps = await cachedDocumentMaps3D(root, [recipe], documents, registry, (_, hit) =>
      hits.push(hit),
    );
    expect(maps).toEqual(expected!);
  }
  expect(hits).toEqual([true, true]);
  saved.verify();
  expect(await Bun.file(join(root, ".takten/documents.ts")).text()).toBe("saved");
});
