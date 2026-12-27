import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";

import { cliIn, configure, connectAgent, SCENE } from "./testbed";

setDefaultTimeout(60_000);
let temp: string;
let project: string;
const { engine, newProject } = cliIn(() => temp);

beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-mixed-"));
  project = await newProject("gallery");
  await configure(project, {
    viewSize: { width: 320, height: 180 },
    targets: { web: { fit: "contain" } },
    plugins: [{ use: "@takten/media/models" }],
  });
  await Bun.write(
    join(project, "assets/Fox.glb"),
    Bun.file(join(import.meta.dir, "../../media/tests/fixtures/Fox.glb")),
  );
  const authoring = join(project, "src/authoring.ts");
  await Bun.write(
    authoring,
    `import { authoring as graphics } from "@takten/graphics3d/authoring";
import { authoring as render } from "@takten/render/authoring";
import { authoring as camera } from "@takten/camera/authoring";
${await Bun.file(authoring).text()}
registry.use(camera, graphics, render);
`,
  );
  const main = join(project, "src/main.ts");
  await Bun.write(
    main,
    `import { graphics3D } from "@takten/graphics3d";
import { cameraPlugin } from "@takten/camera";
${(await Bun.file(main).text()).replace(".use(spritePlugin)", ".use(spritePlugin).use(cameraPlugin).use(graphics3D())")}
`,
  );
  await Bun.write(
    join(project, "prefabs/crate.prefab"),
    JSON.stringify({
      root: "crate",
      entities: {
        crate: {
          Transform3D: { x: 1 },
          Primitive3D: {},
          Surface3D: { kind: "basic", color: "#ff2200" },
        },
      },
    }),
  );
  await Bun.write(
    join(project, SCENE),
    JSON.stringify({
      entities: {
        player: { Transform2D: { x: 110, y: 70 }, Sprite: { texture: "player.png", layer: "ui" } },
        lens: {
          Transform3D: {},
          Camera3D: { layerMask: "world", near: 1, far: 20, viewportWidth: 0.75 },
        },
        side: {
          Transform3D: {},
          Camera3D: { order: 1, projection: "orthographic", viewportX: 0.75, viewportWidth: 0.25 },
        },
        focus: { Transform3D: { x: -4, z: -5 } },
        portrait: {
          Transform3D: {},
          Camera3D: {},
          CameraRig3D: { subject: "focus" },
          RenderTarget2D: { texture: "target:portrait", width: 64, height: 64, everyFrames: 0 },
        },
        parent: { Transform3D: { x: -2, z: -5, scaleX: 2, qz: 1, qw: 0 } },
        box: { parent: "parent", prefab: "prefabs/crate" },
        crossing: { Transform3D: { z: -0.75 }, Primitive3D: {} },
        masked: {
          Transform3D: { z: -5, scaleX: 0.005, scaleY: 0.005, scaleZ: 0.005 },
          Model3D: { source: "Fox.glb", layer: "ui" },
        },
        distant: { Transform3D: { z: -25 }, Primitive3D: {} },
        unknown: {
          Transform3D: { z: -3, scaleX: 0.005, scaleY: 0.005, scaleZ: 0.005 },
          Model3D: { source: "Fox.glb" },
          ModelAnimation3D: { clip: "Run" },
        },
      },
    }),
  );
});
afterAll(() => rm(temp, { recursive: true, force: true }));

test("mixed bounds and frustum queries agree across CLI and MCP", async () => {
  const { client, json } = await connectAgent(project);
  try {
    const bounds = await engine(
      "query",
      "scene.bounds",
      project,
      "--ids",
      "box/crate,player,unknown",
    );
    expect(bounds.stderr).toBe("");
    const result = JSON.parse(bounds.stdout).result;
    expect(result.sceneBounds3D).toEqual({
      minX: -5,
      maxX: -3,
      minY: -0.5,
      maxY: 0.5,
      minZ: -5.5,
      maxZ: -4.5,
    });
    expect(result.sceneBounds.minX).toBeGreaterThan(0);
    expect(result.entities[2]).toMatchObject({ id: "unknown", bounds3D: null });
    expect(await json("scene.bounds", { ids: ["box/crate", "player", "unknown"] })).toEqual(result);
    const cli = await engine(
      "query",
      "camera.visible_entities",
      project,
      "--camera",
      "lens",
      "--limit",
      "2",
    );
    expect(cli.stderr).toBe("");
    const visible = JSON.parse(cli.stdout).result;
    expect(visible.entities).toMatchObject([
      { id: "box/crate", evidence: "frustum-candidate" },
      { id: "crossing", evidence: "frustum-candidate", projection: { kind: "clipped" } },
    ]);
    expect(visible.total).toBe(3);
    expect(await json("camera.visible_entities", { camera: "lens", limit: 2 })).toEqual(visible);
    const next = await json("camera.visible_entities", {
      cursor: visible.nextCursor,
      expectedRevision: visible.revision,
    });
    expect(next.entities).toMatchObject([
      { id: "unknown", evidence: "unknown-bounds", projection: { x: 120, y: 90 } },
    ]);
    const side = await json("camera.visible_entities", { camera: "side" });
    expect(side).toMatchObject({
      projection: { kind: "orthographic" },
      viewport: { x: 240, width: 80 },
    });
    expect(side.entities.map((row: { id: string }) => row.id)).not.toContain("box/crate");
    const portrait = await json("camera.visible_entities", { camera: "portrait" });
    expect(portrait.viewport).toEqual({ x: 0, y: 0, width: 64, height: 64 });
    const all = await json("camera.visible_entities", { includeInvisible: true, fields: ["id"] });
    expect(all.entities).toEqual(
      ["box/crate", "crossing", "masked", "unknown"].map((id) => ({ id })),
    );
  } finally {
    await client.close();
  }
});

