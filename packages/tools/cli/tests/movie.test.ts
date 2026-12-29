import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { MovieResult } from "@takten/build/play";
import { temporaryFolder } from "@takten/tools-host";
import { engineIn } from "./testbed";

const file = "assets/take.timeline.json";
const take = {
  formatVersion: 1,
  duration: 8,
  spatial: {
    stepRate: 60,
    scene: { id: "main" },
    shots: [{ time: 0, id: "shot", camera: "wide" }],
  },
  tracks: Object.entries({ x: 0, y: 0, z: 5, targetX: 0, targetY: 0, targetZ: 0, fovY: 60 }).map(
    ([property, value]) => ({
      target: { kind: "camera3d", id: "wide", property },
      keys: { 0: value },
    }),
  ),
  cues: [3, 7].map((time) => ({
    time,
    target: { kind: "audio", property: "play", id: "tick.wav" },
  })),
};

const game = (stepRate: number) => `
import { animationPlugin, Animations, timelineCueSound } from "@takten/animation";
import { Assets, assetsPlugin } from "@takten/assets";
import { audioPlugin, emitSound } from "@takten/audio";
import { webAudio } from "@takten/audio-webaudio";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { graphics3D, Model3D, Primitive3D } from "@takten/graphics3d";
import { Platform } from "@takten/platform";
import { pixiRender } from "@takten/render-pixi";
import { defineScene } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, transform3D, transformPlugin, Transform3D } from "@takten/transform";
import { Effect } from "effect";

export const scenes = [defineScene({ id: "main", layout: "scenes/main.scene" })];
export const inputs = [];
export const configure = (options) => Effect.gen(function* () {
  const platform = yield* Platform;
  return createApp({ ...options, stepRate: ${stepRate} })
    .use(transformPlugin).use(transform3D()).use(assetsPlugin).use(spritePlugin)
    .use(cameraPlugin).use(graphics3D()).use(animationPlugin({ readText: platform.fetchText }))
    .use(audioPlugin({ backend: webAudio() })).use(pixiRender())
    .use({
      name: "movie",
      build(builder) {
        builder.system("update", "move", app => {
          const { world } = app;
          const assets = app.get(Assets);
          const library = app.get(Animations);
          const take = library.timeline("take.timeline.json");
          app.onDispose(library.bindSpatialSequence(take, () => app.stepIndex));
          const camera = world.spawn();
          addTransform3D(world, camera, { z: 5 });
          world.add(camera, Camera3D, {});
          const ramp = world.spawn();
          addTransform3D(world, ramp, { y: -1 });
          world.add(ramp, Model3D, { source: assets.declare("model3d", "ramp.glb"), visible: false });
          const actor = world.spawn();
          addTransform3D(world, actor, { x: -1 });
          world.add(actor, Primitive3D, {});
          return () => {
            const step = app.stepIndex + 1;
            // Showing a cold model on a captured step requires a draw after its file arrives.
            if (step === 4) world.set(ramp, Model3D, { visible: true });
            world.set(actor, Transform3D, { x: step / 4 - 1 });
            for (const event of library.spatialSequenceOf(take).eventsAt(step)) {
              if (event.kind === "cue") emitSound(world, assets.byPath("sound", timelineCueSound(event)));
            }
          };
        });
      },
    });
});
`;

async function project(root: string, stepRate = 60) {
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({
      name: "movie",
      startScene: { id: "main" },
      plugins: [{ use: "@takten/media/models" }],
    }),
  );
  await Bun.write(join(root, "src/main.ts"), game(stepRate));
  await Bun.write(
    join(root, "src/authoring.ts"),
    `
    import { animationKinds, authoring } from "@takten/animation/authoring";
    import { ComponentRegistry } from "@takten/scene";
    import { authoring as transform } from "@takten/transform/authoring";
    import { authoring as sprite } from "@takten/sprite/authoring";
    export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, sprite, authoring);
    export const dataKinds = animationKinds({ registry });
  `,
  );
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(
    join(root, "assets/ramp.glb"),
    Bun.file(new URL("../../media/tests/fixtures/gangway.glb", import.meta.url)),
  );
  await Bun.write(
    join(root, file),
    JSON.stringify({ ...take, spatial: { ...take.spatial, stepRate } }),
  );
}

