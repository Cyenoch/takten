import { expect, test } from "bun:test";
import { chmodSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { bindLayer, bindingPose, paintWeights } from "@takten/animation/editing";
import { parseSkin, serializeSkin } from "@takten/animation/documents";
import { savedBuildInputs } from "@takten/build";
import { stringifyCanonical } from "@takten/scene";
import type { Problem } from "@takten/tools-host";
import { AsepriteFile, createPixels } from "aseprite-io";
import { testProjects } from "./project";
import { drawing } from "./refusedImport";

const newProject = testProjects();
const plugin = { use: "@takten/media/aseprite" };
const source = "art/hero.aseprite";
const clip = "assets/hero.aseprite/run.clip.json";
const authoring = `import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { animationKinds } from "@takten/animation/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, sprite);
export const dataKinds = animationKinds({ registry });
`;

function interrupt(root: string) {
  const child = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "interruptImport.ts"),
    root,
  ]);
  expect(child.exitCode, child.stderr.toString()).toBe(42);
}

test("the first saved build after an interrupted import restores the accepted revision", async () => {
  const original = drawing(50, 100);
  const game = await newProject("resume", plugin, {
    [source]: original,
    "src/authoring.ts": authoring,
  });
  const { root } = game;
  const read = (path: string) => readFileSync(join(root, path));
  await game.generate();
  const edited = JSON.parse(read(clip).toString());
  edited.markers = { hit: { keys: { "0.1": "strike" } } };
  await Bun.write(join(root, clip), JSON.stringify(edited));
  const { files, outDir } = await game.run("web");
  const delivered = () =>
    files.map(({ path }) => Bun.SHA256.hash(readFileSync(join(outDir, path)), "hex"));
  const prior = delivered();
  const frame = "assets/hero.aseprite/run/0.png";
  const before = [clip, frame].map(read);
  await Bun.write(join(root, source), drawing(10, 50, 100));
  interrupt(root);
  expect(read(clip)).not.toEqual(before[0]);
  expect(read(frame)).not.toEqual(before[1]);
  expect(delivered()).toEqual(prior);

  await Bun.write(join(root, source), original);
  const inputs = savedBuildInputs(game.project);
  await game.run("web", undefined, {
    recordImport: inputs.recordImport,
    verifyInputs: inputs.verify,
  });
  expect([clip, frame].map(read)).toEqual(before);
  expect(inputs.receipt).toEqual(savedBuildInputs(game.project).receipt);
}, 60_000);

test.each([source, clip])(
  "recovery does not accept an unrelated save to %s after capture",
  async (file) => {
    const original = drawing(50, 100);
    const game = await newProject(file === source ? "new-source" : "new-edit", plugin, {
      [source]: original,
      "src/authoring.ts": authoring,
    });
    const path = (file: string) => join(game.root, file);
    await game.generate();
    const accepted = await Bun.file(path(clip)).json();
    await Bun.write(path(source), drawing(10, 50, 100));
    interrupt(game.root);
    if (file === clip) await Bun.write(path(source), original);
    const inputs = savedBuildInputs(game.project);
    const external =
      file === source
        ? original
        : stringifyCanonical({
            ...accepted,
            markers: { hit: { keys: { "0.1": "artist" } } },
          });
    await Bun.write(path(file), external);
    await expect(
      game.run("web", undefined, {
        recordImport: inputs.recordImport,
        verifyInputs: inputs.verify,
      }),
    ).rejects.toThrow("stale input: " + file);
    expect(readFileSync(path(file))).toEqual(Buffer.from(external));
  },
  60_000,
);

test("a stale or read-only recovery target blocks the entire revision before any write", async () => {
  const original = drawing(50, 100);
  const game = await newProject("preflight", plugin, {
    [source]: original,
    "src/authoring.ts": authoring,
  });
  const file = join(game.root, clip);
  const frame = join(game.root, "assets/hero.aseprite/run/0.png");
  const revision = () => [readFileSync(file), readFileSync(frame)];
  await game.generate();
  const accepted = revision();
  await Bun.write(join(game.root, source), drawing(10, 100));
  interrupt(game.root);
  const pending = revision();
  await Bun.write(join(game.root, source), original);

  // The build captured the clip before replacement and the frame after replacement.
  await Bun.write(file, accepted[0]!);
  const inputs = savedBuildInputs(game.project);
  await Bun.write(file, pending[0]!);
  await expect(
    game.run("web", undefined, {
      recordImport: inputs.recordImport,
      verifyInputs: inputs.verify,
    }),
  ).rejects.toThrow("stale input: " + clip);
  expect(revision()).toEqual(pending);

  chmodSync(file, 0o444);
  try {
    await expect(game.generate()).rejects.toThrow(/read-only/);
    expect(revision()).toEqual(pending);
  } finally {
    chmodSync(file, 0o644);
  }
  await game.generate();
  expect(revision()).toEqual(accepted);
}, 60_000);

test("a read-only frame blocks deletion before other files change on publish and recovery", async () => {
  const original = drawing(50);
  const game = await newProject("locked-frame", plugin, {
    [source]: original,
    "src/authoring.ts": authoring,
  });
  const file = join(game.root, clip);
  const locked = join(game.root, "assets/hero.aseprite/run/1.png");
  const last = join(game.root, "assets/hero.aseprite/run/2.png");
  async function refuseDeletion() {
    // Even rolling back a replacement would invalidate an editor's open file.
    const identities = () => [file, last].map((path) => statSync(path).ino);
    const before = identities();
    chmodSync(locked, 0o444);
    try {
      await expect(game.generate()).rejects.toThrow(/1.png is read-only/);
      expect(identities()).toEqual(before);
    } finally {
      chmodSync(locked, 0o644);
    }
  }
  await game.generate();
  await Bun.write(join(game.root, source), drawing(20, 50, 100));
  interrupt(game.root);
  await Bun.write(join(game.root, source), original);
  await refuseDeletion();
  await game.generate();

  await Bun.write(join(game.root, source), drawing(20, 50, 100));
  await game.generate();
  await Bun.write(join(game.root, source), original);
  await refuseDeletion();
}, 60_000);

