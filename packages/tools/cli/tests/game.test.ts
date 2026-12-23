import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { openWebView } from "@takten/tools-host";
import sharp from "sharp";

import { cliIn, configure, eventually, finish, PIPES } from "./testbed";

setDefaultTimeout(60_000);

/** Outside the repository: nothing may depend on its node_modules. */
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-cli-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, succeed, newProject } = cliIn(() => temp);

test("takten run: the hash depends on the steps and the seed, and on nothing else", async () => {
  const project = await newProject("run");
  const run = (steps: number, seed: number) =>
    succeed("run", project, "--steps", `${steps}`, "--seed", `${seed}`);
  const first = await run(60, 7);
  expect(first).toMatch(/^step 60 hash [0-9a-f]{8}\n$/);
  expect(await run(60, 7)).toBe(first);
  const hash = (line: string) => line.trim().split(" ").pop();
  expect(hash(await run(59, 7))).not.toBe(hash(first));
  expect(hash(await run(60, 8))).not.toBe(hash(first));
});

test("takten run: only the result is on standard output", async () => {
  const project = await newProject("run-output");
  const main = join(project, "src/main.ts");
  await Bun.write(
    main,
    `import { logger } from "@takten/log";\nlogger("test").warn("careful");\nconsole.log("a plain log");\nconsole.table([{ cell: "a table" }]);\n${await Bun.file(main).text()}`,
  );
  const { stdout, stderr } = await engine("run", project, "--steps", "1");
  expect(stdout).toMatch(/^step 1 hash [0-9a-f]{8}\n$/);
  expect(stderr).toContain("careful");
  expect(stderr).toContain("a plain log");
  expect(stderr).toContain("a table");
});

test("takten release: only the receipt is on standard output", async () => {
  const project = await newProject("release-output");
  // The first two run in the process of the command.
  const printing = ["plugins/loud.ts", "src/authoring.ts", "src/main.ts"];
  await Bun.write(
    join(project, "plugins/loud.ts"),
    `import { definePlugin } from "@takten/tools-host";
import { Layer } from "effect";
process.stdout.write("written directly\\n");
export default definePlugin({ name: "loud", layer: () => Layer.empty });
`,
  );
  await configure(project, { plugins: [{ use: "./plugins/loud.ts" }] });
  for (const path of printing) {
    const file = join(project, path);
    await Bun.write(file, `console.log("hello from ${path}");\n${await Bun.file(file).text()}`);
  }
  const { stdout, stderr, code } = await engine("release", project, "--target", "web");
  expect(code).toBe(0);
  expect(stdout).toMatch(/^build [0-9a-f]{16}, [^\n]+\nweb build: [^\n]+\narchive: [^\n]+\n$/);
  for (const path of printing) expect(stderr).toContain(`hello from ${path}`);
  expect(stderr).toContain("written directly");
});

describe("takten build, while the game is configured", () => {
  const running = async (pattern: string) => {
    const { stdout, stderr, code } = await finish(Bun.spawn(["pgrep", "-f", pattern], PIPES));
    if (code !== 0 && code !== 1) throw new Error(`pgrep exited with ${code}: ${stderr}`);
    return stdout.split("\n").filter(Boolean);
  };
  const foldersIn = async (dir: string) =>
    (await readdir(dir)).filter((name) => name.startsWith("engine-configure-"));

  /** Starts a build of a game whose code begins like this, with temporary files in a folder of its own. */
  async function building(name: string, start: string) {
    const project = await newProject(name);
    const main = join(project, "src/main.ts");
    await Bun.write(main, `${start}\n${await Bun.file(main).text()}`);
    const temporary = join(temp, `${name}-tmp`);
    await mkdir(temporary);
    const child = Bun.spawn(
      [join(import.meta.dir, "../src/main.ts"), "build", project, "--target", "web"],
      { ...PIPES, cwd: temp, env: { ...process.env, TMPDIR: temporary } },
    );
    // Only the generated suffix is safe to use as a pgrep pattern. TMPDIR can contain e.g. brackets.
    const suffix = join(basename(temp), basename(temporary));
    /** Ends when nothing of the build is left. */
    const gone = () =>
      eventually(
        async () => [...(await running(suffix)), ...(await foldersIn(temporary))],
        (left) => left.length === 0,
      );
    return { child, gone };
  }

  test("ends with all processes that the game started", async () => {
    const { child, gone } = await building(
      "started",
      // Bun 1.5 rewrites literal globalThis["Bun"]; reach the real runtime through a computed key.
      `globalThis["Bu" + "n"].spawn(["sleep", "4242.5"]);`,
    );
    const { code, stderr } = await finish(child);
    expect({ code, stderr }).toEqual({ code: 0, stderr: expect.any(String) });
    expect(await running("sleep 4242[.]5")).toEqual([]);
    await gone();
  });

  test("a game that takes 4 seconds is built", async () => {
    const { child, gone } = await building(
      "slow",
      "await new Promise((r) => setTimeout(r, 4000));",
    );
    const { code, stderr } = await finish(child);
    expect({ code, stderr }).toEqual({ code: 0, stderr: expect.any(String) });
    await gone();
  });

  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
    ["SIGKILL", 137],
  ] as const) {
    test(`leaves nothing behind after ${signal}, also in an endless loop`, async () => {
      const entered = join(temp, `entered-${signal}`);
      const { child, gone } = await building(
        `signal-${signal}`,
        `await globalThis["Bu" + "n"].write(${JSON.stringify(entered)}, "ready"); for (;;);`,
      );
      try {
        await eventually(() => Bun.file(entered).exists(), Boolean);
      } finally {
        child.kill(signal);
        await child.exited;
      }
      expect(child.exitCode ?? 128 + (child.signalCode === "SIGKILL" ? 9 : 0)).toBe(code);
      await gone();
    });
  }
});

