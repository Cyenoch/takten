import { expect, test } from "bun:test";
import { join } from "node:path";
import { BuildServiceKey, loadAuthoring } from "@takten/build";
import { Effect } from "effect";
import { temporaryFolder } from "@takten/tools-host";
import { cliIn, configure, connectAgent, openTestTools, SCENE } from "./testbed";

const voxel = "assets/column.voxel";
const proxy = "collision/gangway.glb";
const column = "collision/column.collision.json";
const ramp = "collision/gangway.collision.json";
const prefab = "prefabs/dock.prefab";
const other = "scenes/other.scene";
const destination = { file: prefab, body: "dock" };
const recipes = [
  { file: ramp, destination },
  { file: column, destination },
];

const session = { recipes, source: "session" };
const query = { ...session, topic: "geometry", focus: column, limit: 1 };

async function dock(folder: string, scope: AsyncDisposableStack) {
  const { succeed, engine } = cliIn(() => folder);
  const root = join(folder, "dock");
  const disk = (file: string) => Bun.file(join(root, file));
  await configure(root, {
    plugins: [{ use: "@takten/media/models" }, { use: "@takten/media/collision" }],
  });
  await Bun.write(disk("src/main.ts"), "export const inputs = [];");
  await Bun.write(
    disk("src/authoring.ts"),
    `import { baked } from "@project/collision";
import { ComponentRegistry } from "@takten/scene";
import { authoring } from "@takten/transform/authoring";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { geometryCatalog3D } from "@takten/physics3d";
export const registry = new ComponentRegistry({ names: { physics3d: ["world"] } })
  .use(authoring, physics3dAuthoring(geometryCatalog3D(baked)));`,
  );
  await Bun.write(
    disk(voxel),
    Bun.file(new URL("../../media/tests/fixtures/head.voxel", import.meta.url)),
  );
  await Bun.write(
    disk(proxy),
    Bun.file(new URL("../../media/tests/fixtures/gangway.glb", import.meta.url)),
  );
  await Bun.write(disk(column), JSON.stringify({ source: voxel, kind: "hull", name: "column" }));
  await Bun.write(disk(ramp), JSON.stringify({ source: proxy, kind: "trimesh", name: "gangway" }));
  await Bun.write(
    disk(prefab),
    JSON.stringify({
      root: "dock",
      entities: { dock: { Transform3D: {}, RigidBody3D: { type: "fixed" } } },
    }),
  );
  await Bun.write(disk(SCENE), JSON.stringify({ entities: { one: { prefab: "prefabs/dock" } } }));
  await Bun.write(disk(other), '{"entities":{}}');
  const request = join(folder, "request.json");
  async function invoke(action: string, { source, ...args }: Record<string, unknown>) {
    await Bun.write(request, JSON.stringify(args));
    const flags = source ? ["--source", String(source)] : [];
    return engine("collision", action, request, root, ...flags, "--json");
  }
  async function cli(action: string, args: Record<string, unknown>) {
    const { code, stdout, stderr } = await invoke(action, args);
    if (code !== 0) throw new Error(`collision ${action} exited with ${code}: ${stdout}${stderr}`);
    return JSON.parse(stdout).result;
  }
  const tools = await openTestTools(root);
  scope.defer(tools.dispose);
  const build = await Effect.runPromise(tools.host.service(BuildServiceKey));
  await Effect.runPromise(build.generate());
  const live = await tools.serveLive({ port: 0, authoring: await loadAuthoring(tools.project) });
  scope.defer(live.stop);
  const { documents } = live;
  await documents.run(
    "voxel.edit",
    {
      file: voxel,
      changes: [{ kind: "pivot", pivot: [0, 0, 0] }],
    },
    "user:artist",
  );
  await documents.run(
    "entity.create",
    {
      file: other,
      entity: "unfinished",
      components: {},
    },
    "user:artist",
  );
  const agent = await connectAgent(root);
  scope.defer(() => agent.client.close());
  return { ...agent, cli, invoke, succeed, root, disk, documents };
}

