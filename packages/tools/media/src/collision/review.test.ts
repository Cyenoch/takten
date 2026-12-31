import { expect, test } from "bun:test";
import { join } from "node:path";
import { loadAuthoring, openReplay, runHeadless } from "@takten/build";
import { serveSession } from "@takten/session";
import { Effect } from "effect";
import sharp from "sharp";
import { testProjects, type TestMediaProject } from "../../tests/project";
import { modelTools, runModelTool } from "../models/tools";

const project = testProjects();
const prefab = "prefabs/frame.prefab";
const scene = "scenes/main.scene";
const destination = { file: prefab, body: "frame" };
const left = "left.collision.json";
const right = "right.collision.json";
const recipes = [
  { file: right, destination },
  { file: left, destination },
];
const actor = "user:artist";
const transform = (x: number) => [1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0];
const proxy = "column.voxel";
const otherProxy = "brace.voxel";
const column = (name: string, x: number, source: string) =>
  JSON.stringify({ kind: "hull", name, source, transform: transform(x) });

function collisionTools(context: TestMediaProject) {
  const { host, root } = context;
  const run = async (action: "inspect" | "preview" | "accept", args: object) => {
    const tool = modelTools.find((tool) => tool.name === "collision." + action)!;
    return (await Effect.runPromise(runModelTool(host, tool, args))).result;
  };
  const accept = (review: Record<string, unknown>, input: object = { recipes }) =>
    run("accept", {
      ...input,
      expectedRevision: review.revision,
      expectedCandidateHash: review.candidateHash,
    });
  const disk = (file: string) => Bun.file(join(root, file));
  return { ...context, run, accept, disk };
}

async function frame(name: string) {
  const bytes = await Bun.file(new URL("../../tests/fixtures/head.voxel", import.meta.url)).bytes();
  const context = await project(
    name,
    { use: "@takten/media/collision" },
    {
      "src/main.ts": `import { createApp } from "@takten/core";
import { transformPlugin } from "@takten/transform";
import { physics3dPlugin, geometryCatalog3D } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { baked } from "@project/collision";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options)
  .use(transformPlugin)
  .use(physics3dPlugin({ geometry: geometryCatalog3D(baked), backend: rapierPhysics3d() })));`,
      "src/authoring.ts": `import { baked } from "@project/collision";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { geometryCatalog3D } from "@takten/physics3d";
export const registry = new ComponentRegistry({ names: { physics3d: ["world"] } })
  .use(transform, physics3dAuthoring(geometryCatalog3D(baked)));`,
      [scene]: JSON.stringify({
        entities: {
          a: { prefab: "prefabs/frame" },
          b: { prefab: "prefabs/frame", overrides: { frame: { Transform3D: { x: 10 } } } },
        },
      }),
      [prefab]: JSON.stringify({
        root: "frame",
        entities: {
          frame: { Transform3D: {}, RigidBody3D: { type: "fixed" } },
          marker: { parent: "frame", Transform3D: { x: 4 } },
        },
      }),
      [left]: column("left", -1, proxy),
      [right]: column("right", 1, otherProxy),
      [proxy]: bytes,
      [otherProxy]: bytes,
    },
  );
  return collisionTools(context);
}

async function checkRay(ctx: Awaited<ReturnType<typeof frame>>, distances: number[]) {
  const { recording } = await Effect.runPromise(runHeadless(ctx.host, { steps: 1, record: true }));
  const { play } = await Effect.runPromise(openReplay(ctx.host, recording!));
  const result = await Effect.runPromise(
    play({
      offset: 0,
      query: {
        op: "physics3d.inspect",
        step: 1,
        query: {
          kind: "ray",
          origin: { x: -4, y: 0.25, z: 0 },
          direction: { x: 1, y: 0, z: 0 },
          distance: 20,
        },
      },
    }),
  );
  expect(result.verdict).toBe("verified");
  expect(result.inspection?.rows).toMatchObject(
    distances.map((distance) => ({ distance: expect.closeTo(distance, 4) })),
  );
}

