import { expect, test } from "bun:test";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@takten/tools-host";
import { loadAuthoring, scanAssets } from "@takten/build";
import { cliIn, configure, connectAgent, openTestTools } from "./testbed";

const recipe = {
  actions: [{ id: "cheer", samples: 18, loop: true }],
  headings: [0, 45, 90, 135, 180, 225, 270, 315],
  width: 128,
  height: 96,
  padding: 2,
  camera: "front",
};
const query = { model: "owl.voxel", name: "owl", recipe };
const placement = { file: "scenes/owl.scene", actor: "owl", attachments: ["hat/item"] };

async function openOwl(liveSession = false) {
  const temp = await mkdtemp(join(tmpdir(), "takten-sprites-"));
  const { newProject, succeed } = cliIn(() => temp);
  const root = await newProject("game");
  await configure(root, { plugins: [{ use: "@takten/media/models" }] });
  const authoring = join(root, "src/authoring.ts");
  await Bun.write(
    authoring,
    (await Bun.file(authoring).text()) +
      '\nimport { authoring as animation } from "@takten/animation/authoring";\nimport { authoring as graphics } from "@takten/graphics3d/authoring";\nimport { authoring as camera } from "@takten/camera/authoring";\nregistry.use(camera, graphics, animation);\n',
  );
  for (const [dest, source] of [
    ["assets/owl.voxel", "fixtures/motion/owl.voxel"],
    ["motions/owl.motion3d.json", "fixtures/motion/owl.motion3d.json"],
    ["assets/head.voxel", "../../media/tests/fixtures/head.voxel"],
  ] as const)
    await Bun.write(join(root, dest), Bun.file(join(import.meta.dir, source)));
  await Bun.write(
    join(root, "hat.prefab"),
    JSON.stringify({
      root: "item",
      entities: {
        item: {
          Transform3D: { y: 1 },
          Model3D: { source: "owl.voxel" },
          SocketAttachment3D: { socket: "unused" },
        },
      },
    }),
  );
  const scene = {
    entities: {
      owl: { Transform3D: {}, Model3D: { source: "owl.voxel" } },
      hat: {
        prefab: "hat",
        overrides: {
          item: {
            Model3D: { source: "head.voxel" },
            Transform3D: { y: 0 },
            SocketAttachment3D: { actor: "owl", socket: "head" },
          },
        },
      },
    },
  };
  await Bun.write(join(root, placement.file), JSON.stringify(scene));
  const tools = await openTestTools(root);
  const live = liveSession
    ? await tools.serveLive({ port: 0, authoring: await loadAuthoring(tools.project) })
    : undefined;
  const agent = await connectAgent(root);
  return {
    ...agent,
    root,
    tools,
    live,
    temp,
    succeed,
    scene,
    async json(name: string, input: Record<string, unknown>) {
      const result = await agent.client.callTool({ name, arguments: input });
      if (result.isError) throw new Error(JSON.stringify(result.content));
      return JSON.parse(JSON.stringify(result.structuredContent));
    },
    async [Symbol.asyncDispose]() {
      await agent.client.close();
      await live?.stop();
      await tools.dispose();
      await rm(temp, { recursive: true, force: true });
    },
  };
}

