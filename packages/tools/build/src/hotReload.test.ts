import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostEffect, ENGINE_ROOT, openWebView } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";
import sharp from "sharp";

import { buildTools, replayHeadless, startDevServer } from "./index";
import { steadyAddress } from "./steadyAddress";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-hot-test-"));
});
afterAll(async () => {
  await rm(temp, { recursive: true, force: true });
});

const picture = (color: string) =>
  sharp({ create: { width: 64, height: 64, channels: 3, background: color } })
    .png()
    .toBuffer();

/** A new project in `takten dev`, and a page that plays it. */
async function play(name: string, files: Record<string, string> = {}, config = {}) {
  const root = join(temp, name);
  await rm(root, { recursive: true, force: true });
  await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), root, { recursive: true });
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name, ...config }));
  for (const [path, text] of Object.entries(files)) await Bun.write(join(root, path), text);
  await Bun.write(join(root, "assets/player.png"), await picture("#ff0000"));
  const hostScope = Scope.makeUnsafe();
  const host = await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      yield* created.project.open(root);
      return created;
    }).pipe(Scope.provide(hostScope)),
  );
  const address = await steadyAddress("localhost");
  const serve = async (scene?: string) => {
    const devScope = Scope.makeUnsafe();
    const options = { port: 0, hostname: "localhost", watchEngine: false, onError() {}, scene };
    const server = await Effect.runPromise(
      startDevServer(host, options).pipe(Scope.provide(devScope)),
    );
    address.leadTo(Number(new URL(server.url).port));
    return {
      stop: () => Effect.runPromise(Scope.close(devScope, Exit.void)),
    };
  };
  let server = await serve();
  const view = await openWebView({ width: 400, height: 300 });
  const evaluate = <T>(code: string) => view.evaluate(code) as Promise<T>;
  const until = async (code: string) => {
    const deadline = Date.now() + 20_000;
    while (!(await evaluate<boolean>(`Boolean(${code})`).catch(() => false))) {
      if (Date.now() < deadline) {
        await Bun.sleep(10);
        continue;
      }
      // What the page is instead: one that failed to build has a title and no game, one that plays shows its errors.
      const shown = await evaluate(
        `document.title + " (" + document.readyState + ") " + (document.getElementById("engine-error")?.textContent ?? "")`,
      );
      throw new Error(`the page never had ${code}: ${String(shown)}`);
    }
  };
  // Set when the game is running, which is after a replay.
  await view.navigate(`http://localhost:${address.port}/?debug`);
  await until("globalThis.engine");
  return {
    root,
    view,
    evaluate,
    until,
    step: () => evaluate<number>("engine.app.stepIndex"),
    /** Stops the server, and starts one for `scene` in its place. */
    async serveAgain(scene: string) {
      await evaluate("void (globalThis.isOld = true)");
      await server.stop();
      server = await serve(scene);
      await until("!globalThis.isOld && globalThis.engine");
    },
    mark: () => evaluate("void (globalThis.isMarked = true)"),
    isMarked: () => evaluate<boolean>("globalThis.isMarked === true"),
    /** Saves a file, and waits for the page that has it. */
    async save(path: string, change: (text: string) => string) {
      const file = Bun.file(join(root, path));
      await evaluate("void (globalThis.isOld = true)");
      await Bun.write(file, change(await file.text()));
      await until("!globalThis.isOld && globalThis.engine");
    },
    /** The run as the page would take it along, played without a screen by a game that starts now. */
    async replay() {
      const run = await evaluate<string>(`engineHot.keep(), sessionStorage.getItem("engine.run")`);
      return Effect.runPromise(replayHeadless(host, Buffer.from(run, "base64")));
    },
    async [Symbol.asyncDispose]() {
      view.close();
      address.close();
      await server.stop();
      await Effect.runPromise(Scope.close(hostScope, Exit.void));
    },
  };
}

test("after a change of a scene the game is where it was, as if it had been played with that scene", async () => {
  await using game = await play("scene");
  // In one go, so that the key is down for 30 steps however busy the computer is.
  await game.evaluate(`(() => {
    const key = (type) => dispatchEvent(new KeyboardEvent(type, { code: "KeyD" }));
    key("keydown");
    engine.app.stepN(30);
    key("keyup");
    engine.app.stepN(90);
  })()`);
  const before = await game.step();
  await game.save("scenes/main.scene", (text) =>
    text.replace(
      '"prefab": "prefabs/player"',
      '"prefab": "prefabs/player", "overrides": {"player": {"Transform2D": {"y": 50}}}',
    ),
  );
  expect(await game.step()).toBeGreaterThanOrEqual(before);
  expect(await game.replay()).toMatchObject({ diverged: false });
  // The run is there before it is drawn.
  await game.evaluate(
    "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(0))))",
  );
  const picture = sharp(await (await game.view.screenshot()).bytes());
  const { width = 0, height = 0 } = await picture.metadata();
  const { data } = await picture.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const red = Array.from({ length: width * height }, (_, i) => i).filter(
    (i) => (data[i * 3] as number) > 200 && (data[i * 3 + 1] as number) < 60,
  );
  if (red.length === 0) {
    const colors = new Map<string, number>();
    for (let i = 0; i < data.length; i += 3) {
      const color = data.subarray(i, i + 3).toString("hex");
      colors.set(color, (colors.get(color) ?? 0) + 1);
    }
    const most = [...colors].sort(([, a], [, b]) => b - a).slice(0, 5);
    const page = await game.evaluate(`({
      title: document.title,
      error: document.getElementById("engine-error")?.textContent,
      step: globalThis.engine?.app.stepIndex,
      loadedMsAgo: Math.round(performance.now()),
    })`);
    throw new Error(`nothing is red: ${JSON.stringify({ width, height, most, page })}`);
  }
  const at = (value: (i: number) => number) =>
    red.reduce((sum, i) => sum + value(i), 0) / red.length;
  // It walked to the right, and starts lower now.
  expect(at((i) => i % width) / width).toBeGreaterThan(0.6);
  expect(at((i) => Math.floor(i / width)) / height).toBeGreaterThan(0.6);
});