test("joint review preserves both children, nested overrides and unrelated siblings in one prefab", async () => {
  const ctx = await frame("joint-review");
  const { run, accept, disk } = ctx;
  const original = await disk(prefab).text();
  const initial = await run("preview", { recipes, topic: "uses" });
  expect(initial).toMatchObject({
    changes: 3,
    uses: 6,
    totals: { parts: 2, vertices: 16, triangles: 24, bytes: 192 },
    recipes: [
      { file: left, destination, uses: 3, issues: [] },
      { file: right, destination, uses: 3, issues: [] },
    ],
  });
  expect(initial.items).toEqual(
    ["left", "right"].flatMap((name) =>
      [prefab + "#", scene + "#a/", scene + "#b/"].map((prefix) =>
        expect.objectContaining({
          file: name + ".collision.json",
          id: prefix + "collision-" + name,
        }),
      ),
    ),
  );
  expect(await disk(prefab).text()).toBe(original);
  expect(await accept(initial, { recipes: recipes.toReversed() })).toMatchObject({
    changed: [left, prefab, right],
  });
  const originalCatalog = (await ctx.generate()).geometry3D!;
  await checkRay(ctx, [2.7, 4.7, 12.7, 14.7]);
  const authoring = await loadAuthoring(ctx.project);
  const live = await Effect.runPromise(serveSession(ctx.host, { authoring, port: 0 }));
  let accepted: string;
  try {
    const { documents } = live;
    const { session } = documents;
    await documents.run(
      "component.set",
      {
        file: scene,
        entity: "a/collision-left",
        component: "Collider3D",
        fields: { friction: 0.77 },
      },
      actor,
    );
    for (const [file, x] of [
      [left, -2],
      [right, 2],
    ] as const)
      await documents.run("data.set", { file, path: ["transform"], value: transform(x) }, actor);
    const changes = { recipes: [{ file: left }, { file: right }] };
    const before = session.history.length;
    const old = session.data;
    const review = await run("preview", changes);
    expect(review).toMatchObject({
      changes: 2,
      uses: 6,
      totals: initial.totals,
      issues: [],
      items: [
        { name: "left", kind: "hull" },
        { name: "right", kind: "hull" },
      ],
    });
    expect(session.history).toHaveLength(before);
    const attempts = await Promise.allSettled([
      accept(review, changes),
      accept(review, { recipes: changes.recipes.toReversed() }),
    ]);
    expect(attempts).toContainEqual({
      status: "fulfilled",
      value: expect.objectContaining({ changed: [left, right] }),
    });
    expect(attempts).toContainEqual({
      status: "rejected",
      reason: expect.objectContaining({
        problems: [expect.objectContaining({ code: "CONFLICT" })],
      }),
    });
    const resolved = session.resolve(scene);
    expect(resolved.diagnostics).toEqual([]);
    expect(resolved.entities.get("a/collision-left")?.components.Collider3D).toMatchObject({
      friction: 0.77,
      geometry: "left",
    });
    expect(resolved.entities.get("b/collision-right")?.components.Collider3D?.geometry).toBe(
      "right",
    );
    expect(resolved.entities.get("b/marker")?.components.Transform3D?.x).toBe(4);
    expect(session.history).toHaveLength(before + 1);
    const source = session.history[before]!.source;
    const fingerprints = (review.recipes as { fingerprint: string }[]).map(
      (item) => item.fingerprint,
    );
    accepted = fingerprints.join(".");
    expect(session.registry.geometry3D?.fingerprint).toBe(accepted);
    expect(accepted).not.toBe(originalCatalog.fingerprint);
    await documents.undo(source);
    expect(session.data).toEqual(old);
    expect(session.registry.geometry3D?.fingerprint).toBe(originalCatalog.fingerprint);
    await documents.redo(source);
    expect(session.registry.geometry3D?.fingerprint).toBe(accepted);
    const repeated = await run("preview", changes);
    expect(repeated.changes).toBe(0);
    expect(await accept(repeated, changes)).toMatchObject({ changed: [] });
    expect(session.history).toHaveLength(before + 1);
    await documents.save();
  } finally {
    await Effect.runPromise(live.stop());
  }
  expect((await ctx.generate()).geometry3D?.fingerprint).toBe(accepted);
  await checkRay(ctx, [1.7, 5.7, 11.7, 15.7]);
}, 15000);