test(
  "the reviewed placement resolves its overridden head and shares one frame across 144 poses",
  { timeout: 30000 },
  async () => {
    await using game = await openOwl();
    const still = await game.json("motion.bake", {
      model: "head.voxel",
      name: "head",
      recipe: { ...recipe, headings: [0], actions: [{ id: "rest", samples: 1, loop: true }] },
    });
    expect(still.contacts).toEqual([]);
    expect(still.frames).toHaveLength(1);
    await Bun.write(
      join(game.root, "assets/Fox.glb"),
      Bun.file(join(import.meta.dir, "../../media/tests/fixtures/Fox.glb")),
    );
    const fox = await game.json("motion.bake", {
      model: "Fox.glb",
      name: "fox",
      recipe: {
        ...recipe,
        actions: [
          { id: "Walk", samples: 8, loop: true },
          { id: "Run", samples: 8, loop: true },
        ],
      },
      start: 63,
      limit: 2,
    });
    expect(fox.frames.map((f: { action: string }) => f.action)).toEqual(["Walk", "Run"]);
    expect(fox.frames[0].digest).not.toBe(fox.frames[1].digest);
    const single = await game.json("motion.bake", query);
    const placed = await game.json("motion.bake", { ...query, placement, limit: 2 });
    expect(single.subject.map((part: { model: string }) => part.model)).toEqual(["owl.voxel"]);
    expect(placed.subject.map((part: { model: string }) => part.model)).toEqual([
      "owl.voxel",
      "head.voxel",
    ]);
    expect(placed.frame.pixelsPerMeter).toBeLessThan(single.frame.pixelsPerMeter);
    expect(placed.coverage).toEqual({ start: 0, end: 2, total: 144 });
    expect(placed.frames[0]).toMatchObject({
      startTick: 0,
      durationTicks: 2000,
      action: "cheer",
      heading: 0,
    });
    expect(placed.frames[1].startTick).toBe(2000);
    const child = {
      Transform3D: { x: 0.5 },
      Model3D: { source: "owl.voxel" },
      SocketAttachment3D: { actor: "owl", socket: "head" },
      ModelAnimation3D: {
        clip: "Cheer",
        clip2: "Watch",
        weight: 0.5,
        playing: false,
        seconds: 0.15,
      },
    };
    await Bun.write(
      join(game.root, placement.file),
      JSON.stringify({
        entities: {
          owl: game.scene.entities.owl,
          child,
          hat: {
            Transform3D: {},
            Model3D: { source: "head.voxel" },
            SocketAttachment3D: { actor: "child", socket: "head" },
          },
        },
      }),
    );
    const nested = await game.json("motion.bake", {
      ...query,
      recipe: { ...recipe, headings: [0] },
      placement: { ...placement, attachments: ["hat", "child"] },
    });
    expect(nested.subject.map((part: { id: string }) => part.id)).toEqual(["owl", "child", "hat"]);
  },
);

test(
  "loop boundaries, terminal holds, guarded publication and shorter replacements",
  { timeout: 30000 },
  async () => {
    await using game = await openOwl();
    const single = { ...query, recipe: { ...recipe, headings: [0] } };
    const preview = await game.json("motion.bake", { ...single, start: 17 });
    expect(preview.frames[0]).toMatchObject({ sample: 17, startTick: 34000, durationTicks: 2000 });
    expect(preview.nextCursor).toBeUndefined();
    const held = await game.json("motion.bake", {
      ...single,
      recipe: {
        ...single.recipe,
        actions: [{ id: "cheer", samples: 4, loop: false, terminalHold: 0.1 }],
      },
      start: 3,
    });
    expect(held.frames[0]).toMatchObject({
      sample: 3,
      time: 0.6,
      startTick: 36000,
      durationTicks: 6000,
    });
    const collapsed = await game.call("motion.bake", {
      ...single,
      recipe: { ...single.recipe, stepRate: 0.001 },
    });
    expect(collapsed.text).toContain("collapsed interval at samples 0 and 1");
    const publish = { candidateHash: preview.candidateHash, previous: preview.previous };
    const request = { ...single, publish, expectedRevision: preview.revision };
    const accepted = await game.json("motion.bake", request);
    expect(accepted.published.frames).toBe(18);
    const manifest = join(game.root, accepted.published.path);
    const first = await Bun.file(manifest).json();
    expect(first.frames[17].digest).toBe(preview.frames[0].digest);
    const previous = await game.json("motion.bake", {
      ...single,
      view: "previous",
      start: 17,
      budget: { pixels: 0, work: preview.cost.work - 1 },
    });
    expect(previous.frames).toEqual(preview.frames);
    expect(previous.cost.pixels).toBe(0);
    expect(previous.cost.work).toBeLessThan(preview.cost.work);
    const saved = first.files.find(
      (entry: { path: string }) => entry.path === previous.frames[0].texture,
    );
    expect(previous.cost.bytes).toBe(Buffer.from(saved.content, "base64").length);
    const tooSmall = await game.call("motion.bake", {
      ...single,
      view: "previous",
      start: 17,
      budget: { bytes: previous.cost.bytes - 1 },
    });
    expect(tooSmall.text).toContain("previous: output byte budget exceeded");
    const retry = await game.json("motion.bake", request);
    expect(retry.published).toEqual(accepted.published);
    const shorter = {
      ...single,
      recipe: { ...single.recipe, actions: [{ id: "flutter", samples: 4, loop: true }] },
    };
    const unrelated = join(game.root, "sprite-bakes/notes.txt");
    await Bun.write(unrelated, "Keep me");
    const pinned = scanAssets(game.tools.project).filter((asset) => asset.sprite);
    const next = await game.json("motion.bake", shorter);
    const replace = {
      ...shorter,
      publish: { candidateHash: next.candidateHash, previous: next.previous },
      expectedRevision: next.revision,
    };
    expect((await game.call("motion.bake", { ...replace, budget: { bytes: 10 } })).text).toContain(
      "Unchecked frames",
    );
    expect(await Bun.file(manifest).json()).toEqual(first);
    const replacement = game.json("motion.bake", replace);
    const counts = new Set<number>();
    const reader = setInterval(
      () => counts.add(scanAssets(game.tools.project).filter((asset) => asset.sprite).length),
      15,
    );
    try {
      await replacement;
    } finally {
      clearInterval(reader);
    }
    counts.add(scanAssets(game.tools.project).filter((asset) => asset.sprite).length);
    expect([...counts]).toEqual([19, 5]);
    expect(pinned.at(-1)!.sprite!.content).toBeInstanceOf(Buffer);
    expect(await Bun.file(unrelated).text()).toBe("Keep me");
    expect(await readdir(join(game.root, ".takten/exports/models"))).toEqual([]);
    expect((await Bun.file(manifest).json()).frames).toHaveLength(4);
    await game.succeed("types", game.root);
    expect(await Bun.file(join(game.root, ".takten/assets.d.ts")).text()).toContain(
      "sprites/owl/0-0/3.png",
    );
    await Bun.write(manifest, "edited");
    expect((await game.call("motion.bake", replace)).failed).toBe(true);
    expect(await Bun.file(manifest).text()).toBe("edited");
  },
);