test("live spatial queries and pictures identify the selected mixed frame", async () => {
  const { client, json } = await connectAgent(project);
  try {
    const { run, revision } = await json("run_start", { width: 320, height: 180, seed: 12 });
    const initial = await json("camera.visible_entities", {
      run,
      camera: "lens",
      pickX: 11,
      pickY: 90,
    });
    expect(initial.surface).toMatchObject({ kind: "hit", world: "game", id: "box/crate" });
    const portrait = await json("camera.visible_entities", {
      run,
      camera: "portrait",
      pickX: 32,
      pickY: 32,
    });
    expect(portrait.surface).toMatchObject({ kind: "hit", id: "box/crate" });
    expect(portrait.entities).toContainEqual(
      expect.objectContaining({
        id: "box/crate",
        projection: { kind: "visible", x: 32, y: 32, depth: 5 },
      }),
    );
    const state = await json("run_frames", { run, frames: 2 });
    const bounds = await json("scene.bounds", {
      run,
      ids: ["box/crate"],
      fields: ["id", "bounds3D"],
    });
    expect(bounds).toMatchObject({
      revision,
      entities: [{ id: "box/crate", bounds3D: { minX: -5, maxX: -3 } }],
    });
    const visible = await json("camera.visible_entities", {
      run,
      camera: "lens",
      fields: ["id"],
      pickX: 11,
      pickY: 90,
    });
    expect(visible.entities).toEqual(["box/crate", "crossing", "unknown"].map((id) => ({ id })));
    expect(visible.surface).toMatchObject({ kind: "hit", world: "game", id: "box/crate" });
    const live = await engine(
      "query",
      "camera.visible_entities",
      project,
      "--camera",
      "lens",
      "--step",
      "2",
      "--seed",
      "12",
      "--fields",
      "id",
      "--pick-x",
      "11",
      "--pick-y",
      "90",
      "--expected-revision",
      revision,
    );
    expect(live.code, live.stdout + live.stderr).toBe(0);
    expect(JSON.parse(live.stdout).result).toEqual(visible);
    const liveBounds = await engine(
      "query",
      "scene.bounds",
      project,
      "--step",
      "2",
      "--seed",
      "12",
      "--ids",
      "box/crate",
      "--fields",
      "id,bounds3D",
    );
    expect(liveBounds.code, liveBounds.stdout + liveBounds.stderr).toBe(0);
    expect(JSON.parse(liveBounds.stdout).result).toEqual(bounds);
    const picture = await client.callTool({ name: "run_picture", arguments: { run } });
    expect(picture.content).toMatchObject([{ type: "image" }, { type: "text" }]);
    expect(picture.structuredContent).toMatchObject({
      revision,
      step: 2,
      hash: state.hash,
      cameras: [
        { target: expect.any(Number) },
        { kind: "3d", world: "game", viewport: { width: 240, height: 180 } },
        { kind: "3d", viewport: { x: 240 } },
      ],
    });
    const out = join(temp, "step-2.png");
    const cli = await engine(
      "screenshot",
      project,
      "--size",
      "480x180",
      "--step",
      "2",
      "--seed",
      "12",
      "--out",
      out,
      "--json",
    );
    expect(cli.code, cli.stdout + cli.stderr).toBe(0);
    const { result } = JSON.parse(cli.stdout);
    expect(picture.structuredContent).toMatchObject({ cameras: result.cameras });
    expect(result.hash).toBe(state.hash);
    const { data: rgb, info } = await sharp(out)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 480, height: 180 });
    const pixel = (x: number, y: number) => [
      ...rgb.subarray((y * info.width + x) * 3, (y * info.width + x + 1) * 3),
    ];
    // The game surface starts at x=80. The left bar stays black and the picked crate stays visible.
    expect(pixel(11, 90)).toEqual([0, 0, 0]);
    expect(pixel(91, 90)[0]).toBeGreaterThan(200);
    expect(pixel(190, 70)).not.toEqual(pixel(190, 6));
    await client.callTool({ name: "run_close", arguments: { run } });
  } finally {
    await client.close();
  }
});