test("a game switches scenes, and scenes can be in any file", async () => {
  const project = await newProject("switch");
  await Bun.write(
    join(project, "rooms/cave.scene"),
    `{"entities":{"a":{"Transform2D":{"x":1}},"b":{"Transform2D":{"x":2}}}}`,
  );
  const main = join(project, "src/main.ts");
  await Bun.write(
    main,
    `import { currentScene, requestScene } from "@takten/scene/runtime";
${(await Bun.file(main).text()).replace(".use(playerPlugin)", ".use(playerPlugin).use(door)")}
const door: Plugin = {
  name: "door",
  build: (b) =>
    b.system("update", "door", (app) => {
      const placed = app.world.query(Transform2D);
      return (world) => {
        if (app.stepIndex === 1) requestScene(world, "rooms/cave.scene");
        if (app.stepIndex === 3) console.error(currentScene(world).file, placed.count());
      };
    }),
};
`,
  );
  const run = async (...args: string[]) => {
    const { code, stdout, stderr } = await engine("run", project, "--steps", "5", ...args);
    expect([code, stderr.trim()]).toEqual([0, "rooms/cave.scene 2"]);
    return stdout;
  };
  const inCode = await run();
  // Where the data comes from is no part of the state or the content.
  const recording = join(temp, "switch.replay");
  await configure(project, { subpackages: { cave: { scenes: ["rooms/cave.scene"] } } });
  expect(await run("--record", recording)).toBe(inCode);
  expect(await succeed("replay", recording, project)).toBe("no divergence in 5 of 5 steps\n");
});

test("a web build tells players without WebGL2 why they cannot play", async () => {
  const project = await newProject("no-webgl2");
  const texts = { en: { noWebGL2: "Try another browser." } };
  await configure(project, { startScreen: { texts } });
  await succeed("build", project, "--target", "web");
  const page = join(project, "dist/web/index.html");
  const html = await Bun.file(page).text();
  const without = `<script>HTMLCanvasElement.prototype.getContext = () => null;</script>`;
  await Bun.write(page, html.replace("<head>", `<head>${without}`));
  const { url, stop } = serveBuild(join(project, "dist/web"));
  try {
    await using view = await openWebView({ width: 400, height: 300 });
    await view.navigate(url);
    const read = `document.querySelector('[role="alertdialog"] p')?.textContent ?? ""`;
    expect(await until(view, read)).toBe("Try another browser.");
  } finally {
    stop();
  }
});

/** What `code` gives in the page, once it is more than "". */
async function until(view: Bun.WebView, code: string, timeoutMs = 20_000): Promise<string> {
  let text = "";
  await expect
    .poll(
      async () => {
        text = (await view.evaluate(code)) as string;
        return text;
      },
      { interval: 20, timeout: timeoutMs, message: `page expression: ${code}` },
    )
    .not.toBe("");
  return text;
}