test.each(["untagged", "mixed"])(
  "%s pictures retain their bindings across drawing revisions",
  async (mode) => {
    function art(...shades: number[]) {
      const file = new AsepriteFile(1, 1, "rgba");
      const layer = file.addLayer("body");
      const frames = mode === "mixed" ? [...shades, 150, 200] : shades;
      for (const red of frames) {
        file.setCel(layer, file.addFrame(100), createPixels([red, 0, 0, 255], 1, 1, "rgba"));
      }
      if (mode === "mixed") file.addTag("run", shades.length, shades.length + 1);
      return file.write();
    }
    const texture = "hero.aseprite/0.png";
    const game = await newProject(mode, plugin, {
      [source]: art(50, 100),
      "src/authoring.ts": authoring,
      "assets/hero.skinset.json": JSON.stringify({ parts: { body: { texture } } }),
    });
    await game.generate();
    const image = () => readFileSync(join(game.root, "assets", texture));
    const before = image();
    const replace = (bytes: Uint8Array) => Bun.write(join(game.root, source), bytes);
    for (const changed of [art(100), art(10, 50, 100), art(100, 50)]) {
      await replace(changed);
      await expect(game.generate()).rejects.toThrow(/hero.skinset.json.*body.*0.png/);
      expect(image()).toEqual(before);
    }
    await replace(art(50, 100, 50));
    await game.generate();
    expect(image()).toEqual(before);
    await replace(art(55, 100, 50));
    await game.generate();
    expect(image()).not.toEqual(before);
  },
  60_000,
);

test("loss preview keeps the last playable arm and outfit when their frame disappears", async () => {
  const texture = "hero.aseprite/run/1.png";
  const idle = "hero.aseprite/run/0.png";
  const skin = "assets/arm.skin.json";
  const outfit = "assets/hero.skinset.json";
  const arm = bindLayer(
    {
      texture,
      width: 4,
      height: 4,
      bones: {
        shoulder: { x: 0, y: 2, endX: 2, endY: 2 },
        elbow: { parent: "shoulder", x: 2, y: 2, endX: 4, endY: 2 },
      },
      layers: { cuff: { texture, order: 1, x: 2, y: 1 } },
    },
    [0, 0, 2, 0, 4, 0, 4, 4, 2, 4, 0, 4],
  );
  const painted = paintWeights(arm, ["v1"], "elbow", 0.8);
  const game = await newProject("outfit", plugin, {
    [source]: drawing(50, 100),
    "src/authoring.ts": authoring,
    [skin]: serializeSkin(painted, skin),
    [outfit]: JSON.stringify({ parts: { face: { texture }, body: { texture: idle } } }),
  });
  await game.generate();
  const read = (path: string) => readFileSync(join(game.root, path));
  const accepted = () => [clip, "assets/" + texture, "assets/" + idle, skin, outfit].map(read);
  const before = accepted();
  await Bun.write(join(game.root, source), drawing(30));
  const problems: Problem[] = [];
  await game.generate((issues) => problems.push(...issues));
  expect(problems.map(({ file, path }) => [file, path])).toEqual([
    [skin, "/binding/texture"],
    [skin, "/binding/layers/cuff/texture"],
    [outfit, "/parts/face/texture"],
  ]);
  await expect(game.run("web")).rejects.toThrow(/arm.skin.json.*hero.aseprite\/run\/1.png/);
  expect(accepted()).toEqual(before);
  const restored = parseSkin(read(skin).toString(), skin);
  expect(bindingPose(restored, { elbow: Math.PI / 2 }).vertices).toEqual(
    bindingPose(painted, { elbow: Math.PI / 2 }).vertices,
  );

  // The old path still exists after insertion, but points at a different expression.
  await Bun.write(join(game.root, source), drawing(50, 75, 100));
  await expect(game.generate()).rejects.toThrow(/arm.skin.json.*1.png.*2.png/);
  expect(accepted()).toEqual(before);

  // Deleting the first frame shifts the surviving one into the same numbered slot.
  await Bun.write(join(game.root, source), drawing(100));
  await expect(game.generate()).rejects.toThrow(/hero.skinset.json.*0.png/);
  expect(accepted()).toEqual(before);

  await Bun.write(join(game.root, source), drawing(55, 100));
  const artifacts = async (target: "web" | "wechat" | "douyin") => {
    const { files, outDir } = await game.run(target);
    return [clip, skin, outfit, "assets/" + texture].map((file) => {
      const output = files.find(({ asset }) => "assets/" + asset === file);
      if (!output) throw new Error(`${target} omitted ${file}`);
      return readFileSync(join(outDir, output.path));
    });
  };
  const web = await artifacts("web");
  expect(JSON.parse(web[0]!.toString())).toMatchObject({
    kind: "clip",
    tracks: { "Sprite.texture": { keys: { "0.1": texture } } },
  });
  expect(await artifacts("wechat")).toEqual(web);
  expect(await artifacts("douyin")).toEqual(web);
}, 60_000);