test(
  "a stale attachment, missing socket and cycle reject the entire candidate",
  { timeout: 30000 },
  async () => {
    await using game = await openOwl();
    const selected = { ...query, placement, recipe: { ...recipe, headings: [0] } };
    const before = await game.json("motion.bake", selected);
    const head = join(game.root, "assets/head.voxel");
    const model = await Bun.file(head).json();
    model.palette.crown = "#ff0000";
    await Bun.write(head, JSON.stringify(model));
    const stale = await game.call("motion.bake", {
      ...selected,
      expectedRevision: before.revision,
      publish: { candidateHash: before.candidateHash, previous: null },
    });
    expect(stale.text).toContain("head.voxel");
    const binding = game.scene.entities.hat.overrides.item.SocketAttachment3D;
    binding.socket = "missing";
    await Bun.write(join(game.root, placement.file), JSON.stringify(game.scene));
    expect((await game.call("motion.bake", selected)).text).toContain(
      "hat/item.SocketAttachment3D.socket",
    );
    binding.actor = "hat/item";
    await Bun.write(join(game.root, placement.file), JSON.stringify(game.scene));
    expect((await game.call("motion.bake", selected)).text).toContain("cyclic attachment");
    expect(await Bun.file(join(game.root, "sprite-bakes/owl.spritebake")).exists()).toBe(false);
  },
);

