import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { createHostEffect, formatProblem, type Target } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import { BuildServiceKey, buildTools, type BuildServiceShape } from "./index";

setDefaultTimeout(60_000);

let temp: string;
const scopes = new Set<Scope.Closeable>();
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-configure-test-"));
});
afterAll(async () => {
  for (const scope of [...scopes].reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
  scopes.clear();
  await rm(temp, { recursive: true, force: true });
});

/** Line 12 is the first of `body`, which has `app` with everything that `pixiRender` needs but sprites. */
const game = (body: string, before = "") => `import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { Platform } from "@takten/platform"; import { headlessRender } from "@takten/render";
import { pixiRender, pixiTilemap } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform"; import { Effect } from "effect";
${before}
export const inputs = [];
export const configure = (options) => Effect.gen(function* () { const platform = yield* Platform;
  const app = createApp(options).use(transformPlugin).use(assetsPlugin);
  if (platform.name === "headless") return app.use(headlessRender({ platform }));
  ${body}
  return app;
});
`;
const DRAWN = "app.use(spritePlugin).use(pixiRender());";

async function runConcurrent<T>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<void>,
  concurrency = 4,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        await fn(items[index]!, index);
      }
    }),
  );
}

async function newProject(name: string, config: object = {}, sources: Record<string, string> = {}) {
  const root = join(temp, name);
  const files = {
    "takten.json": JSON.stringify({ name, ...config }),
    "src/main.ts": game(DRAWN),
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`,
    "scenes/main.scene": `{"entities":{}}`,
    ...sources,
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(root, path), text);
  const scope = Scope.makeUnsafe();
  scopes.add(scope);
  const close = async () => {
    if (!scopes.delete(scope)) return;
    await Effect.runPromise(Scope.close(scope, Exit.void));
  };
  let buildService: BuildServiceShape;
  try {
    buildService = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(root);
        return yield* host.service(BuildServiceKey);
      }).pipe(Scope.provide(scope)),
    );
  } catch (error) {
    await close();
    throw error;
  }
  let builds = 0;
  /** Builds the project with this main file. Returns what was found, without the missing appid. */
  const build = async (main: string, target: Target = "web") => {
    const startMs = Date.now();
    await Bun.write(join(root, "src/main.ts"), main);
    const out = join(temp, `${name}-out-${builds++}`);
    const { dir, problems, warnings } = await Effect.runPromise(buildService.stage(target, out));
    const found = [...problems, ...warnings].filter(({ code }) => code !== "appid");
    return { dir, found: found.map(formatProblem), durationMs: Date.now() - startMs };
  };
  const found = async (main: string, target?: Target) => (await build(main, target)).found;
  const generate = () => Effect.runPromise(buildService.generate());
  return { root, build, found, generate, [Symbol.asyncDispose]: close };
}

test("the build accepts a game plugin that requires the default saves plugin", async () => {
  await using project = await newProject("requires-saves");
  expect(
    await project.found(
      game(`${DRAWN} app.use({ name: "progress", requires: ["saves"], build() {} });`),
    ),
  ).toEqual([]);
});

test("physics geometry agrees by content for each target before device startup", async () => {
  await using project = await newProject(
    "collision-catalog",
    {},
    {
      "src/geometry.ts": `export const dock = {name:"dock", kind:"hull", vertices:[0,0,0, 1,0,0, 0,1,0, 0,0,1]};
export const shore = {name:"shore", kind:"heightfield", rows:1, columns:1, width:4, depth:2, heights:[0,0,1,2]};`,
      "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as transforms } from "@takten/transform/authoring";
import { geometryCatalog3D } from "@takten/physics3d";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { dock, shore } from "./geometry";
export const registry = new ComponentRegistry({ names: { physics3d: ["world"] } })
  .use(transforms, physics3dAuthoring(geometryCatalog3D([dock, shore])));`,
      "scenes/main.scene": JSON.stringify({
        entities: {
          ground: {
            Transform3D: {},
            RigidBody3D: { type: "fixed" },
            Collider3D: { shape: "heightfield", geometry: "shore" },
          },
        },
      }),
    },
  );
  const main = game(
    `${DRAWN}
    const geometry = geometryCatalog3D([
      platform.name === "douyin" ? { ...shore, width: 6 } : shore,
      platform.name === "wechat" ? { ...dock, vertices: [...dock.vertices.slice(0, -1), 2] } : dock,
    ]);
    app.use(physics3dPlugin({ backend: rapierPhysics3d(), geometry }));`,
    `import { geometryCatalog3D, physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { dock, shore } from "./geometry";`,
  );
  expect(await project.found(main, "web")).toEqual([]);
  for (const [target, shape, index] of [
    ["wechat", "dock", 0],
    ["douyin", "shore", 1],
  ] as const) {
    await expect(project.found(main, target)).rejects.toThrow(
      `${target}: collision geometry mismatch at index ${index} between src/authoring.ts "${shape}" and src/main.ts "${shape}"`,
    );
  }
});