test("an error in a step goes away with its cause, and the game goes on at that step", async () => {
  await using game = await play("error");
  // Past that step however busy the computer is, so the page that gets the error fails in the replay of the run.
  await game.evaluate("engine.app.stepN(100)");
  const bug = `throw new Error("the lid is stuck");`;
  const main = Bun.file(join(game.root, "src/main.ts"));
  await game.evaluate("void (globalThis.isOld = true)");
  await Bun.write(
    main,
    (await main.text()).replace(
      "const move = input.vector",
      `if (app.stepIndex === 50) { ${bug} }\n        const move = input.vector`,
    ),
  );
  await game.until(`!globalThis.isOld && document.getElementById("engine-error")`);
  await game.save("src/main.ts", (text) => text.replace(bug, ""));
  expect(await game.step()).toBeGreaterThanOrEqual(100);
  expect(await game.replay()).toMatchObject({ diverged: false });
});

test("a build that fails in between does not end the run, but loading the page does", async () => {
  await using game = await play("broken");
  await game.evaluate("engine.app.stepN(100)");
  const main = join(game.root, "src/main.ts");
  const good = await Bun.file(main).text();
  await Bun.write(main, `${good}\nconst = ;`);
  await game.until(`document.title === "Build failed"`);
  await Bun.write(main, good);
  await game.until("globalThis.engine");
  expect(await game.step()).toBeGreaterThanOrEqual(100);
  await game.evaluate("location.reload()");
  await game.until("globalThis.engine && engine.app.stepIndex < 100");
});

test("a changed picture shows in the running page, and the simulation does not notice", async () => {
  await using game = await play("picture");
  // Recorded like any others.
  await game.evaluate("engine.app.stepN(600)");
  await game.mark();
  const before = await game.step();
  await Bun.write(join(game.root, "assets/player.png"), await picture("#00ff00"));
  const isGreen = async () => {
    const shown = sharp(await (await game.view.screenshot()).bytes());
    const data = await shown.removeAlpha().raw().toBuffer();
    return data.some((red, i) => i % 3 === 0 && red < 60 && (data[i + 1] as number) > 200);
  };
  for (const deadline = Date.now() + 20_000; !(await isGreen()); await Bun.sleep(20)) {
    if (Date.now() > deadline) throw new Error("the page never showed the new picture");
  }
  expect(await game.isMarked()).toBe(true);
  expect(await game.step()).toBeGreaterThan(before);
  // It has the hash of every step, and plays with the new picture from the start.
  expect(await game.replay()).toMatchObject({ diverged: false });
});

test("a changed page of a bitmap font loads the page again, once, and the game goes on", async () => {
  const fnt = `page id=0 file="player.png"`;
  await using game = await play("font-page", { "assets/digits.fnt": fnt });
  await game.evaluate("engine.app.stepN(100)");
  await game.evaluate("void (globalThis.isOld = true)");
  await Bun.write(join(game.root, "assets/player.png"), await picture("#00ff00"));
  await game.until("!globalThis.isOld && globalThis.engine");
  expect(await game.step()).toBeGreaterThanOrEqual(100);
  await game.mark();
  // Far longer than a change takes to arrive.
  await Bun.sleep(700);
  expect(await game.isMarked()).toBe(true);
});

test("what an import writes is no change of its own", async () => {
  const plugin = `import { join } from "node:path";
import { BuildServiceKey } from "@takten/build";
import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";
export default definePlugin({
  name: "upper",
  requires: [BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const build = yield* BuildServiceKey;
        yield* build.before("upper", async ({ root }) => {
          const text = (await Bun.file(join(root, "art/a.txt")).text()).toUpperCase();
          const out = Bun.file(join(root, "assets/a.txt"));
          if (!(await out.exists()) || (await out.text()) !== text) await Bun.write(out, text);
        });
      }),
    ),
});
`;
  const files = { "plugins/upper.ts": plugin, "art/a.txt": "egg" };
  await using game = await play("import", files, { plugins: [{ use: "./plugins/upper.ts" }] });
  const imported = () => Bun.file(join(game.root, "assets/a.txt")).text();
  expect(await imported()).toBe("EGG");
  await game.save("art/a.txt", () => "nest");
  expect(await imported()).toBe("NEST");
  await game.mark();
  // Far longer than a change takes to arrive.
  await Bun.sleep(700);
  expect(await game.isMarked()).toBe(true);
});

test("with other components the game starts over", async () => {
  await using game = await play("layout");
  await game.evaluate("engine.app.stepN(100)");
  await game.save("src/main.ts", (text) => text.replace("maxEntities: 1024", "maxEntities: 2048"));
  expect(await game.step()).toBeLessThan(100);
});

test("a server that is started again goes on with the game, but not in another scene", async () => {
  const scene = "scenes/main.scene";
  await using game = await play("other-scene");
  await game.evaluate("engine.app.stepN(100)");
  await game.serveAgain(scene);
  expect(await game.step()).toBeLessThan(100);
  await game.evaluate("engine.app.stepN(100)");
  await game.serveAgain(scene);
  expect(await game.step()).toBeGreaterThanOrEqual(100);
});