test(
  "turn an asymmetric shield and weapon through every heading, preserving a single pivot",
  { timeout: 60000 },
  async () => {
    await using game = await openOwl();
    const tool = "motion.bake";
    const file = join(game.root, placement.file);
    const assets = join(game.root, "assets");
    const prop = (width: number, height: number, color: string) => ({
      version: 1,
      size: [width, height, 1],
      cellSize: 0.05,
      pivot: [0, 0, 0],
      palette: { paint: color },
      order: ["item"],
      parts: {
        item: {
          ops: [
            {
              id: "solid",
              action: "add",
              color: "paint",
              shape: { kind: "box", min: [0, 0, 0], max: [width, height, 1] },
            },
          ],
        },
      },
    });
    await Bun.write(join(assets, "weapon.voxel"), JSON.stringify(prop(20, 1, "#ff0000")));
    await Bun.write(join(assets, "shield.voxel"), JSON.stringify(prop(4, 6, "#00ff00")));
    const item = (name: string, x: number, z: number) => ({
      Transform3D: { x, z },
      Model3D: { source: name + ".voxel" },
      SocketAttachment3D: { actor: "owl", socket: "head" },
    });
    await Bun.write(
      file,
      JSON.stringify({
        entities: {
          owl: game.scene.entities.owl,
          weapon: item("weapon", 0.12, 0.1),
          shield: item("shield", -0.3, -0.1),
        },
      }),
    );
    const selected = { ...query, placement: { ...placement, attachments: ["weapon", "shield"] } };
    const before = await game.json(tool, selected);
    const locked = {
      ...recipe,
      lock: { pixelsPerMeter: before.frame.pixelsPerMeter * 1.2, anchor: before.frame.anchor },
    };
    expect((await game.call(tool, { ...selected, recipe: locked })).text).toMatch(
      /cheer heading [\d.]+ sample \d+ (right|left) excess/,
    );
    const accepted = await game.json(tool, {
      ...selected,
      expectedRevision: before.revision,
      publish: { candidateHash: before.candidateHash, previous: null },
    });
    const bundle = await Bun.file(join(game.root, accepted.published.path)).json();
    expect(bundle.frames).toHaveLength(144);
    expect(bundle.frame).toEqual(before.frame);
    expect(bundle.frames[0]).toEqual(before.frames[0]);
    const after = await game.json(tool, { ...selected, start: 143 });
    expect(after.frames[0]).toEqual(bundle.frames[143]);
    expect(after.frame.anchor).toEqual(before.frame.anchor);
  },
);
test(
  "the selected actor cannot itself be attached to a reviewed item",
  { timeout: 30000 },
  async () => {
    await using game = await openOwl();
    const owl = game.scene.entities.owl;
    await Bun.write(
      join(game.root, placement.file),
      JSON.stringify({
        entities: {
          owner: owl,
          owl: { ...owl, SocketAttachment3D: { actor: "owner", socket: "head" } },
        },
      }),
    );
    const response = await game.call("motion.bake", {
      ...query,
      placement: { ...placement, attachments: ["owner"] },
    });
    expect(response.text).toContain(placement.file + "#owl.SocketAttachment3D.actor");
  },
);