test("movie refuses a stale source and invalid cadence before starting a renderer", async () => {
  await using temp = await temporaryFolder("takten-movie-input-");
  await project(temp.path);
  const args = ["movie", "--source", "disk", "--sequence", file, "--out", "test.mp4", "--json"];
  const stale = await engineIn(temp.path, ...args, "--expected-revision", "stale");
  expect(stale.code).toBe(1);
  expect(stale.stdout).toContain("stale disk revision");
  const fast = await engineIn(temp.path, ...args, "--fps", "61");
  expect(fast.code).toBe(2);
  expect(fast.stdout).toContain("60 Hz");
  expect(await readdir(temp.path)).not.toContain("test.mp4");
}, 60_000);

function writeImpulse(root: string) {
  const impulse = new Float32Array(480);
  impulse[0] = 0.5;
  const wav = Bun.spawnSync(
    ["ffmpeg", "-v", "error", "-f", "f32le", "-ar", "48000", "-i", "pipe:0", "assets/tick.wav"],
    {
      cwd: root,
      stdin: new Uint8Array(impulse.buffer),
    },
  );
  expect(wav.exitCode).toBe(0);
}

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a movie defaults to the sequence clock below 30 Hz but rejects explicit oversampling",
  async () => {
    await using temp = await temporaryFolder("takten-movie-rate-");
    await project(temp.path, 24);
    writeImpulse(temp.path);
    const args = ["movie", "--sequence", file, "--out", "test.mp4", "--size", "192x108", "--json"];
    const fast = await engineIn(temp.path, ...args, "--fps", "30");
    expect(fast.code).toBe(2);
    expect(fast.stdout).toContain("24 Hz");
    const result = await engineIn(temp.path, ...args);
    if (result.code !== 0) throw new Error(result.stderr + result.stdout);
    const movie = JSON.parse(result.stdout).result as MovieResult;
    expect(movie.fps).toBe(24);
    expect(movie.pictures.map((p) => p.step)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(movie.samples).toBe(16_000);
  },
  60_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a movie preserves cues between pictures and after the last picture",
  async () => {
    await using temp = await temporaryFolder("takten-movie-output-");
    await project(temp.path);
    writeImpulse(temp.path);
    const args = [
      "movie",
      "--source",
      "disk",
      "--sequence",
      file,
      "--out",
      "test.mp4",
      "--size",
      "192x108",
      "--json",
    ];
    const result = await engineIn(temp.path, ...args);
    if (result.code !== 0) throw new Error(result.stderr + result.stdout);
    const movie = JSON.parse(result.stdout).result as MovieResult;
    expect(movie.pictures.map((p) => p.step)).toEqual([0, 2, 4, 6]);
    expect(new Set(movie.pictures.map((p) => p.hash)).size).toBe(4);
    expect(movie.onsets.map((o) => [o.step, o.sample])).toEqual([
      [3, 2400],
      [7, 5600],
    ]);
    expect(movie.samples).toBe(6400);
    const decoded = Bun.spawnSync([
      "ffmpeg",
      "-v",
      "error",
      "-i",
      movie.path,
      "-vn",
      "-ac",
      "1",
      "-f",
      "f32le",
      "pipe:1",
    ]);
    expect(decoded.exitCode).toBe(0);
    const pcm = new Float32Array(
      decoded.stdout.buffer,
      decoded.stdout.byteOffset,
      decoded.stdout.byteLength / 4,
    );
    for (const onset of movie.onsets) {
      const window = pcm.subarray(onset.sample - 100, onset.sample + 100);
      expect(window.indexOf(Math.max(...window))).toBe(100);
      expect(window[100]).toBeGreaterThan(0.01);
    }
    const conflict = await engineIn(temp.path, ...args);
    expect(conflict.code).toBe(1);
    expect(conflict.stdout).toContain("already exists");
  },
  60_000,
);
