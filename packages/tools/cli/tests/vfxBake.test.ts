import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { regionPath } from "@takten/assets";
import { openEditor } from "@takten/editor";
import type { VfxBakeResult } from "@takten/editor/vfx-bake";
import { ComponentRegistry } from "@takten/scene";
import { ProjectDocuments, stageBake, bakeDestination } from "@takten/session";
import { sha256Hex, temporaryFolder, type TemporaryFolder } from "@takten/tools-host";
import sharp from "sharp";
import { connectAgent, engineIn, openTestTools } from "./testbed";

const file = "assets/loop.vfx.json";
const layer = {
  id: "glow",
  source: { billboard: "glow.png" },
  start: 0,
  duration: 1,
  keys: { x: { 0: -1, 1: 1 }, scale: { 0: 2 }, opacity: { 0: 0.6 } },
};
const settings = {
  file,
  width: 96,
  height: 96,
  seed: 42,
  quality: "high",
  target: "webgl2",
  camera: { position: [0, 0, 10], target: [0, 0, 0], orthographicHeight: 6 },
};
const request = { ...settings, layers: ["glow"], start: 0, duration: 1, fps: 24 };

async function fixture(temp: string) {
  const root = join(temp, "game");
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "loop" }));
  await Bun.write(
    join(root, "src/main.ts"),
    game("packed.vfx.json") + '\nexport const live = "loop.vfx.json";',
  );
  await Bun.write(
    join(root, "src/authoring.ts"),
    `import {ComponentRegistry} from "@takten/scene";
import {vfxKind} from "@takten/animation/authoring";
export const registry = new ComponentRegistry();
export const dataKinds = [vfxKind];`,
  );
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(
    join(root, file),
    JSON.stringify({ formatVersion: 2, space: "spatial", layers: [layer] }),
  );
  await Bun.write(
    join(root, "assets/glow.png"),
    Bun.file(join(import.meta.dir, "../../../backends/render-pixi/pixels/fixtures/vfx/glow.png")),
  );
  return root;
}

function game(effect: string, sources = "{}") {
  return `
import { createApp } from "@takten/core";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { graphics3D } from "@takten/graphics3d";
import { visualEffectsPlugin } from "@takten/animation/vfx";
import { spatialEffects } from "@takten/animation/vfx/spatial";
import { pixiRender } from "@takten/render-pixi";
import { Platform } from "@takten/platform";
import { transformPlugin } from "@takten/transform";
import { spritePlugin } from "@takten/sprite";
import { particlesPlugin } from "@takten/particles";
import { Effect } from "effect";
export const inputs = [];
export const effect = ${JSON.stringify(effect)};
export const configure = options => Effect.gen(function*() {
  const platform = yield* Platform;
  return createApp({...options, presentationEntities: 128}).use(assetsPlugin).use(transformPlugin)
    .use(spritePlugin).use(cameraPlugin).use(graphics3D({storage:"presentation"})).use(pixiRender())
    .use(particlesPlugin({platform}))
    .use(visualEffectsPlugin({platform, spatial:spatialEffects, sources:${sources}}));
});`;
}