test(
  "heading changes projection while preserving the measured plant and travel",
  { timeout: 60000 },
  async () => {
    await using game = await openOwl();
    const file = join(game.root, "motions/owl.motion3d.json");
    const doc = await Bun.file(file).json();
    doc.sockets.heel = { target: "body", translation: [0, 0, 0.5] };
    doc.clips.cheer.tracks = [
      {
        target: "body",
        path: "translation",
        interpolation: "LINEAR",
        keys: [
          { time: 0, value: [0, 0, 0] },
          { time: 0.6, value: [-2, 0, 0] },
        ],
      },
    ];
    await Bun.write(file, JSON.stringify(doc));
    await Bun.write(
      join(game.root, placement.file),
      JSON.stringify({
        entities: {
          owl: { ...game.scene.entities.owl, Transform3D: { x: 3, y: 2, z: 1, scaleX: 2 } },
        },
      }),
    );
    const plant = {
      socket: "heel",
      support: "deck",
      from: 0,
      to: 9,
      axis: [1, 0, 0],
      trialTravel: 2,
      tolerance: 0.001,
      condition: "straight",
    };
    const headings = [0, 45, 90, 180];
    const request = (contact: typeof plant, start: number) => ({
      ...query,
      placement: { ...placement, attachments: [] },
      start,
      recipe: {
        ...recipe,
        headings,
        pivot: [0.125, 0, 0.25],
        actions: [{ ...recipe.actions[0], contacts: [contact] }],
      },
      contactPage: { index: 0, start: 0 },
    });
    for (const [index, cosine] of [1, Math.SQRT1_2, 0, -1].entries()) {
      const preview = await game.json("motion.bake", request(plant, index * 18));
      const [report] = preview.contacts;
      expect(report.peak.tangential.value).toBeCloseTo(1, 5);
      expect(report.peak.height.value).toBeCloseTo(0, 5);
      expect(report.suggestion.travel).toBeCloseTo(4, 5);
      expect(report.samples[9].dx).toBeCloseTo(-cosine * preview.frame.pixelsPerMeter, 4);
      expect(report.peak.projected.value).toBeCloseTo(
        Math.abs(cosine) * preview.frame.pixelsPerMeter,
        4,
      );
    }
    const top = request(plant, 36);
    top.recipe.camera = "top";
    const overhead = await game.json("motion.bake", top);
    expect(overhead.contacts[0].samples[9].dy).toBeCloseTo(overhead.frame.pixelsPerMeter, 4);
    const side = request({ ...plant, trialTravel: 4 }, 36);
    const still = await game.json("motion.bake", side);
    expect(still.contacts[0].peak.tangential.value).toBeCloseTo(0, 5);
    expect(still.contacts[0].suggestion.travel).toBeCloseTo(4, 5);

    // A quarter-turn on the moving deck maps +X to -Z before the camera heading is applied.
    const deck = (x: number, z: number) => [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, x, 2, z, 1];
    const applied = {
      ...plant,
      motion: Array.from({ length: 10 }, (_, i) => ({
        supportMatrix: deck(i, 3),
        actor: deck(i, 3 - (2 * i) / 18),
      })),
    };
    const input = request(applied, 36);
    await Bun.write(join(game.temp, "applied.json"), JSON.stringify(input));
    const cli = JSON.parse(
      await game.succeed("motion", "bake", "applied.json", game.root, "--json"),
    ).result;
    const measured = await game.json("motion.bake", input);
    expect(cli.contacts).toEqual(measured.contacts);
    expect(measured.contacts[0].peak.tangential.value).toBeCloseTo(1, 5);
    expect(measured.contacts[0].suggestion.travel).toBeCloseTo(4, 5);
    expect(measured.contacts[0].samples[9].dx).toBeCloseTo(measured.frame.pixelsPerMeter, 4);

    const raised = {
      ...plant,
      motion: applied.motion.map(({ supportMatrix, actor }, i) => ({
        supportMatrix,
        actor: actor.map((value, index) => (index === 13 ? value + i / 18 : value)),
      })),
    };
    for (const start of [0, 36]) {
      const tilted = await game.json("motion.bake", request(raised, start));
      expect(tilted.contacts[0].peak.height.value).toBeCloseTo(0.5, 5);
      expect(tilted.contacts[0].samples[9].dy).toBeCloseTo(-0.5 * tilted.frame.pixelsPerMeter, 4);
    }
    const accepted = await game.json("motion.bake", {
      ...side,
      expectedRevision: still.revision,
      publish: { candidateHash: still.candidateHash, previous: still.previous },
    });
    const identity = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const trace = {
      version: 1,
      run: "plant",
      host: "web",
      backend: "webgl2",
      quality: "high",
      width: 128,
      height: 96,
      dpr: 1,
      codeHash: "code",
      contentHash: "content",
      layoutHash: "layout",
      seed: 1,
      first: 0,
      through: 0,
      elapsedMs: 16,
      entries: [],
      replayUnavailable: "fixture",
      spriteGenerations: { [accepted.published.path]: accepted.published.digest },
      frames: [
        {
          frame: 0,
          generation: 1,
          epoch: 0,
          step: 0,
          steps: 0,
          phase: "walk",
          timestampMs: 0,
          intervalMs: 16,
          cpuMs: 0,
          simulationMs: 0,
          systems: [],
          gpuUnavailable: "unsupported",
          uploadBytes: 0,
          textureBytes: 0,
          targetBytes: 0,
          draws: 1,
          visible: 1,
          programs: 1,
          passes: 1,
          presents: 1,
          breakCount: 0,
          passCosts: [],
          splits: [],
          uploads: [],
          missing: [],
          sprites: [
            {
              entity: 1,
              world: "game",
              texture: still.frames[0].texture,
              anchor: still.frame.anchor,
              matrix: identity,
              camera: { ...identity, tx: 10, ty: 20 },
            },
          ],
        },
      ],
    };
    await Bun.write(join(game.root, "plant.trace"), JSON.stringify(trace));
    const replay = await game.json("motion.bake", {
      ...side,
      replay: { file: "plant.trace", entity: 1, world: "game", contact: 0, support: "fixed" },
    });
    expect(replay.samples[0].screen.x).toBeCloseTo(10 + 0.25 * still.frame.pixelsPerMeter, 5);
    expect(replay.samples[0].screen.y).toBeCloseTo(20, 5);
  },
);