test("two placements claiming the same child fail together even before its first write", async () => {
  const { run, accept, disk } = await frame("contested");
  const input = {
    recipes: [
      { file: left, destination, remap: { left: "collision-right" } },
      { file: right, destination },
    ],
  };
  const contents = () => Promise.all([left, right, prefab].map((file) => disk(file).text()));
  const original = await contents();
  const review = await run("preview", input);
  expect(review.changes).toBe(0);
  const issue = expect.stringMatching(
    /left\.collision\.json.*right\.collision\.json.*frame\.prefab#collision-right/,
  );
  expect(review.recipes).toMatchObject([{ issues: [issue] }, { issues: [issue] }]);
  await expect(accept(review, input)).rejects.toThrow("collision-right");
  expect(await contents()).toEqual(original);
});

test("an orphaned override and a changed proxy block the entire reviewed set", async () => {
  const ctx = await frame("remap-review");
  const { run, accept, disk } = ctx;
  await Bun.write(
    disk(left),
    JSON.stringify({
      kind: "decompose",
      requestedParts: 1,
      name: "left",
      source: proxy,
    }),
  );
  await accept(await run("preview", { recipes }));
  await ctx.generate();
  const child = (await disk(left).json()).placement.children[0].id;
  const authoring = await loadAuthoring(ctx.project);
  const live = await Effect.runPromise(serveSession(ctx.host, { authoring, port: 0 }));
  try {
    const { documents } = live;
    const { session } = documents;
    await documents.run(
      "component.set",
      {
        file: scene,
        entity: "a/" + child,
        component: "Collider3D",
        fields: { friction: 0.77 },
      },
      actor,
    );
    await documents.run(
      "data.set",
      { file: left, path: ["transform"], value: transform(1) },
      actor,
    );
    await documents.run(
      "data.set",
      { file: right, path: ["transform"], value: transform(2) },
      actor,
    );
    const before = {
      documents: session.documents,
      data: session.data,
      history: session.history.length,
    };
    const unchanged = () => {
      expect(session.history).toHaveLength(before.history);
      expect(session.data).toBe(before.data);
      expect(session.documents).toBe(before.documents);
    };
    const blocked = await run("preview", { recipes });
    expect(blocked).toMatchObject({
      changes: 0,
      recipes: [
        {
          file: left,
          issues: [expect.stringContaining(scene + "#/entities/a/overrides/" + child)],
        },
        { file: right, issues: [] },
      ],
    });
    await expect(accept(blocked)).rejects.toThrow(child);
    unchanged();
    const [{ name }] = blocked.items as [{ name: string }];
    const corrected = { recipes: [{ file: left, remap: { [name]: child } }, { file: right }] };
    const review = await run("preview", corrected);
    expect(review).toMatchObject({ issues: [], changes: 3, uses: 6 });
    await expect(accept(review)).rejects.toThrow(/plan changed/);
    unchanged();
    const updated = await disk(otherProxy).json();
    updated.cellSize = 0.06;
    await Bun.write(disk(otherProxy), JSON.stringify(updated));
    await expect(accept(review, corrected)).rejects.toMatchObject({
      problems: [
        expect.objectContaining({
          code: "CONFLICT",
          message: expect.stringContaining(right + " (" + otherProxy + ")"),
        }),
      ],
    });
    unchanged();
    const fresh = await run("preview", corrected);
    expect(fresh.candidateHash).not.toBe(review.candidateHash);
    await accept(fresh, corrected);
    expect(session.history).toHaveLength(before.history + 1);
    const source = session.history[before.history]!.source;
    const refreshed = session.registry.geometry3D?.fingerprint;
    await documents.undo(source);
    expect(session.documents).toEqual(before.documents);
    expect(session.data).toEqual(before.data);
    await documents.redo(source);
    expect(session.registry.geometry3D?.fingerprint).toBe(refreshed);
    expect(session.resolve(scene).entities.get("a/" + child)?.components.Collider3D).toMatchObject({
      geometry: name,
      friction: 0.77,
    });
  } finally {
    await Effect.runPromise(live.stop());
  }
}, 15000);

