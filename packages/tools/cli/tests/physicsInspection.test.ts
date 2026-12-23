import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordingFromBytes, recordingToBytes } from "@takten/replay";
import { cliIn, connectAgent, SCENE } from "./testbed";

setDefaultTimeout(60_000);
let temp: string;
let project: string;
const { engine, succeed, newProject } = cliIn(() => temp);
const tool = "physics3d.inspect";
const file = "test.replay";
const origin = { x: 0, y: 5, z: 0 };
const direction = { x: 0, y: -2, z: 0 };
const ray = {
  kind: "ray",
  origin,
  direction,
  distance: 10,
  filter: { sensors: false, layers: 1, mask: 1 },
};
const scene = {
  entities: {
    west: { prefab: "prefabs/door" },
    east: {
      prefab: "prefabs/door",
      overrides: { frame: { Transform3D: { x: 10 } }, panel: { Transform3D: { x: 11 } } },
    },
    floor: {
      Transform3D: { y: -0.5 },
      RigidBody3D: { type: "fixed" },
      Collider3D: { hx: 2, hz: 2 },
    },
    crate: { Transform3D: { y: 2 }, RigidBody3D: {}, Velocity3D: {}, Collider3D: {} },
    sensor: {
      Transform3D: { y: 2 },
      RigidBody3D: { type: "fixed" },
      Collider3D: { sensor: true, hy: 3 },
    },
    sensor2: {
      Transform3D: { y: 2 },
      RigidBody3D: { type: "fixed" },
      Collider3D: { sensor: true, hy: 2 },
    },
  },
};
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-physics-inspect-"));
  project = await newProject("doors");
  const authoring = join(project, "src/authoring.ts");
  await Bun.write(
    authoring,
    `import { authoring as physics } from "@takten/physics3d/authoring";
${(await Bun.file(authoring).text()).replace("names: { layer:", 'names: { physics3d:["world","player"],layer:')}
registry.use(physics);
`,
  );
  const main = join(project, "src/main.ts");
  await Bun.write(
    main,
    `import { physics3dPlugin, Physics3D } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { sceneEntity } from "@takten/scene/runtime";
${(await Bun.file(main).text())
  .replace(
    ".use(transformPlugin)",
    ".use(transformPlugin).use(physics3dPlugin({backend:rapierPhysics3d()}))",
  )
  .replace(
    'const move = input.vector("move");',
    `const move = input.vector("move");
          if (move.x > 0) app.get(Physics3D).teleport(sceneEntity(app.world, "crate")!, {x:3,y:2,z:0}, "clear");`,
  )}
`,
  );
  await Bun.write(
    join(project, "prefabs/door.prefab"),
    JSON.stringify({
      root: "mount",
      entities: {
        mount: {},
        frame: {
          parent: "mount",
          Transform3D: { x: 5 },
          RigidBody3D: { type: "fixed" },
          Collider3D: {},
        },
        panel: {
          parent: "mount",
          Transform3D: { x: 6 },
          RigidBody3D: { gravityScale: 0 },
          Velocity3D: {},
          Collider3D: { membership: "player" },
        },
        child: { parent: "panel", Collider3D: { sensor: true, x: 0.5 } },
        hinge: {
          parent: "mount",
          Joint3D: { type: "revolute", bx: -1 },
          JointBodyA3D: { target: "frame" },
          JointBodyB3D: { target: "panel" },
        },
      },
    }),
  );
  await Bun.write(join(project, SCENE), JSON.stringify(scene));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

async function cli(...args: string[]) {
  const { code, stdout, stderr } = await engine("query", tool, project, ...args, "--json");
  expect(code, stdout + stderr).toBe(0);
  return JSON.parse(stdout).result;
}