test("WeChat build and VFX tools use the game's read-only transform with default space and access", async () => {
  await using dir = await temporaryFolder("takten-vfx-sources-");
  const root = await fixture(dir.path);
  const hand = join(root, "src/hand.ts");
  const sampler = (current: string) => `
export const hand = {
  kind: "transform",
  sample(tick, revision = "${current}") {
    if (revision !== "pose-A" && revision !== "pose-B") return;
    const x = revision === "pose-A" ? 1 : 2;
    return { revision, value: { x, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, scaleX: 1, scaleY: 1, scaleZ: 1 } };
  }
};`;
  await Bun.write(hand, sampler("pose-A"));
  await Bun.write(
    join(root, "src/main.ts"),
    'import {hand} from "./hand";' + game("loop.vfx.json", "{hand}"),
  );
  await Bun.write(
    join(root, file),
    JSON.stringify({
      formatVersion: 2,
      space: "spatial",
      definitions: {
        jet: {
          kind: "emitter",
          capacity: 2,
          lifetime: 1,
          transform: "hand",
          bursts: [{ at: 0, count: 1 }],
        },
      },
      layers: [
        {
          id: "jet",
          source: { program: { id: "jet" }, output: { size: 0.5, color: 0xffffff } },
          start: 0,
          duration: 1,
        },
      ],
    }),
  );
  const release = await engineIn(dir.path, "build", root, "--target", "wechat", "--json");
  if (release.code) throw Error(release.stderr + release.stdout);
  expect(JSON.parse(release.stdout).ok).toBeTrue();
  const input = {
    ...settings,
    layers: ["jet"],
    times: [0, 0.1],
    particle: { layer: "jet", copy: 0, cycle: 0, id: 0 },
  };
  const recipe = join(dir.path, "inspect.json");
  await Bun.write(recipe, JSON.stringify(input));
  const response = await engineIn(dir.path, "vfx-inspect", recipe, root, "--json");
  if (response.code) throw Error(response.stderr + response.stdout);
  const report = JSON.parse(response.stdout).result;
  expect(report.frames[0].particle.position.x).toBe(1);
  expect(report.sourceRevisions).toEqual([
    { layer: "jet", copy: 0, origin: 0, names: ["hand"], ticks: Array(7).fill(["pose-A"]) },
  ]);
  await Bun.write(hand, sampler("pose-B"));
  const agent = await connectAgent(root);
  try {
    const trace = { sourceRevisions: report.sourceRevisions };
    const replay = await agent.json("vfx.inspect", { ...input, trace });
    expect(replay.frames[0].particle.position.x).toBe(1);
    expect(replay.sourceRevisions).toEqual(report.sourceRevisions);
    const bake = await agent.json("vfx.bake", {
      ...request,
      layers: ["jet"],
      duration: 0.2,
      fps: 10,
      trace,
    });
    expect(bake).toMatchObject({ trace, inputs: { "src/hand.ts": sha256Hex(sampler("pose-B")) } });
    trace.sourceRevisions[0].ticks[1][0] = "expired";
    expect(await agent.call("vfx.inspect", { ...input, trace })).toMatchObject({
      failed: true,
      text: expect.stringContaining("missing source hand expired at tick 1"),
    });
  } finally {
    await agent.client.close();
  }
}, 60_000);

test("a transparent WebGL2 capture reports the unavailable live volume and rejects its bake", async () => {
  await using temp = await temporaryFolder("takten-plume-");
  const root = join(temp.path, "game");
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "plume" }));
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(
    join(root, "assets/plume.vfx.json"),
    JSON.stringify({
      formatVersion: 2,
      space: "spatial",
      lifetime: { kind: "sustained", tail: 0 },
      layers: [],
    }),
  );
  await Bun.write(join(root, "src/main.ts"), game("plume.vfx.json"));
  await Bun.write(
    join(root, "src/authoring.ts"),
    `import { vfxKind } from "@takten/animation/authoring";
import type { VfxSubject } from "@takten/animation/vfx";
import { Render } from "@takten/render";
import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
export const dataKinds = [vfxKind];
export const vfxSubjects: Record<string, VfxSubject> = {
  "plume.vfx.json": {
    contributions: ["plume"],
    bakeable: ["plume"],
    mount(app) {
      return (_sample, muted) => {
        if (muted.has("plume")) return { plume: "muted" };
        return {
          plume:
            app.get(Render).backend === "webgpu"
              ? true
              : "live volume requires WebGPU",
        };
      };
    },
  },
};
`,
  );
  const settings = {
    file: "assets/plume.vfx.json",
    layers: ["plume"],
    width: 96,
    height: 96,
    seed: 42,
    target: "webgl2",
    quality: "high",
  };
  const agent = await connectAgent(root);
  try {
    const result = await agent.json("vfx.inspect", {
      ...settings,
      times: [0.5],
      rendered: true,
      transparent: true,
    });
    expect(result).toMatchObject({
      coverage: { samples: 1, rendered: 0, layers: [] },
      frames: [{ rendered: false, layers: [], omitted: { plume: "live volume requires WebGPU" } }],
    });
    const bake = await agent.call("vfx.bake", { ...settings, start: 0, duration: 1, fps: 2 });
    expect(bake).toMatchObject({
      failed: true,
      text: expect.stringContaining("live volume requires WebGPU"),
    });
  } finally {
    await agent.client.close();
  }
}, 60_000);