test("a motion track conflicts only with the dynamic occurrence of a named prefab part", async () => {
  const scene = (type: string) =>
    JSON.stringify({
      entities: {
        left: { prefab: "scenes/door" },
        right: { prefab: "scenes/door", overrides: { panel: { RigidBody3D: { type } } } },
      },
    });
  await using project = await newProject(
    "door-motion",
    {},
    {
      "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as transforms } from "@takten/transform/authoring";
import { authoring as animation } from "@takten/animation/authoring";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as physics } from "@takten/physics3d/authoring";
export const registry = new ComponentRegistry({ names: { physics3d: ["world"], layer: ["stage"] } })
  .use(transforms, sprite, animation, physics);`,
      "scenes/main.scene": scene("dynamic"),
      "scenes/door.prefab": JSON.stringify({
        root: "group",
        entities: {
          group: { AnimationStateMachine: { machine: "door.machine.json" } },
          panel: {
            parent: "group",
            AnimationPart: { id: "panel" },
            Transform3D: {},
            RigidBody3D: { type: "kinematic" },
            Collider3D: {},
          },
        },
      }),
      "assets/door.machine.json": JSON.stringify({
        start: "open",
        states: { open: { clip: "open.clip.json" } },
      }),
      "assets/open.clip.json": JSON.stringify({
        tracks: { "panel:Transform3D.x": { keys: { 0: 0, 1: 1 } } },
      }),
    },
  );
  await expect(project.generate()).rejects.toThrow(
    /open.clip.json.*right\/panel.*Transform3D.x.*teleport/,
  );
  await Bun.write(join(project.root, "scenes/main.scene"), scene("kinematic"));
  const documents = await project.generate();
  expect(documents.animations.has("open.clip.json")).toBe(true);
  for (const field of ["x", "wy", "sleeping"]) {
    await Bun.write(
      join(project.root, "assets/open.clip.json"),
      JSON.stringify({
        tracks: { ["panel:Velocity3D." + field]: { keys: { 0: 0, 1: 1 } } },
      }),
    );
    await expect(project.generate()).rejects.toThrow(/Velocity3D.*cannot be animated/);
  }
});

describe("a plugin that only the real renderer needs", () => {
  test("is missed by the build, not by players", async () => {
    const targets = ["web", "wechat", "douyin"] as const;
    await Promise.all([
      ...targets.map(async (target) => {
        await using project = await newProject(`missing-${target}`);
        const [problem, ...others] = await project.found(game("app.use(pixiRender());"), target);
        expect(others).toEqual([]);
        expect(problem).toStartWith(
          `error [missing-plugins] ${target}: src/main.ts:12: the plugin "render" needs "sprite"`,
        );
        expect(problem).toContain("add spritePlugin of @takten/sprite before it");
        expect(await project.found(game(DRAWN), target)).toEqual([]);
      }),
      (async () => {
        await using project = await newProject("missing-tilemap");
        const [tiles] = await project.found(game(`${DRAWN} app.use(pixiTilemap());`));
        expect(tiles).toContain('needs "tilemap"');
      })(),
    ]);
  });

  test("is missed behind the services of a mini game, which are no reason for a warning", async () => {
    const services = { wechat: "wechatServices", douyin: "douyinServices" } as const;
    await Promise.all(
      (["wechat", "douyin"] as const).map(async (target) => {
        await using project = await newProject(`services-${target}`);
        const name = services[target];
        const load = `import { ${name} } from "@takten/platform-services/${target}";`;
        const add = `app.use(${name}({}));`;
        expect(await project.found(game(`${add} ${DRAWN}`, load), target)).toEqual([]);
        const [problem, ...others] = await project.found(
          game(`${add} app.use(pixiRender());`, load),
          target,
        );
        expect(others).toEqual([]);
        expect(problem).toStartWith(`error [missing-plugins] ${target}: src/main.ts:12: `);
      }),
    );
  });

  test("is an error if it only works on another target", async () => {
    const load = `import { wechatServices as wechat } from "@takten/platform-services/wechat";
import { douyinServices as douyin } from "@takten/platform-services/douyin";`;
    const items = (["wechat", "douyin"] as const).flatMap((name) => [
      ...(["web", "wechat", "douyin"] as const).map((target) => ({
        kind: "target" as const,
        name,
        target,
      })),
      { kind: "env" as const, name, target: "web" as const },
    ]);
    await runConcurrent(items, async (item, index) => {
      await using project = await newProject(`wrong-target-${index}`);
      if (item.kind === "env") {
        const only = `if (import.meta.env.PLATFORM === "${item.name}") app.use(${item.name}()); ${DRAWN}`;
        expect(await project.found(game(only, load), "web")).toEqual([]);
        return;
      }
      const problems = await project.found(
        game(`app.use(${item.name}()); ${DRAWN}`, load),
        item.target,
      );
      if (item.target === item.name) expect(problems).toEqual([]);
      else {
        expect(problems).toHaveLength(1);
        expect(problems[0]).toStartWith(
          `error [wrong-target] ${item.target}: src/main.ts:13: ${item.name}Services()`,
        );
      }
    });
  });

  test("is named with a package only if that exports it", async () => {
    await using project = await newProject("own-plugin");
    const own = `app.use({ name: "glow", requires: ["sprite.custom"], build() {} });`;
    const [problem] = await project.found(game(own));
    expect(problem).toContain('"glow" needs "sprite.custom"');
    expect(problem).toContain('add the plugin "sprite.custom" before it');
    expect(problem).not.toContain("@takten/");
  });

  test("is missed in a game that draws with WebGPU and reads the address of the page", async () => {
    await using project = await newProject("webgpu");
    const draw = `app.use(pixiRender({ backend: "webgpu" }));`;
    const read = "const query = new URLSearchParams(window.location.search + location.hash);";
    expect(await project.found(game(`app.use(spritePlugin); ${draw}`, read))).toEqual([]);
    const [problem, ...others] = await project.found(game(draw, read));
    expect(others).toEqual([]);
    expect(problem).toStartWith("error [missing-plugins] web: src/main.ts:12: ");
    expect(problem).toContain("add spritePlugin of @takten/sprite before it");
  });
});

describe("what the game asks the renderer for", () => {
  test("is seen with its line in a renderer that is loaded later", async () => {
    await using project = await newProject("lazy");
    const lazy = (options: string) =>
      `app.use(spritePlugin).use((yield* Effect.promise(() => import("@takten/render-pixi"))).pixiRender(${options}));`;
    expect(await project.found(game(lazy("")))).toEqual([]);
    const [problem] = await project.found(game(lazy('{ backend: "webgpu" }')), "wechat");
    expect(problem).toStartWith("error [webgpu] wechat: src/main.ts:12: ");
  });

  test("is refused where the game made the call", async () => {
    await using project = await newProject(
      "bad-shader",
      {},
      {
        "src/shaders.ts": `import { defineShader } from "@takten/render";

export const bad =
  defineShader({ name: "bad", uniforms: {}, fragment: "void main() {}" });
`,
      },
    );
    const [problem] = await project.found(game(DRAWN, `export { bad } from "./shaders";`));
    expect(problem).toStartWith("error [configure] web: src/shaders.ts:4: ");
  });

  test("is not taken from a sentence in a file", async () => {
    await using project = await newProject("sentence");
    const note = join(project.root, "src/note.json");
    const load = `import note from "./note.json"; export { note };`;
    await Bun.write(note, `{ "note": "This game uses webgl2, not webgpu.", "webgpu": false }`);
    expect(await project.found(game(DRAWN, load))).toEqual([]);
    await Bun.write(note, `{ "backend": "webgpu" }`);
    expect((await project.found(game(DRAWN, load)))[0]).toStartWith(
      "warning [webgpu] web: src/note.json: ",
    );
  });

  test("is seen in the entry if nothing of the game makes the call", async () => {
    await using project = await newProject("called-by-language");
    const shader = `{ name: "glow", uniforms: {}, fragment: "vec4 effect(vec2 uv) { return source(uv); }" }`;
    const define = `yield* Effect.promise(() => Promise.resolve(${shader}).then(defineShader));`;
    const draw = `app.use(spritePlugin).use(pixiRender({ backend: "webgpu" }));`;
    const load = `import { defineShader } from "@takten/render";`;
    const [problem] = await project.found(game(`${define} ${draw}`, load));
    expect(problem).toContain('"glow" (src/main.ts)');
  });

  test("decides about the code of WebGPU, also if configure() fails after it", async () => {
    await using project = await newProject("decided");
    const backend = 'platform.webGPU ? "webgpu" : "webgl2"';
    const draw = `app.use(spritePlugin).use(pixiRender({ backend: ${backend} }));`;
    const problems = await project.found(game(`${draw} document.title = "x";`));
    expect(problems.map((problem) => problem.split(": ")[0]).sort()).toEqual([
      "warning [configure] web",
      "warning [webgpu] web",
    ]);
  });
});

describe("configure() that fails", () => {
  test("on every device is an error of the build", async () => {
    await using project = await newProject("fails");
    const plugin = (name: string, build = "") =>
      `app.use({ name: "${name}", build(b) { ${build} } });`;
    const cases: Record<string, string> = {
      [plugin("a") + plugin("a")]: '"a"',
      [plugin("a", 'b.system("nowhere", "walk", () => () => {});')]: 'unknown phase "nowhere"',
      "undefined.x;": "undefined",
    };
    for (const [body, message] of Object.entries(cases)) {
      const [problem, ...others] = await project.found(game(body));
      expect(others).toEqual([]);
      expect(problem).toStartWith("error [configure] web: src/main.ts:12: configure() fails: ");
      expect(problem).toContain(message);
    }
    const [none] = await project.found("export const inputs = [];");
    expect(none).toStartWith("error [configure] web: src/main.ts: ");
    expect(none).toContain("does not export `configure`");
  });

  test("is an error at once, whatever it throws", async () => {
    const cases: Record<string, string> = {
      'const e = new Error("boom"); e.cause = e; throw e;': "boom",
      'const e = new Error("outer", { cause: new Error("inner") }); e.cause.cause = e; throw e;':
        "outer",
      "throw Object.create(null);": "cannot be read",
      'throw Object.defineProperty(new Error("x"), "message", { get() { throw new Error("no"); } });':
        "cannot be read",
      "throw Object.assign(new Error(), { message: { text: () => 1 } });": "configure() fails",
    };
    await runConcurrent(Object.entries(cases), async ([body, message], index) => {
      await using project = await newProject(`throws-${index}`);
      const {
        found: [problem, ...others],
        durationMs,
      } = await project.build(game(body));
      // None of them waits for the 10s build timeout.
      expect(durationMs).toBeLessThan(15_000);
      expect(others).toEqual([]);
      expect(problem).toStartWith("error [configure] web: src/main.ts");
      expect(problem).toContain(message);
      expect(problem).not.toContain("did not end within 10 seconds");
    });
  });

  test("for want of a device is a warning, unless the code of WebGPU depends on it", async () => {
    await using project = await newProject("device");
    const [unknown, ...others] = await project.found(game(`document.title = "x"; ${DRAWN}`));
    expect(others).toEqual([]);
    expect(unknown).toStartWith("warning [configure] web: src/main.ts:12: cannot tell");
    const draw = `app.use(spritePlugin).use(pixiRender({ backend: "webgpu" }));`;
    const [webGPU] = await project.found(game(`document.title = "x"; ${draw}`));
    expect(webGPU).toStartWith(
      "error [configure] web: src/main.ts:12: cannot tell whether the release",
    );
  });

  test("is an error if the device has not got it either", async () => {
    const cases: readonly (readonly [Target, string, string])[] = [
      ["web", "app.use(wavesPlugin);", "wavesPlugin is not defined"],
      ["web", "process.env.API_URL;", "process is not defined"],
      ["web", `Buffer.from("a");`, "Buffer is not defined"],
      ["web", "global.x = 1;", "global is not defined"],
      ["web", "location.searchParams.get('x');", "location.searchParams"],
      ["web", `new URL("config.json");`, "Invalid URL"],
      ["web", `new TextDecoder("nope");`, "nope"],
      [
        "web",
        `yield* Effect.promise(() => import(["./no", "where.mjs"].join("")));`,
        "nowhere.mjs",
      ],
      ["web", "const state = { location: {} }; state.location.room.size;", "location.room"],
      ["web", "const state = {}; state.document.title;", "document.title"],
      [
        "web",
        `yield* Effect.promise(() => fetch("http://127.0.0.1:1/", { method: "GET", body: "x" }));`,
        "cannot have body",
      ],
      ["web", `yield* Effect.promise(() => fetch("http://"));`, "URL is invalid"],
      [
        "web",
        `if (navigator.clipboard) return app;
  const state = JSON.parse("{}");
  const copies = state.copies ?? 1;
  if (copies > 0) state.clipboard.text;`,
        "state.clipboard.text",
      ],
      [
        "web",
        `if (navigator.gpu) return app; const { gpu } = JSON.parse("{}"); gpu.name; gpu.name;`,
        "gpu.name",
      ],
      ["web", "yield* Effect.promise(() => Bun.sleep(1));", "Bun is not defined"],
      ["wechat", "Bun.env.HOME;", "Bun is not defined"],
      ["web", `globalThis.Bun.hash("abc");`, "src/main.ts"],
      ["wechat", `localStorage.getItem("x");`, "localStorage is not defined"],
      ["wechat", "location.search;", "location is not defined"],
      ["wechat", "tt.login();", "tt is not defined"],
    ];
    await runConcurrent(cases, async ([target, body, message], index) => {
      await using project = await newProject(`everywhere-${index}`);
      const [problem, ...others] = await project.found(game(body), target);
      expect(others).toEqual([]);
      expect(problem).toStartWith(`error [configure] ${target}: src/main.ts:`);
      expect(problem).toContain(message);
    });
  });

  test("is a warning if the game asks for the device by a variable", async () => {
    const cases: readonly (readonly [Target, string])[] = [
      ["wechat", "const host = globalThis.wx; host.login(); host.login();"],
      ["douyin", "const host = tt; host.login();"],
      ["web", `const nav = navigator; nav.clipboard.writeText("x");`],
      ["web", "const { mediaDevices } = window.navigator; mediaDevices.enumerateDevices();"],
      ["web", "const at = window.location; at.reload();"],
      ["web", "globalThis.document.title;"],
      ["web", `yield* Effect.promise(() => fetch("config.json"));`],
      ["web", `yield* Effect.promise(() => fetch("http://127.0.0.1:1/"));`],
      ["web", "const { clipboard } = navigator;\nclipboard.readText();"],
      ["web", "const { clipboard: copy } = navigator;\ncopy.readText(); copy.readText();"],
      ["web", "const { readText } = navigator.clipboard;\nreadText();"],
      [
        "web",
        "const gpu = navigator.gpu;\nplatform.now;\ngpu.requestAdapter(); gpu.wgslLanguageFeatures;",
      ],
      ["web", "const page = globalThis.document;\npage.title; page.body;"],
      ["web", "const ask = (nav) => nav.clipboard.readText();\nask(navigator); ask(navigator);"],
      ["web", `location.href = "/play";`],
      ["web", "scrollBy(0, 1);"],
      ["web", "new GainNode(1);"],
      ["web", "pageXOffset.toFixed();"],
    ];
    await runConcurrent(cases, async ([target, body], index) => {
      await using project = await newProject(`variables-${index}`);
      const [problem, ...others] = await project.found(game(body), target);
      expect(others).toEqual([]);
      expect(problem).toStartWith(`warning [configure] ${target}: src/main.ts`);
    });
  });

  test("does not happen for code that asks for Bun first, or for the address", async () => {
    await using project = await newProject("asks-first");
    const ask = `if (typeof Bun !== "undefined" || globalThis.Bun?.version) throw new Error("no page");
  if (location.href !== "http://localhost/" || String(location) !== location.href) throw new Error(location.href);`;
    expect(await project.found(game(`${ask} ${DRAWN}`))).toEqual([]);
  });

  test("does not happen for what a page keeps and unpacks", async () => {
    await using project = await newProject("page");
    const keep = `const kept = window.localStorage;
  kept.setItem("volume", 3);
  if (kept.getItem("volume") !== "3" || kept.getItem("none") !== null) throw new Error("not kept");`;
    const unpack = `const packed = new Blob(["egg"]).stream().pipeThrough(new CompressionStream("gzip"));
  const text = yield* Effect.promise(() => new Response(packed.pipeThrough(new DecompressionStream("gzip"))).text());
  if (text !== "egg") throw new Error(text);`;
    expect(await project.found(game(`${keep} ${unpack} ${DRAWN}`))).toEqual([]);
  });

  test("names the line that asked for a missing file, also deep in the game", async () => {
    await using project = await newProject(
      "deep",
      {},
      {
        "src/level.ts": `${"\n".repeat(4)}export const load = (platform) => platform.fetchText("nowhere.json");\n`,
        "node_modules/deep/package.json": `{ "name": "deep", "version": "1.0.0", "type": "module", "main": "i.js" }`,
        "node_modules/deep/i.js": `export function down(n) { if (n === 0) throw new Error("too deep"); down(n - 1); return n; }`,
      },
    );
    const load = `import { load } from "./level";`;
    const [missing, ...others] = await project.found(game("yield* load(platform);", load));
    expect(others).toEqual([]);
    expect(missing).toStartWith("error [configure] web: src/level.ts:5: ");
    expect(missing).toContain("nowhere.json");

    // The innermost frames are those of a package, which is no place for the game.
    const [deep] = await project.found(game("down(30);", `import { down } from "deep";`));
    expect(deep).toStartWith("error [configure] web: src/main.ts:12: ");
  });

  test("is placed in the game, not in files that it loads while it runs", async () => {
    await using project = await newProject("places");
    const other = join(project.root, "other.mjs");
    await Bun.write(
      other,
      `${"\n".repeat(11)}export const fail = () => { throw new Error("lost"); };\n`,
    );
    const load = `const { fail } = yield* Effect.promise(() => import(${JSON.stringify(other)}.slice(0))); fail();`;
    const [problem] = await project.found(game(`\n\n${load}`));
    expect(problem).toStartWith("error [configure] web: src/main.ts:14: ");
  });
});

describe("what configure() starts", () => {
  test("ends with the build", async () => {
    await using project = await newProject("starts");
    const open = new Set<Socket>();
    let connections = 0;
    const server = createServer((socket) => {
      connections++;
      open.add(socket);
      // A socket that nobody reads does not notice its end.
      socket.resume();
      socket.on("error", () => {});
      socket.on("close", () => open.delete(socket));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const start = `setInterval(() => {}, 5);
  new WebSocket("ws://127.0.0.1:${port}/");
  yield* Effect.promise(() => new Promise((done) => setTimeout(done, 300)));
  ${DRAWN}`;
    try {
      expect(await project.found(game(start))).toEqual([]);
      expect(connections).toBe(1);
      for (let i = 0; i < 100 && open.size > 0; i++) await Bun.sleep(10);
      expect(open.size).toBe(0);
    } finally {
      for (const socket of open) socket.destroy();
      server.close();
    }
  });

  test("counts like configure() itself if it fails soon after or meanwhile", async () => {
    const late = {
      [`${DRAWN} setTimeout(() => { throw new Error("late"); }, 100);`]: "late",
      [`${DRAWN} void Promise.reject(new Error("refused"));`]: "refused",
      [`setTimeout(() => { throw new Error("meanwhile"); }, 10); yield* Effect.never;`]:
        "meanwhile",
    };
    await runConcurrent(Object.entries(late), async ([body, message], index) => {
      await using project = await newProject(`late-${index}`);
      const [problem, ...others] = await project.found(game(body));
      expect(others).toEqual([]);
      expect(problem).toStartWith("error [configure] web: src/main.ts:12: ");
      expect(problem).toContain(message);
    });
  });

  test("cannot answer for it", async () => {
    await using project = await newProject("messages");
    // As a package for Node would find it.
    const messages = `const { default: node } = yield* Effect.promise(() => import(["node", "process"].join(":")));
  node.send(null);
  node.send({ type: "result" });
  node.send({ type: "read", id: "x" });`;
    expect(await project.found(game(`${messages} ${DRAWN}`))).toEqual([]);
    const [problem] = await project.found(game(`${messages} app.use(pixiRender());`));
    expect(problem).toStartWith("error [missing-plugins] web: src/main.ts:");
  });

  test("ends with it, also if the game closes the channel to the build", async () => {
    await using project = await newProject("disconnects");
    const start = `// Bun 1.5 rewrites literal globalThis["Bun"]; reach the real runtime through a computed key.
  globalThis["Bu" + "n"].spawn(["sleep", "4243.5"]);
  (yield* Effect.promise(() => import(["node", "process"].join(":")))).default.disconnect();
  yield* Effect.promise(() => new Promise((done) => setTimeout(done, 60_000)));`;
    const {
      found: [problem],
      durationMs,
    } = await project.build(game(start));
    expect(problem).toContain("the game ended its process");
    // Not because the 10s build timeout was up.
    expect(durationMs).toBeLessThan(15_000);
    expect(problem).not.toContain("did not end within 10 seconds");
    expect(Bun.spawnSync(["pgrep", "-f", "sleep 4243.5"]).stdout.toString()).toBe("");
  });

  test("does not hold up the build for ever", async () => {
    await using project = await newProject("endless");
    const [waits] = await project.found(game("yield* Effect.never;"));
    expect(waits).toStartWith("warning [configure] web: src/main.ts: ");
    expect(waits).toContain("waits for something that never comes");
    const [problem] = await project.found(game("for (;;);"));
    expect(problem).toStartWith("warning [configure] web: src/main.ts: ");
    expect(problem).toContain("did not end within 10 seconds");
  });
});

test("configure() sees the values that the release has", async () => {
  await using project = await newProject("values", {
    openDataContext: "@takten/platform-services/open-data",
  });
  const pkg = join(project.root, "node_modules/two-faced");
  const exports = { ".": { browser: "./browser.js", node: "./node.js", default: "./node.js" } };
  await Bun.write(
    join(pkg, "package.json"),
    JSON.stringify({ name: "two-faced", version: "1.0.0", type: "module", exports }),
  );
  await Bun.write(join(pkg, "browser.js"), `export const face = "browser";`);
  await Bun.write(join(pkg, "node.js"), `export const face = "node";`);
  const tell = `throw new Error(JSON.stringify([
    ENGINE_OPEN_DATA_CONTEXT, process.env.NODE_ENV, import.meta.env.PLATFORM, face ]));`;
  const main = game(tell, `import { face } from "two-faced";`);
  expect((await project.found(main, "wechat"))[0]).toContain(
    '[true,"production","wechat","browser"]',
  );
  expect((await project.found(main, "web"))[0]).toContain('[false,"production","web","browser"]');
});

test("the code of a mini game loads on a host without the globals of a browser", async () => {
  await using project = await newProject("bare-host");
  // Only loads the renderer, which opens later.
  const { dir } = await project.build(game(`if (options.maxEntities === 7) ${DRAWN}`), "wechat");
  const code = await Bun.file(join(dir, "game.js")).text();
  // Answers every call; what the game does with the answers is not part of this.
  const anything: unknown = new Proxy(() => {}, {
    get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : key === "then" ? undefined : anything),
    apply: () => anything,
  });
  const quiet = { log() {}, info() {}, debug() {}, warn() {}, error() {} };
  // Those that the hosts document.
  const timers = { setTimeout() {}, clearTimeout() {}, requestAnimationFrame() {} };
  const runtime = await Bun.file(join(dir, "subpackages/runtime/game.js")).text();
  const wx = new Proxy(
    {
      loadSubpackage({ success }: { success(): void }) {
        runInContext(runtime, context);
        success();
      },
    },
    { get: (host, key) => Reflect.get(host, key) ?? anything },
  );
  const context = createContext({ wx, console: quiet, ...timers });
  expect(() => runInContext(code, context)).not.toThrow();
});

test("waits for async scope finalizers registered in configure() before reporting success", async () => {
  await using project = await newProject("async-finalizer");
  const marker = join(project.root, "finalizer-ran.txt");
  const body = `yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      // Bun 1.5 rewrites literal globalThis.Bun; reach the real runtime through a computed key.
      await globalThis["Bu" + "n"].write(${JSON.stringify(marker)}, "cleaned");
    }),
  );
  ${DRAWN}`;
  expect(await project.found(game(body))).toEqual([]);
  expect(await Bun.file(marker).exists()).toBe(true);
  expect(await Bun.file(marker).text()).toBe("cleaned");
});