test("CLI and MCP share one collision candidate across disk and live sources", async () => {
  await using temp = await temporaryFolder("takten-collision-");
  await using live = new AsyncDisposableStack();
  const { client, cli, call, json, errors } = await dock(temp.path, live);
  const { tools } = await client.listTools();
  for (const name of ["collision.preview", "collision.inspect", "collision.accept"]) {
    expect(tools.find((tool) => tool.name === name)?.inputSchema).toMatchObject({
      type: "object",
      properties: { file: { type: "string" }, recipes: { type: "array" } },
    });
  }
  const single = { file: column, destination };
  for (const source of ["disk", "session"]) {
    const singleRequest = { ...single, source };
    const one = await cli("preview", singleRequest);
    expect(await json("collision.preview", singleRequest)).toEqual(one);
    const batch = await cli("preview", { recipes, source });
    expect(await json("collision.preview", { recipes: recipes.toReversed(), source })).toEqual(
      batch,
    );
    expect(batch).toMatchObject({
      source,
      revision: one.revision,
      changes: 3,
      uses: 4,
      totals: { parts: 2, vertices: 12, triangles: 14, bytes: 168 },
      recipes: [
        { file: column, fingerprint: one.fingerprint, sourceDigest: one.sourceDigest, uses: 2 },
        { file: ramp, uses: 2 },
      ],
    });
    expect(batch.items[0].min[0]).toBeCloseTo(source === "disk" ? -0.3 : 0);
  }
  const page = await cli("inspect", query);
  expect(page).toEqual(await json("collision.inspect", query));
  expect(page).toMatchObject({ complete: false, items: [{ file: column, id: "source" }] });
  const next = { ...query, cursor: page.nextCursor };
  const second = await json("collision.inspect", next);
  expect(second).toMatchObject({ complete: true, items: [{ file: column, id: "column" }] });
  expect((await call("collision.inspect", { ...next, focus: ramp })).failed).toBeTrue();
  expect(errors).toEqual([]);
}, 30000);

test("CLI and MCP reject a stale proxy and save only the refreshed collision set", async () => {
  await using temp = await temporaryFolder("takten-collision-");
  await using live = new AsyncDisposableStack();
  const { cli, invoke, succeed, root, disk, documents, call, json, errors } = await dock(
    temp.path,
    live,
  );
  const page = await json("collision.inspect", query);
  const next = { ...query, cursor: page.nextCursor };
  const second = await json("collision.inspect", next);
  const accept = {
    ...session,
    expectedRevision: page.revision,
    expectedCandidateHash: page.candidateHash,
  };
  const bytes = Buffer.from(await disk(proxy).bytes());
  const node = bytes.indexOf("Ramp");
  expect(node).toBeGreaterThan(0);
  bytes.write("Deck", node);
  await Bun.write(disk(proxy), bytes);
  const before = documents.session.history.length;
  for (const action of ["inspect", "accept"]) {
    const args = action === "accept" ? accept : next;
    const failed = await call("collision." + action, args);
    expect(failed.failed).toBeTrue();
    expect(JSON.parse(failed.text).code).toBe("CONFLICT");
    const rejected = await invoke(action, args);
    expect(rejected.code).toBe(1);
    const issue = JSON.parse(rejected.stdout).problems[0];
    expect(issue.code).toBe("CONFLICT");
    if (action === "accept") {
      expect(failed.text).toContain(proxy);
      expect(issue.message).toContain(proxy);
    }
  }
  expect(documents.session.history).toHaveLength(before);
  expect((await disk(column).json()).placement).toBeUndefined();
  const review = await cli("preview", session);
  expect(review.candidateHash).not.toBe(page.candidateHash);
  expect(review.recipes[1].fingerprint).toBe(page.recipes[1].fingerprint);
  const result = await json("collision.accept", {
    ...session,
    expectedRevision: review.revision,
    expectedCandidateHash: review.candidateHash,
  });
  expect(result.changed).toEqual([column, ramp, prefab]);
  expect(documents.session.history).toHaveLength(before + 1);
  const again = await json("collision.preview", session);
  expect(again.changes).toBe(0);
  expect(
    (
      await cli("accept", {
        ...session,
        expectedRevision: again.revision,
        expectedCandidateHash: again.candidateHash,
      })
    ).changed,
  ).toEqual([]);
  expect(documents.session.history).toHaveLength(before + 1);
  const listing = await json("list", { source: "session" });
  const files = [voxel, ...result.changed];
  const saved = await json("save", {
    files,
    expectedRevision: listing.revision,
    contributors: Object.fromEntries(files.map((file) => [file, listing.contributors[file]])),
  });
  expect(saved.unsaved).toEqual([other]);
  expect((await disk(other).json()).entities).toEqual({});
  expect((await disk(column).json()).placement.children[0].geometry.vertices).toEqual(
    second.items[0].vertices,
  );
  expect((await disk(ramp).json()).placement.fingerprint).toEqual(review.recipes[1].fingerprint);
  await live.disposeAsync();
  expect(errors).toEqual([]);
  await succeed("types", root);
  expect(await cli("preview", { recipes: [{ file: column }, { file: ramp }] })).toMatchObject({
    source: "disk",
    changes: 0,
    uses: 4,
    issues: [],
  });
}, 30000);