async function publishLoop(temp: string) {
  const root = await fixture(temp);
  const recipe = join(temp, "recipe.json");
  await Bun.write(recipe, JSON.stringify(request));
  const response = await engineIn(temp, "vfx-bake", recipe, root, "--json");
  if (response.code) throw Error(response.stderr + response.stdout);
  const review: Extract<VfxBakeResult, { status: "review" }> = JSON.parse(response.stdout).result;
  const manifest = Bun.file(join(root, review.manifest));
  const selectedBeforeApproval = await manifest.exists();
  const generation = Bun.file(join(root, review.generation));
  const { sequence } = await generation.json();
  const agent = await connectAgent(root);
  try {
    const accept = {
      candidateHash: review.candidateHash,
      expectedRevision: review.revision,
      idempotencyKey: "loop",
    };
    const publish = { ...request, accept };
    const original = await agent.json("vfx.bake", publish);
    return {
      root,
      review,
      manifest,
      selectedBeforeApproval,
      generation,
      sequence,
      publish,
      original,
    };
  } finally {
    await agent.client.close();
  }
}

type PublishedLoop = Awaited<ReturnType<typeof publishLoop>>;

// Playback and release must work without the author's local export cache.
async function importLoop(temp: string, loop: PublishedLoop) {
  const root = await fixture(temp);
  const { review, sequence } = loop;
  const generation = "reviews/glow.vfx-bake.json";
  await Bun.write(join(root, generation), loop.generation);
  const page = "effect-0.png";
  const bytes = Buffer.from(sequence.pages[page], "base64");
  await Bun.write(join(root, "assets", page), bytes);
  const frames = review.times.map((_, i) => {
    const { x, y, width, height } = sequence.atlas.entries.effect.frames[i];
    return regionPath(page, x, y, width, height);
  });
  const binding = {
    file: generation,
    source: file,
    sha256: review.candidateHash,
    pitch: 0,
    height: 6,
  };
  const packed = "assets/packed.vfx.json";
  await Bun.write(
    join(root, packed),
    JSON.stringify({
      formatVersion: 2,
      space: "spatial",
      layers: [
        { id: "glow", start: 0, duration: 1, source: { billboard: { frames, review: binding } } },
      ],
    }),
  );
  return { root, packed, page, bytes };
}