test("resolved prefabs have distinct owners, layer masks, anchors and diagnostics at the checked revision", async () => {
  const { client, json, call } = await connectAgent(project);
  try {
    const document = await cli();
    expect(await json(tool)).toEqual(document);
    expect(document.source).toBe("document");
    expect(document.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "joint",
          id: "west/hinge",
          bodyA: "west/frame",
          bodyB: "west/panel",
          anchorB: { x: 5, y: 0, z: 0 },
        }),
        expect.objectContaining({
          kind: "joint",
          id: "east/hinge",
          bodyA: "east/frame",
          bodyB: "east/panel",
          anchorA: { x: 10, y: 0, z: 0 },
        }),
        expect.objectContaining({
          id: "east/child",
          body: "east/panel",
          pose: expect.objectContaining({ x: 11.5 }),
        }),
        expect.objectContaining({
          id: "west/panel",
          collider: expect.objectContaining({ membership: 2, filter: 3 }),
        }),
      ]),
    );
    const first = await cli("--limit", "1");
    expect((await json(tool, { limit: 1, cursor: first.nextCursor })).rows).toEqual(
      document.rows.slice(1, 2),
    );
    expect(await call(tool, { query: { kind: "pairs" } })).toMatchObject({
      failed: true,
      text: expect.stringContaining("live run"),
    });
    const broken = join(temp, "broken");
    await cp(project, broken, { recursive: true, verbatimSymlinks: true });
    const east = {
      ...scene.entities.east,
      overrides: {
        ...scene.entities.east.overrides,
        hinge: { JointBodyB3D: { target: "east/frame" } },
      },
    };
    await Bun.write(join(broken, SCENE), JSON.stringify({ entities: { ...scene.entities, east } }));
    const checked = JSON.parse((await engine("check", broken, "--json")).stdout);
    const inspected = JSON.parse((await engine("query", tool, broken, "--json")).stdout);
    expect(inspected.ok).toBeFalse();
    expect(inspected.result, JSON.stringify(inspected.problems)).toBeDefined();
    const issue = inspected.result.diagnostics.find((d: { path: string }) =>
      d.path.endsWith("JointBodyB3D/target"),
    );
    expect(issue).toMatchObject({
      file: SCENE,
      path: "/entities/east/overrides/hinge/JointBodyB3D/target",
      message: expect.stringContaining("distinct"),
    });
    expect(checked.result.revision).toBe(inspected.result.revision);
    expect(checked.problems).toContainEqual(
      expect.objectContaining({
        file: issue.file,
        path: issue.path,
        message: issue.message,
        severity: issue.severity,
      }),
    );
    const other = await connectAgent(broken);
    try {
      expect(await other.json(tool)).toEqual(inspected.result);
      expect((await other.call(tool, { limit: 1, cursor: first.nextCursor })).failed).toBeTrue();
    } finally {
      await other.client.close();
    }
  } finally {
    await client.close();
  }
});

test("recorded pages work across isolated CLI and MCP reads at the same boundary", async () => {
  const path = join(project, file);
  await succeed("run", project, "--steps", "50", "--record", path);
  const { client, json, call } = await connectAgent(project);
  try {
    const args = [
      "--recording",
      path,
      "--step",
      "1",
      "--limit",
      "1",
      "--query",
      JSON.stringify(ray),
    ];
    const input = { recording: file, step: 1, limit: 1, query: ray };
    const first = await cli(...args);
    const recording = recordingFromBytes(await Bun.file(path).bytes());
    expect(first.hash).toBe(recording.steps[0]!.hash);
    expect(first).toMatchObject({
      source: "recording",
      step: 1,
      stepIndex: 1,
      total: 2,
      verdict: "verified",
      build: { codeHash: recording.codeHash, contentHash: recording.contentHash },
      baseline: { codeHash: recording.codeHash, contentHash: recording.contentHash },
      observed: { from: 0, through: 1 },
      verified: { through: 1 },
    });
    expect(await json(tool, input)).toEqual(first);
    expect(first.rows[0].distance).toBeCloseTo(2.5, 1);
    expect(first.rows[0].collider).toBeGreaterThan(65535);
    const next = { ...input, cursor: first.nextCursor };
    const second = await json(tool, next);
    const reordered = {
      distance: 10,
      direction,
      origin,
      filter: { mask: 1, layers: 1, sensors: false },
      kind: "ray",
    };
    expect(second).toEqual(await cli(...args, "--cursor", first.nextCursor));
    expect(second.nextCursor).toBeNull();
    expect(second.rows[0].distance).toBeCloseTo(5);
    const { handle } = await json("replay_open", { file });
    const page = await json("replay_query", {
      handle,
      query: { op: tool, step: 1, query: reordered, limit: 1, cursor: first.nextCursor },
    });
    expect(page.rows).toEqual(second.rows);
    for (const change of [
      { step: 2 },
      { query: { ...ray, filter: { sensors: true } } },
      { query: { ...ray, filter: { layers: 2 } } },
    ])
      expect(
        (
          await call("replay_query", {
            handle,
            query: { op: tool, step: 1, query: ray, limit: 1, cursor: first.nextCursor, ...change },
          })
        ).failed,
      ).toBeTrue();
    const recorded = (step: number, kind: string) =>
      json("replay_query", { handle, query: { op: tool, step, query: { kind } } });
    const later = await recorded(50, "shapes");
    const crate = later.rows.find((row: { id: string }) => row.id === "crate");
    expect(crate.pose.y).toBeLessThan(1);
    expect(crate.entity).toBe(first.rows[0].body);
    for (const step of [1, 50]) {
      const stats = await recorded(step, "stats");
      expect(stats.hash).toBe(recording.steps[step - 1]!.hash);
      const [row] = stats.rows;
      expect(row).toMatchObject({
        stepIndex: step,
        bodies: 8,
        joints: 2,
        colliders: 10,
        solverMs: null,
      });
      expect(row.imageBytes).toBeGreaterThan(0);
      expect(row.worldBytes).toBeGreaterThan(row.imageBytes);
      expect(row.capacity).toBeGreaterThan(row.imageBytes);
      expect(row.activePairs).toBe((await recorded(step, "pairs")).physics.total);
    }
    await json("replay_close", { handle });
    await Bun.write(
      path,
      recordingToBytes({ ...recording, codeHash: "different", steps: recording.steps.slice(0, 2) }),
    );
    const shorter = await json(tool, input);
    expect(shorter.hash).toBe(first.hash);
    expect(shorter.baseline.codeHash).toBe("different");
    expect(shorter.build).toEqual(first.build);
    expect(shorter.verified).toBeNull();
    expect(shorter.observed).toEqual(first.observed);
    expect(shorter.artifact).not.toBe(first.artifact);
    expect((await call(tool, next)).failed).toBeTrue();
  } finally {
    await client.close();
  }
});