test(
  "contact intervals unwrap through a loop seam independently of the second plant",
  { timeout: 30000 },
  async () => {
    await using game = await openOwl();
    const contact = {
      socket: "head",
      support: "floor",
      normal: [0, 1, 0],
      condition: "unknown",
      tolerance: 0.01,
    };
    const action = {
      ...recipe.actions[0],
      contacts: [
        { ...contact, from: 16, to: 1 },
        { ...contact, from: 4, to: 9 },
      ],
    };
    const response = await game.json("motion.bake", {
      ...query,
      recipe: { ...recipe, actions: [action] },
      contactPage: { index: 0, start: 0 },
    });
    expect(response.contacts[0].samples.map((s: { sample: number }) => s.sample)).toEqual([
      16, 17, 0, 1,
    ]);
    expect(response.contacts[0].coverage.to).toBeGreaterThan(0.6);
    expect(response.contacts[1].coverage.count).toBe(6);
  },
);

test(
  "live edits, saved clips and reopened CLI frames agree across paged requests",
  { timeout: 60000 },
  async () => {
    await using game = await openOwl(true);
    const file = "motions/owl.motion3d.json";
    const request = { ...query, recipe: { ...recipe, headings: [0] }, source: "session" };
    const before = await game.json("motion.bake", request);
    const input = {
      file,
      expectedModelDigest: before.modelDigest,
      changes: [
        {
          kind: "setKey",
          clip: "cheer",
          target: "wing.left",
          path: "rotation",
          space: "local",
          time: 0,
          value: [0, 0, 0.707106781, 0.707106781],
        },
      ],
    };
    await game.json("edit", {
      commands: [{ name: "motion.edit", input }],
      expectedRevision: before.revision,
    });
    expect(
      (await game.call("motion.bake", { ...request, cursor: before.nextCursor })).text,
    ).toContain("Stale cursor");
    const edited = await game.json("motion.bake", request);
    expect(edited.frames[0].digest).not.toEqual(before.frames[0].digest);
    const page = await game.json("motion.bake", {
      ...request,
      cursor: edited.nextCursor,
      limit: 2,
    });
    expect(page.coverage).toEqual({ start: 1, end: 3, total: 18 });
    const { source, ...args } = request;
    await Bun.write(join(game.temp, "recipe.json"), JSON.stringify(args));
    const cli = async (mode: string) =>
      JSON.parse(
        await game.succeed("motion", "bake", "recipe.json", game.root, "--source", mode, "--json"),
      ).result;
    expect((await cli(source)).frames).toEqual(edited.frames);
    const review = await game.json("motion.bake", { ...request, recipe });
    const cancel = new AbortController();
    const operation = game.client.callTool(
      {
        name: "motion.bake",
        arguments: {
          ...request,
          recipe,
          expectedRevision: review.revision,
          publish: { candidateHash: review.candidateHash, previous: null },
        },
      },
      undefined,
      { signal: cancel.signal },
    );
    cancel.abort();
    await expect(operation).rejects.toThrow();
    const listing = await game.json("list", { includeSources: true });
    await Bun.write(
      join(game.temp, "save.json"),
      JSON.stringify({
        files: [file],
        expectedRevision: listing.revision,
        contributors: listing.contributors,
      }),
    );
    await game.succeed("save", "save.json", game.root, "--json");
    const reopened = await cli("disk");
    expect(reopened.frames).toEqual(edited.frames);
    expect(reopened.candidateHash).toEqual(edited.candidateHash);
    const destination = join(game.root, "sprite-bakes/owl.spritebake");
    expect(await Bun.file(destination).exists()).toBe(false);
    const published = await game.json("motion.bake", {
      ...request,
      expectedRevision: (await game.json("motion.bake", request)).revision,
      publish: { candidateHash: reopened.candidateHash, previous: null },
    });
    const bytes = await Bun.file(destination).bytes();
    const stage = crypto.randomUUID();
    const path = join(
      game.root,
      ".takten/exports/models/" + stage + "-" + sha256Hex(bytes) + ".json",
    );
    await Bun.write(path, bytes);
    const current = await game.live!.documents.snapshot();
    const abort = new AbortController();
    abort.abort();
    await expect(
      game.live!.documents.publishSprites(
        {
          type: "publishSprites",
          name: "owl",
          stage,
          expectedRevision: current.revision,
          previous: published.published.digest,
          digest: sha256Hex(bytes),
        },
        abort.signal,
      ),
    ).rejects.toThrow();
    expect(sha256Hex(await Bun.file(destination).bytes())).toBe(published.published.digest);
  },
);