test("a project replaces the start screen, which is there before the code of the game is", async () => {
  const project = await newProject("own-start");
  await Bun.write(
    join(project, "src/start.ts"),
    `import type { StartScreen } from "@takten/platform";
export const startScreen: StartScreen = ({ background, language, texts }) => {
  const seen = [background, language, texts.retry];
  return (state) => {
    seen.push(state.status === "loading" && state.problem ? state.problem.reason : state.status);
    document.title = seen.join(" ");
  };
};
`,
  );
  const own = { background: "#102030", texts: { en: { retry: "Again" } }, use: "./src/start.ts" };
  await configure(project, { startScreen: own });
  await succeed("build", project, "--target", "web");
  const build = serveBuild(join(project, "dist/web"));
  // The page is there, and the script is not.
  build.broken.paths = /^\/code\//;
  try {
    await using view = await openWebView({ width: 400, height: 300 });
    await view.navigate(build.url);
    const title = (last: string) =>
      until(view, `document.title.endsWith("${last}") ? document.title : ""`);
    expect(await title("server")).toStartWith("#102030 en Again loading ");
    build.broken.paths = undefined;
    // The page loads itself again.
    expect(await title("started")).toMatch(/^#102030 en Again loading .*loading started$/);
  } finally {
    build.stop();
  }
});

test("a web build reaches its first frame when shader warmup timers are delayed", async () => {
  const project = await newProject("warmup-web");
  await succeed("build", project, "--target", "web");
  const page = join(project, "dist/web/index.html");
  const html = await Bun.file(page).text();
  const throttle = `<script>
const getExtension = WebGL2RenderingContext.prototype.getExtension;
const getProgramParameter = WebGL2RenderingContext.prototype.getProgramParameter;
const setTimer = window.setTimeout;
let pending = true;
const completionStatus = 0x91b1;
WebGL2RenderingContext.prototype.getExtension = function (name) {
  if (name === "KHR_parallel_shader_compile") return { COMPLETION_STATUS_KHR: completionStatus };
  return getExtension.call(this, name);
};
WebGL2RenderingContext.prototype.getProgramParameter = function (program, parameter) {
  if (parameter !== completionStatus) return getProgramParameter.call(this, program, parameter);
  if (pending) {
    pending = false;
    window.setTimeout = (run, delay, ...args) => setTimer(run, delay ? delay : 60_000, ...args);
    return false;
  }
  return true;
};
</script>`;
  await Bun.write(page, html.replace("<head>", `<head>${throttle}`));
  const { url, stop } = serveBuild(join(project, "dist/web"));
  try {
    await using view = await openWebView({ width: 400, height: 300 });
    await view.navigate(url);
    expect(
      await until(view, `!pending && !document.querySelector(".engine-start") ? "playing" : ""`),
    ).toBe("playing");
  } finally {
    stop();
  }
}, 20_000);

test("a language that the engine has no texts in needs all of them", async () => {
  const project = await newProject("start-texts");
  await configure(project, { startScreen: { texts: { fr: { retry: "Réessayer" } } } });
  const { code, stderr } = await engine("build", project, "--target", "web");
  expect(code).not.toBe(0);
  expect(stderr).toContain("startScreen.texts.fr");
  expect(stderr).toMatch(/needs loading, network, .*playAnyway/);
});

/** Path and content of the scripts and JSON files of a build. */
async function textsOf(dir: string): Promise<[string, string][]> {
  const paths = [...new Bun.Glob("**/*.{js,json,html,scene,prefab,messages}").scanSync(dir)].sort();
  return Promise.all(
    paths.map(async (path): Promise<[string, string]> => [
      path,
      await Bun.file(join(dir, path)).text(),
    ]),
  );
}

/** Serves a web build and notes what is requested. */
function serveBuild(dir: string) {
  const requests: string[] = [];
  /** Paths that the server cannot answer right now. */
  const broken: { paths: RegExp | undefined } = { paths: undefined };
  const server = Bun.serve({
    port: 0,
    hostname: "localhost",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (broken.paths?.test(path)) return new Response(null, { status: 503 });
      const file = Bun.file(join(dir, path === "/" ? "index.html" : path));
      return (await file.exists()) ? new Response(file) : new Response(null, { status: 404 });
    },
  });
  return { requests, broken, url: server.url.href, stop: () => server.stop(true) };
}