test("rendered range audits report actual view work and shared resources", async () => {
  const result = await engine(
    "audit",
    "render",
    "--project",
    project,
    "--rendered",
    "--steps",
    "0",
    "--frames",
    "2",
    "--json",
  );
  expect(result.code).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.frames.map((frame: { steps: number }) => frame.steps)).toEqual([0, 1]);
  for (const frame of report.frames) {
    expect(frame.evidence).toMatchObject({
      spatial: "measured",
      geometryBytes: "measured",
      textureBytes: "estimated",
      uploadBytes: "measured",
    });
    expect(frame.diagnostic.spatial.geometryBytes).toBeGreaterThan(0);
    const [portrait, main, side] = frame.diagnostic.spatial.views;
    if (frame.steps === 0) {
      expect(portrait.refreshed).toBe(true);
      expect(portrait.draws).toBeGreaterThan(0);
    } else {
      expect(portrait).toMatchObject({ world: "game", refreshed: false, draws: 0, instances: 0 });
    }
    expect(main.draws).toBeGreaterThan(0);
    expect(side.draws).toBeGreaterThan(0);
    expect(frame.cameras[0].camera).toBe(portrait.camera);
  }
  const { client, json } = await connectAgent(project);
  try {
    const mcp = await json("audit_render", { rendered: true, steps: 0, frames: 2 });
    expect(mcp.frames[1].diagnostic.spatial).toEqual(report.frames[1].diagnostic.spatial);
    expect(mcp.frames[1].hash).toBe(report.frames[1].hash);
    expect(mcp.frames[1].diagnostic.stats.uploadBytes).toBe(
      report.frames[1].diagnostic.stats.uploadBytes,
    );
  } finally {
    await client.close();
  }
});

test("check and MCP locate the same invalid clip on an inherited prefab part", async () => {
  const broken = join(temp, "invalid-clip");
  await cp(project, broken, { recursive: true, verbatimSymlinks: true });
  await Bun.write(
    join(broken, "prefabs/actor.prefab"),
    JSON.stringify({
      root: "actor",
      entities: {
        actor: {
          Transform3D: {},
          Model3D: { source: "Fox.glb" },
          ModelAnimation3D: { clip: "Run", clip2: "no-such-clip" },
        },
      },
    }),
  );
  await Bun.write(
    join(broken, SCENE),
    JSON.stringify({ entities: { cub: { prefab: "prefabs/actor" } } }),
  );
  const cli = await engine("check", broken, "--source", "disk", "--json");
  const report = JSON.parse(cli.stdout);
  expect(cli.code).toBe(1);
  const issue = report.problems.find((p: { message: string }) =>
    p.message.includes("no-such-clip"),
  );
  expect(issue, cli.stdout).toBeDefined();
  expect(issue.message).toContain("ModelAnimation3D.clip2");
  expect(issue.message).toContain("Fox.glb");
  expect(issue.message).toContain("actor");
  const { client } = await connectAgent(broken);
  try {
    const check = await client.callTool({ name: "check", arguments: { source: "disk" } });
    expect(check.structuredContent).toMatchObject({ revision: report.result.revision, ok: false });
    expect(check.structuredContent).toMatchObject({ problems: expect.arrayContaining([issue]) });
  } finally {
    await client.close();
  }
});

test("a lost context cannot supply an older image for the requested step", async () => {
  const interrupted = join(temp, "interrupted");
  await cp(project, interrupted, { recursive: true, verbatimSymlinks: true });
  const main = join(interrupted, "src/main.ts");
  await Bun.write(
    main,
    (await Bun.file(main).text()).replace(
      ".use(playerPlugin);",
      `.use(playerPlugin)
    .presentationFrame("lose-context", (app) => (frame) => {
      if (app.stepIndex === 2 && frame.steps === 0) {
        const gl = platform.getCanvas().getContext("webgl2")!;
        gl.getExtension("WEBGL_lose_context")!.loseContext();
      }
    }, Number.MAX_SAFE_INTEGER);`,
    ),
  );
  const out = join(temp, "interrupted.png");
  const cli = await engine(
    "screenshot",
    interrupted,
    "--size",
    "320x180",
    "--step",
    "2",
    "--out",
    out,
    "--json",
  );
  expect(cli.code).toBe(1);
  expect(cli.stdout).toContain("frame unavailable");
  expect(await Bun.file(out).exists()).toBe(false);
});