describe("reviewed VFX loop", () => {
  let dir: TemporaryFolder | undefined;
  let loop: PublishedLoop;
  beforeAll(async () => {
    dir = await temporaryFolder("takten-bake-loop-");
    loop = await publishLoop(dir.path);
  }, 60_000);
  afterAll(() => dir?.[Symbol.asyncDispose]());

  test("the CLI stages 24 distinct frames at a fixed pivot before MCP approval", async () => {
    const { review, selectedBeforeApproval, sequence } = loop;
    expect(review.source).toBe("disk");
    expect(review.times).toEqual(Array.from({ length: 24 }, (_, i) => i / 24));
    expect(review.pivot).toEqual([48, 48]);
    expect(review.consumers).toContain("src/main.ts");
    expect(review.comparison).toMatchObject({ time: 0.5, maxDarkDelta: 0, maxLightDelta: 0 });
    const proof = await sharp(Buffer.from(review.comparison.png, "base64"))
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(proof.info).toMatchObject({ width: 192, height: 192, channels: 3 });
    const at = (x: number, y: number) => proof.data[(y * 192 + x) * 3]!;
    expect(at(0, 0)).toBe(0);
    expect(at(0, 96)).toBe(255);
    expect(at(48, 48)).toBeGreaterThan(0);
    expect(at(48, 48)).toBeLessThan(255);
    expect(selectedBeforeApproval).toBeFalse();
    expect(sequence.samples.map((s: { time: number }) => s.time)).toEqual(review.times);
    expect(new Set(sequence.samples.map((s: { digest: string }) => s.digest)).size).toBe(24);
  });

  test("MCP preserves the approved generation across retries and rejected bakes", async () => {
    const { root, review, manifest, original, publish, generation } = loop;
    const agent = await connectAgent(root);
    try {
      expect(original).toMatchObject({ status: "published", generation: review.generation });
      expect(await agent.json("vfx.bake", publish)).toEqual(original);
      expect(await agent.call("vfx.bake", { ...publish, fps: 12 })).toMatchObject({
        failed: true,
        text: expect.stringContaining("idempotencyKey"),
      });
      const before = await manifest.text();
      expect(JSON.parse(before).recent).toHaveLength(1);
      expect(JSON.parse(before).accepted[review.slot]).toBe(review.candidateHash);
      const overflow = await agent.call("vfx.bake", { ...request, maxPageSize: 128, maxPages: 1 });
      expect(overflow).toMatchObject({
        failed: true,
        text: expect.stringContaining("atlas pages"),
      });
      const perspective = await agent.call("vfx.bake", {
        ...request,
        fps: 2,
        camera: { position: [0, 0, 10], target: [0, 0, 0], fov: 43 },
      });
      expect(perspective).toMatchObject({
        failed: true,
        text: expect.stringContaining("orthographic"),
      });
      expect(await manifest.text()).toBe(before);
      expect(sha256Hex(await generation.bytes())).toBe(review.candidateHash);
    } finally {
      await agent.client.close();
    }
  }, 60_000);

  test("MCP inspection reports the expired layer without altering the published loop", async () => {
    const { root, review, manifest, generation } = loop;
    const before = await manifest.text();
    const agent = await connectAgent(root);
    try {
      const inspected = await agent.json("vfx.inspect", {
        file,
        width: 96,
        height: 96,
        seed: 42,
        quality: "high",
        times: [0.5, 1],
        rendered: true,
        transparent: true,
      });
      expect(inspected).toMatchObject({
        coverage: { samples: 2, rendered: 1, layers: ["glow"] },
        frames: [
          { rendered: true, layers: ["glow"] },
          {
            rendered: false,
            layers: [],
            omitted: { glow: expect.stringContaining("no active copies") },
          },
        ],
      });
      expect(await manifest.text()).toBe(before);
      expect(sha256Hex(await generation.bytes())).toBe(review.candidateHash);
    } finally {
      await agent.client.close();
    }
  }, 60_000);

  test("portable playback matches the live alpha and phase at every sample", async () => {
    await using dir = await temporaryFolder("takten-bake-playback-");
    const { root, packed } = await importLoop(dir.path, loop);
    const { review } = loop;
    const recipe = join(dir.path, "inspect.json");
    async function alphaFrames(file: string) {
      const input = { ...settings, file, times: review.times, rendered: true, transparent: true };
      await Bun.write(recipe, JSON.stringify(input));
      const result = await engineIn(dir.path, "vfx-inspect", recipe, root, "--json");
      if (result.code) throw Error(result.stderr + result.stdout);
      const frames: { png: string }[] = JSON.parse(result.stdout).result.frames;
      return Promise.all(
        frames.map(({ png }) =>
          sharp(Buffer.from(png, "base64")).extractChannel("alpha").raw().toBuffer(),
        ),
      );
    }
    const live = await alphaFrames(file);
    const playback = await alphaFrames(packed);
    expect(live).toHaveLength(24);
    expect(playback).toHaveLength(24);
    expect(live[0]!.equals(live[23]!)).toBeFalse();
    for (const [i, alpha] of live.entries()) {
      const replay = playback[i]!;
      const mismatch = alpha.findIndex((value, pixel) => Math.abs(value - replay[pixel]!) > 1);
      expect(mismatch, `alpha mismatch in frame ${i}`).toBe(-1);
    }
  }, 60_000);

  test("WeChat ships the reviewed page byte for byte with its owner", async () => {
    await using dir = await temporaryFolder("takten-bake-wechat-");
    const { root, page, bytes } = await importLoop(dir.path, loop);
    const release = await engineIn(dir.path, "build", root, "--target", "wechat", "--json");
    if (release.code) throw Error(release.stderr + release.stdout);
    const { dir: out, effectPages } = JSON.parse(release.stdout).result;
    expect(effectPages).toMatchObject([{ asset: page, owners: ["assets/packed.vfx.json#glow"] }]);
    expect(await Bun.file(join(out, effectPages[0].path)).bytes()).toEqual(new Uint8Array(bytes));
  }, 60_000);
});