test("a rejected recipe, duplicate or oversized selection cannot publish a partial result", async () => {
  const { run, accept, disk } = await frame("review-limits");
  const original = await disk(prefab).text();
  const input = await disk(right).json();
  input.limits = { vertices: 7 };
  await Bun.write(disk(right), JSON.stringify(input));
  const report = await run("preview", { recipes });
  const issue = right + ": right vertices: 8 exceeds limit 7";
  expect(report).toMatchObject({
    changes: 0,
    issues: [issue],
    totals: { vertices: 16 },
    recipes: [{ issues: [] }, { issues: [issue], limits: { vertices: 7 } }],
  });
  await expect(accept(report)).rejects.toThrow(issue);
  await expect(
    run("preview", { recipes: [{ file: left }, { file: left, destination }] }),
  ).rejects.toThrow(left);
  await expect(run("preview", { file: left, recipes })).rejects.toThrow();
  await expect(run("preview", { recipes: [] })).rejects.toThrow();
  await expect(
    run("preview", {
      recipes: Array.from({ length: 17 }, (_, i) => ({ file: i + ".collision.json" })),
    }),
  ).rejects.toThrow(/16/);
  await expect(run("preview", { recipes, focus: "unknown.collision.json" })).rejects.toThrow(
    "unknown",
  );
  input.limits = { vertices: 8 };
  await Bun.write(disk(right), JSON.stringify(input));
  const onlyRight = await run("inspect", { recipes, topic: "geometry", part: "right", limit: 1 });
  expect(onlyRight).toMatchObject({
    complete: true,
    coverage: { total: 1 },
    items: [{ file: right, id: "right", offset: 0 }],
  });
  expect(await disk(prefab).text()).toBe(original);
  for (const path of [left, right]) expect((await disk(path).json()).placement).toBeUndefined();
}, 15000);

test("a saved placement supplies the authoring catalog while its proxy is being repaired", async () => {
  const { run, accept, disk, generate } = await frame("selected-recipes");
  await accept(await run("preview", { recipes }));
  const single = await run("preview", { file: left });
  const group = await run("preview", { recipes: [{ file: left }] });
  expect(group.candidateHash).toBe(single.candidateHash);
  const before = await disk(prefab).text();
  await Bun.write(disk(otherProxy), "{}");
  await expect(accept(await run("preview", { file: left }), { file: left })).resolves.toMatchObject(
    { changed: [] },
  );
  await expect(accept(group, { recipes: [{ file: left }] })).rejects.toMatchObject({
    problems: [expect.objectContaining({ code: "CONFLICT" })],
  });
  await expect(run("preview", { recipes })).rejects.toThrow(otherProxy);
  await expect(generate()).rejects.toThrow(otherProxy);
  expect(await disk(prefab).text()).toBe(before);
}, 15000);

