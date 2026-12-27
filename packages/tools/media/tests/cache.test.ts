import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { cached } from "../src/cache";
import { testProjects } from "./project";

const project = testProjects();
const models = { use: "@takten/media/models" };
const ramp = Bun.file(join(import.meta.dir, "fixtures/gangway.glb"));

test("a damaged model cache entry regenerates the descriptor and its resources", async () => {
  const {
    root,
    assets,
    project: game,
  } = await project("repair", models, {
    "assets/ramp.glb": await ramp.bytes(),
  });
  const read = async () => {
    const file = (await assets.readImport(game, "ramp.glb"))!;
    return { descriptor: await file.content.json(), resources: file.siblings };
  };
  const expected = await read();
  const directory = join(root, ".takten/cache/media");
  const name = readdirSync(directory).find((file) => !file.endsWith(".lock"))!;
  await Bun.write(join(directory, name), "truncated");
  expect(await read()).toEqual(expected);
  expect(await read()).toEqual(expected);
});

test("isolated collision candidates stay private and budget reports follow a renamed recipe", async () => {
  const recipe = await Bun.file(join(import.meta.dir, "fixtures/gangway.collision.json")).json();
  const { root, build, generate } = await project(
    "geometry",
    { use: "@takten/media/collision" },
    {
      "collision/gangway.glb": await ramp.bytes(),
      "gangway.collision.json": JSON.stringify({ ...recipe, limits: { vertices: 3 } }),
    },
  );
  const modules = await Effect.runPromise(build.generateModules(undefined, "isolated"));
  expect(modules.get("collision")).toContain("gangway");
  expect(existsSync(join(root, ".takten/cache/media"))).toBeFalse();
  await expect(generate()).rejects.toThrow("gangway.collision.json: gangway vertices");
  await rename(join(root, "gangway.collision.json"), join(root, "deck.collision.json"));
  await expect(generate()).rejects.toThrow("deck.collision.json: gangway vertices");
});

test("an aborted media producer cannot publish its output or displace a waiting producer", async () => {
  const { project: game } = await project("cancellation", models, {});
  const source = await ramp.bytes();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const controller = new AbortController();
  const cancelled = cached(
    game,
    "models",
    source,
    {},
    async () => {
      started.resolve();
      await resume.promise;
      return Uint8Array.of(1);
    },
    controller.signal,
  );
  await Promise.race([started.promise, cancelled]);
  const next = () => cached(game, "models", source, {}, async () => Uint8Array.of(2));
  const waiter = next();
  controller.abort();
  resume.resolve();
  await expect(cancelled).rejects.toThrow();
  expect(await waiter).toEqual(Uint8Array.of(2));
  expect(await next()).toEqual(Uint8Array.of(2));
});
