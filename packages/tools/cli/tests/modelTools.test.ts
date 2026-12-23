import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoring } from "@takten/build";
import { sha256Hex } from "@takten/tools-host";
import { cliIn, configure, connectAgent, openTestTools } from "./testbed";

async function projectSession() {
  const temp = await mkdtemp(join(tmpdir(), "takten-model-"));
  const { newProject, succeed } = cliIn(() => temp);
  const root = await newProject("game");
  await configure(root, { plugins: [{ use: "@takten/media/models" }] });
  const tools = await openTestTools(root);
  const live = await tools.serveLive({ port: 0, authoring: await loadAuthoring(tools.project) });
  const { client, call } = await connectAgent(root);
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const answer = await client.callTool({ name, arguments: args });
    if (answer.isError) throw new Error(JSON.stringify(answer.content));
    return JSON.parse(JSON.stringify(answer.structuredContent));
  };
  return {
    client,
    temp,
    root,
    succeed,
    invoke,
    call,
    async [Symbol.asyncDispose]() {
      await client.close();
      await live.stop();
      await tools.dispose();
      await rm(temp, { recursive: true, force: true });
    },
  };
}

test(
  "model discovery and create preview use one CLI and MCP contract",
  { timeout: 20_000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "takten-model-"));
    try {
      const { newProject, succeed } = cliIn(() => temp);
      const root = await newProject("game");
      await configure(root, { plugins: [{ use: "@takten/media/models" }] });
      const { client, json } = await connectAgent(root);
      try {
        const tools = await client.listTools();
        for (const domain of ["voxel", "motion"]) {
          for (const action of ["inspect", "preview", "export"]) {
            expect(
              tools.tools.find((tool) => tool.name === domain + "." + action)?.inputSchema,
            ).toMatchObject({ type: "object" });
          }
        }
        const catalog = await json("voxel.inspect", { topic: "schema", action: "move" });
        expect(catalog.available.edit).toBe(true);
        const command = catalog.example.command;
        const request = { command, expectedRevision: catalog.revision };
        const result = await json("voxel.preview", request);
        expect(result).toMatchObject({
          source: "disk",
          revision: catalog.revision,
          status: "ready",
          cost: { triangles: 12 },
        });
        expect(await Bun.file(join(root, command.input.file)).exists()).toBe(false);
        await Bun.write(join(temp, "request.json"), JSON.stringify(request));
        const cli = JSON.parse(await succeed("voxel", "preview", "request.json", root, "--json"));
        expect(cli.result).toEqual(result);
      } finally {
        await client.close();
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test(
  "a picked eye can be edited, saved and delivered at the same verified revision",
  { timeout: 20_000 },
  async () => {
    await using session = await projectSession();
    const { root, invoke, client, call, succeed, temp } = session;
    const catalog = await invoke("voxel.inspect", { topic: "schema", action: "move" });
    const command = catalog.example.command;
    const file = command.input.file;
    const created = await invoke("edit", {
      source: "session",
      commands: [command],
      expectedRevision: catalog.revision,
    });
    const expectedRevision = created.revision;
    expect(created.unsaved).toContain(file);
    const query = { file, topic: "parts", limit: 1 };
    const first = await invoke("voxel.inspect", query);
    expect(first.complete).toBe(false);
    const eye = await invoke("voxel.inspect", {
      ...query,
      cursor: first.nextCursor,
      expectedRevision,
    });
    expect(eye.items[0]).toMatchObject({
      id: "eye.left",
      paintedCells: 4,
      bounds: { min: [8, 4, 5], max: [10, 6, 6] },
    });
    const view = { file, expectedRevision, views: ["front"], width: 120, height: 100, padding: 0 };
    const preview = await invoke("voxel.preview", view);
    expect(preview).toMatchObject({ solids: 720, faces: 504, cost: { triangles: 12 } });
    const pick = await invoke("voxel.preview", {
      ...view,
      pick: { frame: preview.frames[0], pixel: [85, 55], stage: "source" },
    });
    expect(pick.pick).toMatchObject({
      cell: [8, 4, 5],
      normal: [0, 0, 1],
      owner: { part: "head" },
      writer: { part: "eye.left" },
    });
    const move = {
      name: "voxel.edit",
      input: {
        file,
        // Adding a key before existing swatches changes the insertion order on the preview client.
        changes: [
          { kind: "swatch", id: "accent", color: "#3985FA" },
          { kind: "move", part: "eye.left", by: [0, 1, 0] },
        ],
        guards: {
          within: { min: [8, 4, 5], max: [10, 7, 6] },
          protectParts: ["eye.right"],
          preserveSilhouette: ["front", "top", "side"],
        },
      },
    };
    const proposed = await client.callTool({
      name: "voxel.preview",
      arguments: { command: move, expectedRevision, views: ["front", "iso"], images: "diff" },
    });
    expect(proposed.content).toContainEqual(
      expect.objectContaining({ type: "image", mimeType: "image/png" }),
    );
    expect(proposed.structuredContent).toMatchObject({
      editDiff: { added: 0, removed: 0, recolored: 4, protectedChanges: 0 },
      costDelta: { triangles: 0 },
    });
    const apply = { commands: [move], expectedRevision, idempotencyKey: "head-raise-left-eye" };
    const edited = await invoke("edit", apply);
    expect(await invoke("edit", apply)).toMatchObject({ revision: edited.revision, replay: true });
    const stale = await call("voxel.inspect", { ...query, cursor: first.nextCursor });
    expect(stale.failed).toBe(true);
    expect(JSON.parse(stale.text)).toMatchObject({
      code: "CONFLICT",
      currentRevision: edited.revision,
    });
    expect((await call("voxel.preview", view)).failed).toBe(true);
    expect(await Bun.file(join(root, file)).exists()).toBe(false);
    const listing = await invoke("list", { includeSources: true });
    expect(listing.models.voxel.available.edit).toBe(true);
    const reviewed = JSON.parse(
      await succeed("list", root, "--source", "session", "--json"),
    ).result;
    expect(reviewed).toMatchObject({
      revision: listing.revision,
      contributors: listing.contributors,
    });
    await Bun.write(
      join(temp, "save.json"),
      JSON.stringify({
        files: [file],
        expectedRevision: listing.revision,
        contributors: listing.contributors,
      }),
    );
    expect(JSON.parse(await succeed("save", "save.json", root, "--json")).result.saved).toEqual([
      file,
    ]);
    const disk = await invoke("voxel.inspect", { source: "disk", file });
    const request = {
      source: "disk",
      file,
      expectedRevision: disk.revision,
      format: "glb",
      name: "head",
      expectedCandidateHash: (proposed.structuredContent as { candidateHash: string })
        .candidateHash,
    };
    expect(
      (await call("voxel.export", { ...request, expectedCandidateHash: preview.candidateHash }))
        .failed,
    ).toBe(true);
    const rejected = await call("voxel.export", {
      ...request,
      profile: { mode: "exact", maxTriangles: 10 },
    });
    expect(JSON.parse(rejected.text)).toMatchObject({
      code: "BUDGET_UNMET",
      report: { lowerBound: 12 },
    });
    const receipt = await invoke("voxel.export", request);
    const artifact = await Bun.file(join(root, receipt.path)).bytes();
    expect(sha256Hex(artifact)).toBe(receipt.digest);
    await Bun.write(join(temp, "export.json"), JSON.stringify(request));
    const cli = JSON.parse(await succeed("voxel", "export", "export.json", root, "--json"));
    expect(cli.result).toEqual(receipt);
  },
);

const box = (min: number[], max: number[]) => ({
  ops: [{ id: "solid", action: "add", color: "skin", shape: { kind: "box", min, max } }],
});
const courier = {
  version: 1,
  size: [20, 20, 10],
  pivot: [10, 0, 5],
  cellSize: 0.05,
  palette: { skin: "#F0AF80" },
  order: ["torso", "upper.right", "lower.right"],
  parts: {
    torso: box([7, 5, 3], [13, 16, 7]),
    "upper.right": box([5, 11, 4], [7, 15, 6]),
    "lower.right": box([5, 7, 4], [7, 11, 6]),
  },
};
const swing = {
  version: 1,
  model: "models/courier.voxel",
  rig: {
    kind: "skeleton",
    joints: {
      body: { pivot: [10, 5, 5] },
      "shoulder.right": { parent: "body", pivot: [6, 15, 5] },
      "elbow.right": { parent: "shoulder.right", pivot: [6, 11, 5] },
    },
    bindings: { torso: "body", "upper.right": "shoulder.right", "lower.right": "elbow.right" },
  },
  sockets: { grip: { target: "elbow.right", translation: [0, -0.2, 0] } },
  clips: {
    swing: {
      name: "Swing",
      scene: "Model",
      duration: 1,
      tracks: [
        {
          target: "elbow.right",
          path: "rotation",
          interpolation: "LINEAR",
          keys: [
            { time: 0, value: [0, 0, 0, 1] },
            { time: 0.25, value: [-0.5, 0, 0, 0.866025404] },
            { time: 1, value: [0, 0, 0, 1] },
          ],
        },
      ],
    },
  },
};

test(
  "motion preview compares elbow contact in authored and decoded poses with an aligned strip",
  { timeout: 20_000 },
  async () => {
    await using session = await projectSession();
    const { root, invoke, call, client } = session;
    const file = "motions/courier.motion3d.json",
      model = swing.model;
    const catalog = await invoke("motion.inspect", { topic: "schema", action: "setKey" });
    const create = [
      { name: "voxel.edit", input: { file: "assets/" + model, create: courier } },
      { name: "motion.edit", input: { file, create: swing } },
    ];
    const { revision } = await invoke("edit", {
      commands: create,
      expectedRevision: catalog.revision,
    });
    const joints = await invoke("motion.inspect", {
      model,
      topic: "joints",
      ids: ["shoulder.right", "elbow.right"],
      fields: ["parent", "bindings", "sockets", "slot", "assignmentCount"],
    });
    expect(joints.items[1]).toMatchObject({
      id: "elbow.right",
      slot: 2,
      assignmentCount: 1,
      parent: "shoulder.right",
      bindings: ["lower.right"],
      sockets: ["grip"],
    });
    const input = {
      file,
      expectedModelDigest: joints.modelDigest,
      changes: [
        {
          kind: "setKey",
          clip: "swing",
          target: "elbow.right",
          path: "rotation",
          space: "local",
          time: 0.25,
          value: [-0.707106781, 0, 0, 0.707106781],
        },
      ],
      guards: {
        unchangedTargets: ["body", "shoulder.right"],
        contacts: [
          {
            clip: "swing",
            socket: "grip",
            time: 0.25,
            space: "model",
            point: [-0.2, 0.55, 0.2],
            maxDistance: 0.001,
          },
        ],
      },
    };
    const commands = [{ name: "motion.edit", input }];
    const request = {
      commands,
      expectedRevision: revision,
      clip: "swing",
      times: [0, 0.125, 0.25, 1],
      camera: "side",
      images: "strip",
      contacts: [
        { socket: "grip", from: 0, to: 0.25 },
        { socket: "grip", from: 0, to: 0.25, support: "elbow.right", maxDistance: 0.0001 },
      ],
    };
    const stale = await call("motion.preview", {
      ...request,
      commands: [{ name: "motion.edit", input: { ...input, expectedModelDigest: "stale" } }],
    });
    expect(JSON.parse(stale.text).code).toBe("CONFLICT");
    const response = await client.callTool({ name: "motion.preview", arguments: request });
    if (response.isError) throw new Error(JSON.stringify(response.content));
    const result = JSON.parse(JSON.stringify(response.structuredContent));
    expect(response.content).toContainEqual(
      expect.objectContaining({ type: "image", mimeType: "image/png" }),
    );
    expect(result.strip.rows.length).toBe(2);
    expect(result.overlap.coverage).toMatchObject({ complete: true, frames: 4 });
    expect(result.overlap.penetrating).toBeGreaterThan(0);
    expect(result.overlap.touching).toBeGreaterThan(0);
    expect(result.contacts.source[0].horizontal).toMatchObject({ time: 0.25 });
    expect(result.contacts.source[0].horizontal.value).toBeCloseTo(0.2, 5);
    expect(result.contacts.source[1].passed).toBe(true);
    expect((await call("motion.preview", { ...request, rate: 5000 })).failed).toBe(true);
    expect(result.samples[2].before.sockets.grip[1]).toBeCloseTo(0.45, 5);
    expect(result.samples[1].source.sockets.grip[1]).toBeCloseTo(0.408579, 5);
    expect(result.samples[2].delivered.sockets.grip[2]).toBeCloseTo(0.2, 5);
    expect(result.deliveryError.socket.value).toBeLessThan(0.0001);
    expect(result.deliveryTolerance.passed).toBe(true);
    expect(result.trackChanges[0]).toMatchObject({ from: 0.25, to: 0.25 });
    expect(result.endpointError.position.value).toBe(0);
    expect(result.deliveryError.rotationDegrees.value).toBeLessThan(0.05);
    const cell = await invoke("voxel.inspect", {
      file: "assets/" + model,
      topic: "cell",
      at: [5, 8, 4],
    });
    expect(cell.items[0].joint).toBe("elbow.right");
    const long = { model, clip: "swing", rate: 2000 };
    const first = await invoke("motion.preview", long);
    expect(first.complete).toBe(false);
    const next = await invoke("motion.preview", { ...long, cursor: first.nextCursor });
    expect(next.complete).toBe(true);
    expect(next.coverage.from).toBe(first.coverage.to);
    expect(
      (await call("motion.preview", { ...long, rate: 60, cursor: first.nextCursor })).failed,
    ).toBe(true);
    const applied = await invoke("edit", { commands, expectedRevision: revision });
    const receipt = await invoke("motion.export", {
      model,
      expectedRevision: applied.revision,
      expectedCandidateHash: result.candidateHash,
      name: "swing",
    });
    expect(receipt.portable.clips).toContain("Swing");
    expect(receipt.engineOnly.sockets).toContain("grip");
    expect(sha256Hex(await Bun.file(join(root, receipt.path)).bytes())).toBe(receipt.digest);
  },
);

test(
  "cross-model copy guards GLB inputs and absent motion files across CLI and MCP",
  { timeout: 20_000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "takten-copy-"));
    try {
      const { newProject, succeed } = cliIn(() => temp);
      const root = await newProject("game");
      await configure(root, { plugins: [{ use: "@takten/media/models" }] });
      await Bun.write(join(root, "assets", swing.model), JSON.stringify(courier));
      await Bun.write(join(root, "motions/courier.motion3d.json"), JSON.stringify(swing));
      const { client, json, call } = await connectAgent(root);
      try {
        const { revision } = await json("motion.inspect", { model: swing.model });
        const receipt = await json("motion.export", {
          model: swing.model,
          expectedRevision: revision,
          name: "courier",
        });
        const glb = await Bun.file(join(root, receipt.path)).bytes();
        await Bun.write(join(root, "assets/a.glb"), glb);
        await Bun.write(join(root, "assets/b.glb"), glb);
        const query = {
          model: "b.glb",
          clip: "wave",
          copy: { model: "a.glb", selector: "Swing", scene: "Model", name: "Wave" },
          times: [0.25],
        };
        const request = join(temp, "copy.json");
        await Bun.write(request, JSON.stringify(query));
        const plan = JSON.parse(await succeed("motion", "preview", request, root, "--json")).result;
        const expected = { "assets/a.glb": receipt.digest, "motions/a.motion3d.json": null };
        expect(plan.copy.expectedDependencies).toMatchObject(expected);
        expect(plan.commands.at(-1).input).toMatchObject({
          expectedModelDigest: receipt.digest,
          expectedDependencies: expected,
        });
        const commit = { expectedRevision: plan.revision, commands: plan.commands };
        const applied = await client.callTool({ name: "edit", arguments: commit });
        if (applied.isError) throw new Error(JSON.stringify(applied.content));
        const result = await json("motion.inspect", { model: "b.glb", topic: "clips" });
        expect(result.items).toContainEqual(
          expect.objectContaining({ name: "Wave", authored: true }),
        );
        await Bun.write(join(root, "assets/a.glb"), new Uint8Array([...glb, 0]));
        const changed = await json("list");
        const stale = await call("edit", {
          expectedRevision: changed.revision,
          commands: [plan.commands.at(-1)],
        });
        expect(stale.failed).toBe(true);
        expect(stale.text).toContain("assets/a.glb");
      } finally {
        await client.close();
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test(
  "stamp and palette previews resolve colors and prevent a changed image from committing",
  { timeout: 20_000 },
  async () => {
    await using session = await projectSession();
    const { invoke, call, root } = session;
    const catalog = await invoke("voxel.inspect", { topic: "schema", action: "stamp" });
    const { command } = catalog.example;
    const file = command.input.file;
    const source = "assets/models/other.voxel";
    const commands = [
      { name: command.name, input: { file, create: courier } },
      { name: command.name, input: { ...command.input, file: source } },
    ];
    const { revision } = await invoke("edit", { commands, expectedRevision: catalog.revision });
    const select = { writers: ["eye.left"] };
    const selection = await invoke("voxel.inspect", { file: source, topic: "selection", select });
    expect(selection.cells).toBe(4);
    const stamp = {
      file: source,
      select: { ...select, expectedDigest: selection.digest },
      part: "torso",
      anchor: [8, 4, 5],
      at: [8, 8, 7],
      mapping: { ink: "skin" },
    };
    const plan = await invoke("voxel.preview", { file, expectedRevision: revision, stamp });
    expect(plan.commands[0].input.expectedDependencies[source]).toBe(plan.stamp.digest);
    expect(plan.stamp.mapping).toEqual({ ink: "skin" });
    expect(plan.editDiff.added).toBe(4);
    const receipt = await invoke("voxel.export", {
      file,
      expectedRevision: revision,
      name: "colors",
      format: "palette-png",
    });
    const dimensions = { width: 120, height: 100, padding: 0 };
    const mask = await invoke("voxel.export", {
      file,
      expectedRevision: revision,
      name: "mask",
      format: "png",
      view: "front",
      pass: "silhouette",
      ...dimensions,
    });
    const maskPath = "assets/mask.png";
    await Bun.write(join(root, maskPath), Bun.file(join(root, mask.path)));
    const comparison = await invoke("voxel.preview", {
      file,
      views: ["front"],
      ...dimensions,
      reference: { file: maskPath, view: "front", offset: [0, 0], scale: 1 },
      images: "diff",
    });
    expect(comparison.reference).toMatchObject({ iou: 1, missing: 0, excess: 0, clipped: 0 });
    expect(comparison.referenceDigest).toBe(mask.digest);
    const image = "assets/swatch.png";
    await Bun.write(join(root, image), Bun.file(join(root, receipt.path)));
    const palette = await invoke("voxel.preview", {
      file,
      palette: { file: image },
      images: "sheet",
    });
    expect(palette.command.input.expectedDependencies[image]).toEqual(receipt.digest);
    await Bun.write(join(root, image), "changed");
    const current = await invoke("list", {});
    const stale = await call("edit", {
      commands: [palette.command],
      expectedRevision: current.revision,
    });
    expect(stale.failed).toBe(true);
    expect(stale.text).toContain(image);
  },
);

test(
  "missing registrations are discoverable and export rejects a linked artifact directory",
  { timeout: 20_000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "takten-missing-"));
    try {
      const { newProject, engine } = cliIn(() => temp);
      const root = await newProject("game");
      const request = join(temp, "inspect.json");
      await Bun.write(request, JSON.stringify({ topic: "schema", action: "voxel.inspect" }));
      const discovery = await engine("voxel", "inspect", request, root, "--json");
      const catalog = JSON.parse(discovery.stdout).result;
      expect(catalog.missing).toContain("@takten/media/models");
      expect(catalog.available.edit).toBe(false);
      const { command } = catalog.example;
      await Bun.write(request, JSON.stringify({ command }));
      const missing = await engine("voxel", "preview", request, root, "--json");
      expect(missing.code).toBe(1);
      expect(JSON.parse(missing.stdout).problems[0].code).toBe("MISSING_REGISTRATION");
      await configure(root, { plugins: [{ use: "@takten/media/models" }] });
      const file = command.input.file;
      await Bun.write(join(root, file), JSON.stringify(command.input.create));
      const outside = join(temp, "other");
      await mkdir(outside);
      await mkdir(join(root, ".takten/exports"), { recursive: true });
      await symlink(outside, join(root, ".takten/exports/models"));
      const { json, client, call } = await connectAgent(root);
      try {
        const first = await json("voxel.inspect", { file });
        await Bun.write(
          join(root, file),
          JSON.stringify({ ...command.input.create, cellSize: 0.125 }),
        );
        const stale = await call("voxel.inspect", { file, expectedRevision: first.revision });
        expect(JSON.parse(stale.text).code).toBe("CONFLICT");
        const { revision, items, modelDigest } = await json("voxel.inspect", { file });
        expect(items[0].cellSize).toBe(0.125);
        expect(modelDigest).not.toBe(first.modelDigest);
        const input = { file, name: "head", expectedRevision: revision, format: "glb" };
        expect((await call("voxel.export", { ...input, name: "../unsafe" })).failed).toBe(true);
        expect((await call("voxel.export", input)).failed).toBe(true);
        expect(await readdir(outside)).toEqual([]);
      } finally {
        await client.close();
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test(
  "a running MCP client uses the live session's newly enabled model commands",
  { timeout: 20000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "takten-enable-models-"));
    try {
      const root = await cliIn(() => temp).newProject("game");
      const { client, json } = await connectAgent(root);
      try {
        expect((await json("list", { includeSources: true })).models.voxel.available.edit).toBe(
          false,
        );
        await configure(root, { plugins: [{ use: "@takten/media/models" }] });
        const tools = await openTestTools(root);
        try {
          const live = await tools.serveLive({
            port: 0,
            authoring: await loadAuthoring(tools.project),
          });
          try {
            const listing = await json("list", { source: "session", includeSources: true });
            expect(listing.models.voxel.available.edit).toBe(true);
            expect(listing.models.motion.available.edit).toBe(true);
            const catalog = await json("voxel.inspect", {
              source: "session",
              topic: "schema",
              action: "move",
            });
            expect(catalog.available.edit).toBe(true);
            const proposed = await json("voxel.preview", {
              source: "session",
              command: catalog.example.command,
              expectedRevision: listing.revision,
            });
            expect(proposed.status).toBe("ready");
            await configure(root, { assets: "media", plugins: [{ use: "@takten/media/models" }] });
            await Bun.write(join(root, "media", swing.model), JSON.stringify(courier));
            const disk = await json("voxel.inspect", {
              source: "disk",
              file: "media/" + swing.model,
            });
            expect(disk.items[0]).toMatchObject({ id: swing.model, parts: 3 });
            const diskCatalog = await json("voxel.inspect", {
              source: "disk",
              topic: "schema",
              action: "move",
            });
            expect(diskCatalog.example.command.input.file).toBe("media/models/head.voxel");
            const liveCatalog = await json("voxel.inspect", {
              source: "session",
              topic: "schema",
              action: "move",
            });
            expect(liveCatalog.example.command.input.file).toBe("assets/models/head.voxel");
          } finally {
            await live.stop();
          }
        } finally {
          await tools.dispose();
        }
      } finally {
        await client.close();
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test(
  "fitting a fixed notch reports a delivered collision and enforces requested overlap limits",
  { timeout: 20000 },
  async () => {
    await using session = await projectSession();
    const { invoke, call } = session;
    const model = "pin.voxel";
    const region = { min: [0, 0, 0], max: [8, 8, 8] };
    const base = box(region.min, region.max);
    const pin = {
      version: 1,
      size: [9, 8, 8],
      cellSize: 1,
      pivot: [0, 0, 0],
      palette: { skin: "#FFAACC" },
      order: ["base", "pin"],
      parts: {
        base: {
          ops: [
            ...base.ops,
            { id: "notch", action: "cut", shape: { kind: "point", at: [0, 0, 0] } },
          ],
        },
        pin: box([8, 0, 0], [9, 1, 1]),
      },
      delivery: { mode: "fit", maxTriangles: 24, fitRegions: [region] },
    };
    const motion = {
      version: 1,
      model,
      sockets: {},
      rig: { kind: "parts", joints: { slide: { pivot: [0, 0, 0] } }, bindings: { pin: "slide" } },
      clips: {
        slide: {
          name: "Slide",
          scene: "Model",
          duration: 1,
          tracks: [
            {
              target: "slide",
              path: "translation",
              interpolation: "LINEAR",
              keys: [
                { time: 0, value: [0, 0, 0] },
                { time: 1, value: [-8, 0, 0] },
              ],
            },
          ],
        },
      },
    };
    const listing = await invoke("list", {});
    const { revision } = await invoke("edit", {
      expectedRevision: listing.revision,
      commands: [
        { name: "voxel.edit", input: { file: "assets/" + model, create: pin } },
        { name: "motion.edit", input: { file: "motions/pin.motion3d.json", create: motion } },
      ],
    });
    const args = { model, expectedRevision: revision, clip: "slide", times: [0, 1] };
    const result = await invoke("motion.preview", args);
    expect(result).toMatchObject({
      status: "review",
      cost: { triangles: 24 },
      overlap: { stage: "source", penetrating: 0, coverage: { complete: true, frames: 2 } },
      deliveredOverlap: {
        stage: "delivery",
        penetrating: 1,
        coverage: { complete: true, frames: 2 },
      },
    });
    expect(result.deliveredOverlap.findings[0]).toMatchObject({
      time: 1,
      depth: 1,
      allowed: false,
    });
    const denied = await call("motion.preview", { ...args, allowedOverlaps: [] });
    expect(JSON.parse(denied.text)).toMatchObject({
      code: "OVERLAP",
      report: { deliveredOverlap: { penetrating: 1 } },
    });
    const allowed = await invoke("motion.preview", {
      ...args,
      allowedOverlaps: [{ a: "pin", b: "base", maxDepth: 1 }],
    });
    expect(allowed).toMatchObject({
      status: "ready",
      deliveredOverlap: { accepted: 1, penetrating: 0 },
    });
  },
);

test(
  "source evidence, palette downloads and repair previews survive non-deliverable geometry",
  { timeout: 20000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "takten-source-preview-"));
    try {
      const root = await cliIn(() => temp).newProject("game");
      await configure(root, { plugins: [{ use: "@takten/media/models" }] });
      const file = "assets/" + swing.model;
      const save = (doc: object) => Bun.write(join(root, file), JSON.stringify(doc));
      await save({ ...courier, parts: { torso: { ops: [] } }, order: ["torso"] });
      const { client, json, call } = await connectAgent(root);
      try {
        const empty = await json("voxel.preview", { file, stage: "source", images: "sheet" });
        expect(empty).toMatchObject({ status: "source-only", solids: 0 });
        const receipt = await json("voxel.export", {
          file,
          format: "palette-json",
          expectedRevision: empty.revision,
          name: "swatches",
        });
        expect(await Bun.file(join(root, receipt.path)).json()).toMatchObject({
          palette: courier.palette,
        });
        await save({ ...courier, delivery: { mode: "exact", maxTriangles: 11 } });
        const limited = await json("voxel.preview", { file, stage: "source" });
        expect(limited.deliveryFailure.code).toBe("BUDGET_UNMET");
        const invalid = await call("voxel.preview", {
          file,
          stage: "source",
          profile: { mode: "fit" },
        });
        expect(invalid.failed).toBe(true);
        expect(invalid.text).toContain("fit needs");
        const image = await json("voxel.export", {
          file,
          format: "palette-png",
          expectedRevision: limited.revision,
          name: "swatches",
        });
        expect(sha256Hex(await Bun.file(join(root, image.path)).bytes())).toBe(image.digest);
        expect(
          (
            await call("voxel.export", {
              file,
              format: "glb",
              expectedRevision: limited.revision,
              name: "blocked",
            })
          ).failed,
        ).toBe(true);
        const command = {
          name: "voxel.edit",
          input: { file, changes: [{ kind: "remove", part: "lower.right" }] },
        };
        const rejected = await call("voxel.preview", { command });
        expect(JSON.parse(rejected.text)).toMatchObject({
          code: "BUDGET_UNMET",
          report: {
            editDiff: { removedParts: ["lower.right"], removed: 16 },
            cost: { triangles: expect.any(Number) },
            previousCost: { triangles: expect.any(Number) },
            costDelta: { triangles: expect.any(Number) },
          },
        });
        await save({
          ...courier,
          order: courier.order.slice(0, -1),
          parts: { torso: courier.parts.torso, "upper.right": courier.parts["upper.right"] },
        });
        await Bun.write(join(root, "motions/courier.motion3d.json"), JSON.stringify(swing));
        const repair = {
          name: "voxel.edit",
          input: {
            file,
            changes: [
              { kind: "insertPart", part: "lower.right", value: courier.parts["lower.right"] },
            ],
          },
        };
        const response = await client.callTool({
          name: "voxel.preview",
          arguments: { command: repair },
        });
        if (response.isError) throw new Error(JSON.stringify(response.content));
        const fixed = JSON.parse(JSON.stringify(response.structuredContent));
        expect(fixed).toMatchObject({
          status: "ready",
          editDiff: { addedParts: ["lower.right"], added: 16 },
        });
        expect(fixed.previousCostUnavailable.message).toContain("rig.bindings.lower.right");
        const unbind = {
          name: "motion.edit",
          input: {
            file: "motions/courier.motion3d.json",
            changes: [{ kind: "unbind", part: "lower.right" }],
          },
        };
        for (const edit of [repair, unbind]) {
          const args = { model: swing.model, clip: "swing", times: [0, 1], commands: [edit] };
          const result = await client.callTool({
            name: "motion.preview",
            arguments: { ...args, images: "strip" },
          });
          if (result.isError) throw new Error(JSON.stringify(result.content));
          const candidate = JSON.parse(JSON.stringify(result.structuredContent));
          expect(result.content).toContainEqual(expect.objectContaining({ type: "image" }));
          expect(candidate.strip.rows).toHaveLength(1);
          expect(candidate.strip.rows[0].clip).toBe("Swing");
          expect(candidate.previousStripUnavailable.message).toContain("rig.bindings.lower.right");
          const textOnly = await client.callTool({ name: "motion.preview", arguments: args });
          expect(textOnly.structuredContent).toMatchObject({
            candidateHash: candidate.candidateHash,
          });
        }
        const unrepaired = await call("motion.preview", { model: swing.model, images: "strip" });
        expect(unrepaired.failed).toBe(true);
        expect(unrepaired.text).toContain("rig.bindings.lower.right");
      } finally {
        await client.close();
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test(
  "motion reports resolve prefab overrides and validate both playback selectors and game clips",
  { timeout: 20_000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "takten-motion-users-"));
    try {
      const root = await cliIn(() => temp).newProject("game");
      await configure(root, { plugins: [{ use: "@takten/media/models" }] });
      const authoring = join(root, "src/authoring.ts");
      await Bun.write(
        authoring,
        (await Bun.file(authoring).text()) +
          '\nimport { authoring as graphics } from "@takten/graphics3d/authoring";\nregistry.use({...graphics,presets:[]});\n',
      );
      const { model } = swing;
      const file = "motions/courier.motion3d.json";
      const write = (path: string, doc: object) => Bun.write(join(root, path), JSON.stringify(doc));
      await write("assets/" + model, courier);
      await write(file, swing);
      await write("prefabs/bird.prefab", {
        root: "bird",
        entities: { bird: { Transform3D: {}, Model3D: { source: model }, ModelAnimation3D: {} } },
      });
      const override = (clip2: string) =>
        write("scenes/roost.scene", {
          entities: {
            blue: {
              prefab: "prefabs/bird",
              overrides: { bird: { ModelAnimation3D: { clip2, weight: 0.5 } } },
            },
          },
        });
      await override("Swing");
      const game = "assets/attack.clip.json";
      const link = (clip: string) =>
        write(game, { model: { source: model, scene: "Model", clip } });
      await link("Swing");
      const { json, client, call } = await connectAgent(root);
      try {
        const layers = await json("motion.inspect", { model, topic: "layers" });
        expect(layers.items).toContainEqual(
          expect.objectContaining({
            field: "clip2",
            clip: "Swing",
            weight: 0.5,
            entity: "blue/bird",
          }),
        );
        const preview = await json("motion.preview", {
          model,
          commands: [
            {
              name: "motion.edit",
              input: { file, changes: [{ kind: "renameClip", clip: "swing", name: "Raise" }] },
            },
          ],
        });
        expect(preview.candidateHash).toBeDefined();
        const removed = await call("motion.preview", {
          model,
          commands: [
            {
              name: "motion.edit",
              input: { file, changes: [{ kind: "deleteClip", clip: "swing" }] },
            },
          ],
        });
        expect(removed.failed).toBe(true);
        expect(removed.text).toContain("Swing");
        await link("Missing");
        const broken = await call("motion.preview", { model });
        expect(broken.failed).toBe(true);
        expect(broken.text).toContain(game);
        expect(broken.text).toContain("Missing");
        await link("Swing");
        await override("Missing");
        const badPlayback = await call("motion.preview", { model });
        expect(badPlayback.failed).toBe(true);
        expect(badPlayback.text).toContain("clip2");
        expect(badPlayback.text).toContain("blue/bird");
      } finally {
        await client.close();
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);