test("editor and MCP review the same unsaved effect and reject a changed dependency at publication", async () => {
  await using dir = await temporaryFolder("takten-bake-session-");
  const root = await fixture(dir.path);
  const tools = await openTestTools(root);
  const editor = await openEditor(tools.host, 0);
  const agent = await connectAgent(root);
  const post = (input: object) =>
    fetch(new URL("/api/content/vfx-bake", editor.url), {
      method: "POST",
      body: JSON.stringify(input),
      headers: {
        "Content-Type": "application/json",
        Origin: new URL(editor.url).origin,
        Authorization: "Bearer " + editor.token,
      },
    });
  try {
    const edited = { ...layer, keys: { scale: { 0: 3 } } };
    const changed = await agent.call("edit", {
      commands: [{ name: "data.set", input: { file, path: ["layers"], value: [edited] } }],
    });
    if (changed.failed) throw Error(changed.text);
    const input = { ...request, fps: 2 };
    const response = await post(input);
    if (!response.ok) throw Error(await response.text());
    const review = await response.json();
    expect(review.source).toBe("session");
    expect(review.inputs[file]).not.toBe(sha256Hex(await Bun.file(join(root, file)).bytes()));
    const mcp = await agent.client.callTool({ name: "vfx.bake", arguments: input });
    expect(mcp.structuredContent).toMatchObject({
      candidateHash: review.candidateHash,
      revision: review.revision,
    });
    expect(mcp.content).toContainEqual(
      expect.objectContaining({ type: "image", mimeType: "image/png" }),
    );
    const publish = {
      ...input,
      accept: {
        candidateHash: review.candidateHash,
        expectedRevision: review.revision,
        idempotencyKey: "editor",
      },
    };
    const texture = join(root, "assets/glow.png");
    const previous = await Bun.file(texture).bytes();
    await Bun.write(texture, await sharp(previous).flop().png().toBuffer());
    const stale = await post(publish);
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain("assets/glow.png");
    expect(await Bun.file(join(root, review.manifest)).exists()).toBeFalse();
    const fresh = await post(input);
    if (!fresh.ok) throw Error(await fresh.text());
    const next = await fresh.json();
    const published = await post({
      ...input,
      accept: {
        ...publish.accept,
        candidateHash: next.candidateHash,
        expectedRevision: next.revision,
      },
    });
    if (!published.ok) throw Error(await published.text());
    expect(await published.json()).toMatchObject({
      status: "published",
      generation: next.generation,
    });
    expect((await Bun.file(join(root, file)).json()).layers).toEqual([layer]);
  } finally {
    await agent.client.close();
    await editor.stop?.();
    await tools.dispose();
  }
}, 60_000);

test("cancelled, read-only and competing swaps preserve the previous complete generation", async () => {
  await using dir = await temporaryFolder("takten-bake-swap-");
  const root = dir.path;
  const curve = "assets/heat.curve.json";
  const text = '[{"t":0,"v":1}]';
  await Bun.write(join(root, curve), text);
  const documents = await ProjectDocuments.open(
    { root, assetsDir: join(root, "assets") },
    { registry: new ComponentRegistry() },
    () => undefined,
  );
  const { source, revision } = await documents.snapshot();
  const signal = new AbortController().signal;
  async function prepare(name: string) {
    const { slot, previous } = bakeDestination(root, file, ["plume"]);
    const requestHash = sha256Hex(name);
    const generation = await stageBake(
      root,
      { slot, previous, source, revision, requestHash, inputs: { [curve]: sha256Hex(text) } },
      { name },
      signal,
    );
    return {
      source,
      expectedRevision: revision,
      idempotencyKey: name,
      requestHash,
      candidateHash: generation.candidateHash,
    };
  }
  const original = await documents.publishBake(await prepare("initial"), signal);
  const path = join(root, original.manifest);
  const before = await Bun.file(path).text();
  const a = await prepare("a");
  const b = await prepare("b");
  await expect(documents.publishBake(a, AbortSignal.abort())).rejects.toThrow();
  await chmod(path, 0o444);
  await expect(documents.publishBake(a, signal)).rejects.toThrow("read-only");
  await chmod(path, 0o644);
  await Bun.write(join(root, curve), '[{"t":0,"v":2}]');
  await expect(documents.publishBake(a, signal)).rejects.toThrow(curve);
  expect(await Bun.file(path).text()).toBe(before);
  await Bun.write(join(root, curve), text);
  const competing = await Promise.allSettled([
    documents.publishBake(a, signal),
    documents.publishBake(b, signal),
  ]);
  expect(competing.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  expect((await Bun.file(path).json()).recent).toHaveLength(2);
  expect(sha256Hex(await Bun.file(join(root, original.generation)).bytes())).toBe(
    original.candidateHash,
  );
  for (let i = 0; i < 254; i++) {
    await documents.publishBake(await prepare("next-" + i), signal);
  }
  const latest = await documents.publishBake(await prepare("latest"), signal);
  expect(await Bun.file(join(root, original.generation)).exists()).toBeFalse();
  expect(sha256Hex(await Bun.file(join(root, latest.generation)).bytes())).toBe(
    latest.candidateHash,
  );
  const retained = await documents.publishBake(a, signal);
  expect(sha256Hex(await Bun.file(join(root, retained.generation)).bytes())).toBe(a.candidateHash);
}, 30_000);