test("bounded geometry pages reconstruct the accepted mesh and a shared proxy respects each budget", async () => {
  const { run, accept, disk } = await frame("paged-parts");
  const ops = Array.from({ length: 100 }, (_, i) => {
    const x = (i % 10) * 2;
    const z = Math.floor(i / 10) * 2;
    return {
      id: "box" + i,
      action: "add",
      color: "stone",
      shape: { kind: "box", min: [x, 0, z], max: [x + 1, 1, z + 1] },
    };
  });
  await Bun.write(
    disk(proxy),
    JSON.stringify({
      version: 1,
      size: [20, 1, 20],
      cellSize: 0.05,
      pivot: [10, 0, 10],
      palette: { stone: "#abcdff" },
      order: ["grid"],
      parts: { grid: { ops } },
    }),
  );
  await Bun.write(disk(left), JSON.stringify({ kind: "trimesh", name: "left", source: proxy }));
  await Bun.write(disk(right), column("right", 1, proxy));
  const query = { recipes, topic: "geometry", focus: left, part: "left", limit: 100 };
  const first = await run("inspect", query);
  expect(first.complete).toBeFalse();
  const mesh = { vertices: [] as number[], indices: [] as number[] };
  let page = first;
  for (;;) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(64 * 1024);
    const rows = page.items as {
      file: string;
      offset: number;
      vertices: number[];
      indices: number[];
    }[];
    for (const row of rows) {
      expect(row.file).toBe(left);
      expect(row.offset).toBe(Math.max(mesh.vertices.length, mesh.indices.length));
      mesh.vertices.push(...row.vertices);
      mesh.indices.push(...row.indices);
    }
    if (page.complete) break;
    page = await run("inspect", { ...query, cursor: page.nextCursor });
    expect(page.candidateHash).toBe(first.candidateHash);
  }
  await accept(first);
  expect((await disk(left).json()).placement.children[0].geometry).toMatchObject(mesh);
  const current = await disk(right).json();
  current.limits = { sourceBytes: (await disk(proxy).bytes()).byteLength - 1 };
  await Bun.write(disk(right), JSON.stringify(current));
  await expect(run("preview", { recipes })).rejects.toThrow(/right\.collision\.json.*sourceBytes/);
}, 15000);

test("a placed mask keeps its child when a single pivot review moves the polygon", async () => {
  const file = "wall.collision.json";
  const source = "wall.png";
  const image = await sharp({
    create: { width: 3, height: 2, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const ctx = collisionTools(
    await project(
      "pivot-review",
      { use: "@takten/media/collision" },
      {
        "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { authoring as physics } from "@takten/physics2d/authoring";
export const registry = new ComponentRegistry({ names: { physics: ["world"] } })
  .use(transform, physics);`,
        [source]: image,
        [file]: JSON.stringify({
          kind: "mask",
          name: "wall",
          source,
          threshold: 120,
          pivot: [0, 0],
          unitsPerPixel: 2,
        }),
        [scene]: JSON.stringify({ entities: { wall: { Transform2D: {} } } }),
      },
    ),
  );
  const { run, accept, disk } = ctx;
  const input = { file, destination: { file: scene, body: "wall" } };
  await accept(await run("preview", input), input);
  await ctx.generate();
  const child = (await disk(file).json()).placement.children[0];
  const authoring = await loadAuthoring(ctx.project);
  const live = await Effect.runPromise(serveSession(ctx.host, { authoring, port: 0 }));
  try {
    const { documents } = live;
    const { session } = documents;
    const old = { documents: session.documents, data: session.data };
    await expect(run("preview", { recipes: [{ file }] })).rejects.toThrow(/planar mask/);
    const moved = { file, pivot: [0.5, 1] };
    const review = await run("preview", moved);
    expect(review).toMatchObject({
      area: 6,
      holes: 0,
      uses: 1,
      pivot: moved.pivot,
      threshold: 120,
      changes: 3,
      items: [{ kind: "polygon", min: [-1, -2], max: [5, 2] }],
    });
    await accept(review, moved);
    expect(session.history).toHaveLength(1);
    expect(session.data.get(file)).toMatchObject({
      pivot: moved.pivot,
      placement: { children: [{ id: child.id, key: child.key }] },
    });
    expect(
      session.resolve(scene).entities.get(child.id)?.components.Collider2D?.vertices,
    ).not.toEqual(child.fields.vertices);
    const actor = session.history[0]!.source;
    await documents.undo(actor);
    expect(session.data).toEqual(old.data);
    expect(session.documents).toEqual(old.documents);
    await documents.redo(actor);
    expect(await run("preview", { file })).toMatchObject({ changes: 0, pivot: moved.pivot });
  } finally {
    await Effect.runPromise(live.stop());
  }
}, 15000);