test("live reads never advance the run and reject contact cursors after restore or replacement", async () => {
  const { client, json, call } = await connectAgent(project);
  try {
    const { run } = await json("run_start");
    const contacts = { run, query: { kind: "pairs" }, limit: 1 };
    expect((await call(tool, contacts)).text).toContain("first physics commit");
    expect((await call(tool, { run, step: 10 })).failed).toBeTrue();
    expect((await call(tool, { run, limit: 101 })).failed).toBeTrue();
    expect((await call(tool, { step: 3601 })).text).toContain("budget");
    const state = await json("run_frames", { run, frames: 2 });
    expect(state.step).toBe(2);
    const first = await json(tool, contacts);
    expect(first.hash).toBe(parseInt(state.hash, 16));
    expect(first.nextCursor).toBeString();
    const next = { ...contacts, cursor: first.nextCursor };
    expect((await json(tool, next)).rows).not.toEqual(first.rows);
    const hit = await json(tool, { run, query: ray });
    const simulated = await cli("--step", "2", "--query", JSON.stringify(ray));
    expect(hit.rows).toEqual(simulated.rows);
    expect(hit.hash).toBe(simulated.hash);
    const shape = { shape: "sphere", radius: 0.25 };
    const sweep = await json(tool, {
      run,
      query: { kind: "sweep", shape, pose: origin, direction, distance: 10 },
    });
    expect(sweep.rows[0].distance).toBeCloseTo(hit.rows[0].distance - 0.25, 3);
    const empty = await json(tool, { run, query: { kind: "overlap", shape, pose: origin } });
    expect(empty).toMatchObject({
      rows: [],
      total: 0,
      hash: first.hash,
      step: 2,
      nextCursor: null,
    });
    await json("run_back", { run, step: 1 });
    await json("run_frames", { run, frames: 1 });
    expect((await call(tool, next)).failed).toBeTrue();
    expect((await json(tool, contacts)).rows).toEqual(first.rows);
    await json("run_back", { run, step: 1 });
    await json("run_frames", { run, frames: 1, keys: { KeyD: true } });
    const changed = await json(tool, contacts);
    expect(changed.hash).not.toBe(first.hash);
    expect(changed.total).toBeLessThan(first.total);
    expect((await call(tool, next)).failed).toBeTrue();
    await call("run_close", { run });
    const replacement = await json("run_start");
    await json("run_frames", { run: replacement.run, frames: 2 });
    expect((await call(tool, { ...next, run: replacement.run })).failed).toBeTrue();
    await call("run_close", { run: replacement.run });
  } finally {
    await client.close();
  }
});

test("a game without Physics3D reports the missing service", async () => {
  const plain = await newProject("plain");
  const result = await engine(
    "query",
    tool,
    plain,
    "--step",
    "1",
    "--query",
    '{"kind":"pairs"}',
    "--json",
  );
  expect(result.code).toBe(1);
  expect(result.stdout + result.stderr).toContain("Physics3D service is not installed");
});