test("a scene in a subpackage is not in the code, cannot be entered too early, and needs nothing more after the switch", async () => {
  const project = await newProject("switch-web");
  const CAVE = "rooms/cave.scene";
  await configure(project, { subpackages: { cave: { assets: ["cave/**"], scenes: [CAVE] } } });
  const picture = (background: string) =>
    sharp({ create: { width: 64, height: 64, channels: 4, background } })
      .png()
      .toBuffer();
  await Bun.write(join(project, "assets/cave/gem.png"), await picture("#00ff00"));
  await Bun.write(join(project, "assets/cave/rock.png"), await picture("#0000ff"));
  const documents: Record<string, object> = {
    // Names its tile set, and that its picture: the scene only names the map.
    "assets/cave/cave.tilemap.json": {
      layers: [{ name: "rock", tileset: "cave/cave.tileset.json", chunks: { "0,0": ["1:0,0"] } }],
    },
    "assets/cave/cave.tileset.json": {
      grid: { shape: "square", width: 64, height: 64 },
      sources: { "1": { texture: "cave/rock.png", columns: 1, rows: 1 } },
    },
    "rooms/cave.scene": {
      entities: {
        "only-in-the-cave": { Transform2D: { x: -100 }, Sprite: { texture: "cave/gem.png" } },
        rock: { Transform2D: { x: 68, y: -32 }, TileLayer: { map: "cave/cave.tilemap.json" } },
      },
    },
  };
  for (const [file, json] of Object.entries(documents)) {
    await Bun.write(join(project, file), JSON.stringify(json));
  }
  const authoring = join(project, "src/authoring.ts");
  await Bun.write(
    authoring,
    `import { authoring as tilemap } from "@takten/tilemap/authoring";
${(await Bun.file(authoring).text()).replace("sprite, game", "sprite, tilemap, game")}`,
  );
  const main = join(project, "src/main.ts");
  await Bun.write(
    main,
    `import { Assets } from "@takten/assets";
import type { PlatformApi } from "@takten/platform";
import { currentScene, providedScene, requestScene, sceneAssets } from "@takten/scene/runtime";
import { pixiTilemap } from "@takten/render-pixi";
import { tilemapPlugin } from "@takten/tilemap";
${(await Bun.file(main).text()).replace(
  ".use(playerPlugin)",
  ".use(playerPlugin).use(tilemapPlugin({ files: platform })).use(pixiTilemap()).use(travel(platform))",
)}
const CAVE = "rooms/cave.scene";
const travel = (platform: PlatformApi): Plugin => ({
  name: "travel",
  build(b) {
    let loaded = false;
    b.system("update", "travel", () => (world) => {
      if (loaded && currentScene(world).file !== CAVE) requestScene(world, CAVE);
    });
    b.startup((app) => {
      app.fork(
        Effect.gen(function* () {
          yield* Effect.yieldNow;
          try {
            requestScene(app.world, CAVE);
          } catch (error) {
            Object.assign(globalThis, { tooEarly: String(error) });
          }
          yield* platform.loadSubpackage("cave");
          const assets = app.get(Assets);
          const scene = providedScene(app.world, CAVE);
          for (const { asset, path } of sceneAssets([scene])) assets.byPath(asset, path);
          yield* assets.whenLoaded();
          yield* Effect.promise(() => fetch("loaded"));
          loaded = true;
        }),
      );
    });
    let frames = 0;
    b.frame("travel", (app) => () => {
      if (currentScene(app.world).file === CAVE) Object.assign(globalThis, { framesInCave: ++frames });
    });
  },
});
`,
  );
  await succeed("build", project, "--target", "web");
  const { requests, url, stop } = serveBuild(join(project, "dist/web"));
  try {
    await using view = await openWebView({ width: 400, height: 300 });
    await view.navigate(url);
    await expect
      .poll(async () => (await view.evaluate("globalThis.framesInCave ?? 0")) as number, {
        interval: 20,
        timeout: 20_000,
        message: "30 frames in cave scene",
      })
      .toBeGreaterThanOrEqual(30);
    const files = requests.map((path) => path.replace(/\.[0-9a-f]{8}\./, "."));
    expect(files.slice(files.indexOf("/loaded"))).toEqual(["/loaded"]);
    expect(files.filter((path) => path.startsWith("/subpackages/")).sort()).toEqual([
      ...["cave.tilemap.json", "cave.tileset.json", "gem.png", "rock.png"].map(
        (name) => `/subpackages/cave/cave/${name}`,
      ),
      `/subpackages/cave/scene-data/${CAVE}`,
    ]);
    expect(await view.evaluate("globalThis.tooEarly")).toContain(
      `${CAVE}: it is in the subpackage "cave"; await platform.loadSubpackage("cave") first`,
    );
    const texts = await textsOf(join(project, "dist/web"));
    expect(texts.filter(([, text]) => text.includes("only-in-the-cave"))).toEqual([
      [expect.stringMatching(/^subpackages\/cave\/scene-data\//), expect.any(String)],
    ]);
    const shot = await sharp(await (await view.screenshot()).bytes())
      .resize(400, 300)
      .removeAlpha()
      .raw()
      .toBuffer();
    const at = (x: number, y: number) => [
      ...shot.subarray((y * 400 + x) * 3, (y * 400 + x) * 3 + 3),
    ];
    // The gem, the tile, and nothing where the player of the first scene was.
    expect([at(100, 150), at(300, 150), at(200, 150)]).toEqual([
      [0, 255, 0],
      [0, 0, 255],
      [0, 0, 0],
    ]);
  } finally {
    stop();
  }
});
