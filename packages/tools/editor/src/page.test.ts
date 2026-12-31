import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { chmodSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { readMaterialTexture } from "@takten/assets";
import { hashCode } from "@takten/build";
import { createVoxel } from "@takten/voxel";
import { findSession } from "@takten/session";
import { ENGINE_ROOT, openWebView, type Problem } from "@takten/tools-host";
import { Effect } from "effect";

import { refuseImport } from "../../media/tests/refusedImport";
import { decodeLockedPageHostMessage, type PageAction } from "@takten/session/desktop-protocol";
import { codeWsProtocols } from "./authGuard";
import type { EditorContentStateResponse } from "./contentTypes";
import { buildEditorCsp, bundleScriptDigest } from "./page";
import { newSequence } from "./plugins/animation/sequenceEditing";
import { openEditor } from "./run";
import { createEditorTestHost } from "./testing";
import { OVERVIEW_HTML } from "./ui/overview/serve";

setDefaultTimeout(60_000);

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "takten-editor-page-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

const FILES = {
  "takten.json": JSON.stringify({ name: "page", plugins: [{ use: "@takten/media/aseprite" }] }),
  "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
  "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, sprite);
`,
  "scenes/main.scene": `{"entities":{}}`,
};

test("a project with a refused import opens, and the page knows the place until a save repairs it", async () => {
  for (const [path, text] of Object.entries(FILES)) await Bun.write(join(root, path), text);
  const env = await createEditorTestHost(root);
  const build = await env.build();
  const { file, path, clip, show } = await refuseImport(root, () =>
    Effect.runPromise(build.generate()),
  );

  const openedEditor = await openEditor(env.host, 0);
  const { url, token, stop } = openedEditor;
  expect(url).not.toContain("#");
  expect(token.length).toBeGreaterThan(0);
  const { origin } = new URL(url);
  const page = new WebSocket(`${origin.replace("http", "ws")}/_editor/code`, {
    protocols: [...codeWsProtocols(token)],
    headers: { origin },
  } as never);
  let refused: readonly Problem[] | undefined;
  page.onmessage = ({ data }) => {
    const message = JSON.parse(data as string);
    if (message.refused) ({ refused } = message);
  };
  const until = async (isTrue: () => boolean) => {
    while (!isTrue()) await Bun.sleep(10);
  };
  const { client, close } = await env.openSession();
  try {
    expect((await fetch(origin)).status).toBe(200);
    await until(() => refused !== undefined);
    expect(refused).toEqual([expect.objectContaining({ code: "aseprite", file, path })]);

    // Nothing in the editor shows clips, so the code editor does.
    const open = async (body: object) => {
      const headers = { Origin: origin, Authorization: `Bearer ${token}` };
      const init = { method: "POST", headers, body: JSON.stringify(body) };
      return (await fetch(`${origin}/_editor/open`, init)).status;
    };
    const opened = join(root, "opened.txt");
    // By this name it gets the line behind the file.
    const program = join(root, "zed");
    await Bun.write(program, `#!/bin/sh\nprintf %s "$1" > "${opened}"\n`);
    chmodSync(program, 0o755);
    const { LAUNCH_EDITOR } = process.env;
    process.env["LAUNCH_EDITOR"] = program;
    try {
      expect(await open({ file: "../outside.json" })).toBe(404);
      expect(await open({ file, line: 0 })).toBe(400);
      expect(await open({ file, line: 3 })).toBe(204);
    } finally {
      if (LAUNCH_EDITOR === undefined) delete process.env["LAUNCH_EDITOR"];
      else process.env["LAUNCH_EDITOR"] = LAUNCH_EDITOR;
    }
    await until(() => Bun.file(opened).size > 0);
    expect(await Bun.file(opened).text()).toEndWith(`${file}:3:1`);

    const { name, input } = show(1);
    await client.run(name, input);
    expect(refused).toHaveLength(1);
    const review = await client.request({ type: "list" });
    await client.request({ type: "save", files: [file], expectedRevision: review.revision });
    await until(() => refused?.length === 0);
    expect(Object.keys((await clip()).tracks["Sprite.texture"].keys)).toEqual(["0", "0.1"]);
  } finally {
    page.close();
    close();
    await stop?.();
    await env.dispose();
  }
});

const HARBOR_SCENE = resolve(ENGINE_ROOT, "tools/cli/tests/fixtures/harbor/harbor.scene");
const MEDIA_FIXTURES = resolve(ENGINE_ROOT, "tools/media/tests/fixtures");
const EDITOR_FIXTURES = resolve(import.meta.dir, "../tests/fixtures");

function silentWav(): Uint8Array {
  const buf = Buffer.alloc(46);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(38, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(2, 40);
  return new Uint8Array(buf);
}

async function copyHarbor(name: string) {
  const project = join(root, name);
  await Bun.write(
    join(project, "takten.json"),
    JSON.stringify({
      name: "harbor-page",
      startScene: "scenes/harbor.scene",
      plugins: [{ use: "@takten/media/collision" }],
    }),
  );
  await Bun.write(join(project, "assets/lift.wav"), silentWav());
  await Bun.write(
    join(project, "collision/gangway.collision.json"),
    Bun.file(join(MEDIA_FIXTURES, "gangway.collision.json")),
  );
  await Bun.write(
    join(project, "collision/gangway.glb"),
    Bun.file(join(MEDIA_FIXTURES, "gangway.glb")),
  );
  await Bun.write(
    join(project, "src/harbor.ts"),
    `import { DEFAULT_BUSES } from "@takten/audio";
import { defineComponent, enumField, u32 } from "@takten/ecs";
import { DEFAULT_LAYERS } from "@takten/render";
export const names = {
  bus: DEFAULT_BUSES,
  layer: DEFAULT_LAYERS.defs.map((layer) => layer.name),
  navigation: ["patrol"],
  physics3d: ["harbor", "patrol"],
};
export const harbor = "scenes/harbor.scene";
export const Delivery = defineComponent("Delivery", {
  phase: enumField(["loading", "boarding", "riding", "aiming", "lit"]),
  elapsed: u32(),
  boarding: u32(),
});
`,
  );
  await Bun.write(
    join(project, "src/geometry.ts"),
    `import { baked } from "@project/collision";
import { geometryCatalog3D } from "@takten/physics3d";
export const geometry = geometryCatalog3D(baked);
`,
  );
  await Bun.write(
    join(project, "src/authoring.ts"),
    `import { spatialAuthoring as ai } from "@takten/ai/authoring";
import { authoring as audio } from "@takten/audio/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { spatialAuthoring as navigation } from "@takten/navigation/authoring";
import type { MapRecipe3D } from "@takten/navigation/spatial";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { geometry } from "./geometry";
import { Delivery, harbor, names } from "./harbor";
export const registry = new ComponentRegistry({ names }).use(
  transform,
  ai,
  navigation,
  audio,
  camera,
  graphics,
  physics3dAuthoring(geometry),
  defineAuthoring({
    components: [[Delivery, { fields: { phase: { state: true }, elapsed: { state: true }, boarding: { state: true } } }]],
  }),
);
export const navigation3D: MapRecipe3D[] = [
  {
    name: "patrol",
    scene: harbor,
    profile: { radius: 0.12, height: 0.4, climb: 0.11, slope: 38, cellSize: 0.1, cellHeight: 0.05 },
    links: [
      {
        name: "lift",
        action: "ride",
        start: { point: [1.5, 0.7, 0], horizontal: 0.3, vertical: 0.2 },
        end: { point: [5.5, 4, 0], horizontal: 0.3, vertical: 0.2 },
      },
    ],
  },
];
`,
  );
  await Bun.write(
    join(project, "src/main.ts"),
    `import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = Effect.fn("HarborPage.configure")(function* () {
  const platform = yield* Platform;
  return createApp()
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender());
});
`,
  );
  return project;
}

test("Play captures an unsaved ramp transform as content while keeping the loaded code", async () => {
  const project = await copyHarbor("collision-play");
  const scene = "scenes/harbor.scene";
  await Bun.write(join(project, scene), Bun.file(HARBOR_SCENE));
  const env = await createEditorTestHost(project);
  const opened = await openEditor(env.host, 0);
  const { origin } = new URL(opened.url);
  const { client, close } = await env.openSession();
  try {
    expect((await fetch(origin)).status).toBe(200);
    const file = "collision/gangway.collision.json";
    const transform = [1, 0, 0, 0.05, 0, 1, 0, 0, 0, 0, 1, 0];
    await client.request({
      type: "run",
      name: "data.set",
      input: { file, path: ["transform"], value: transform },
    });
    const capture = async (source: "disk" | "session") => {
      const result = await fetch(origin + "/api/content/play", {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${opened.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ source }),
      });
      if (!result.ok) throw new Error(await result.text());
      return result.json();
    };
    const draft = await capture("session");
    const disk = await capture("disk");
    expect(draft.data[file].transform).toEqual(transform);
    expect(disk.data[file].transform).toBeUndefined();
    expect(draft.geometry3D.fingerprint).not.toEqual(disk.geometry3D.fingerprint);
  } finally {
    close();
    await opened.stop?.();
    await env.dispose();
  }
});

test("a cold editor opens a scene with no walkable ground without publishing a partial collision catalog", async () => {
  const project = await copyHarbor("collision-repair");
  await Bun.write(join(project, "scenes/harbor.scene"), '{"entities":{}}');
  const env = await createEditorTestHost(project);
  try {
    const { url, stop } = await openEditor(env.host, 0);
    try {
      const origin = new URL(url).origin;
      const response = await fetch(origin);
      const initial = await response.text();
      expect(response.status, initial).toBe(200);
      const collision = join(project, ".takten/collision.ts");
      expect(await Bun.file(collision).exists()).toBe(false);

      const scene = "scenes/harbor.scene";
      await Bun.write(join(project, scene), Bun.file(HARBOR_SCENE));
      const page = async () => {
        const refreshed = await fetch(origin);
        expect(refreshed.status).toBe(200);
        return refreshed.text();
      };
      while ((await page()) === initial) await Bun.sleep(100);
      expect(await Bun.file(collision).text()).toContain("gangway");
      expect(await Bun.file(join(project, ".takten/documents.ts")).text()).toContain("patrol");
    } finally {
      await stop?.();
    }
  } finally {
    await env.dispose();
    await rm(project, { recursive: true, force: true });
  }
});

test("the page finds the WASM files that the code imports", async () => {
  const project = join(root, "wasm");
  const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  const main = `import physics from "./physics.wasm";
export const inputs = [physics];
export const configure = () => {};
`;
  const files = { ...FILES, "takten.json": `{"name":"wasm"}`, "src/main.ts": main };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);
  await Bun.write(join(project, "src/physics.wasm"), bytes);
  const env = await createEditorTestHost(project);
  const { url, stop } = await openEditor(env.host, 0);
  try {
    const { origin } = new URL(url);
    expect(await (await fetch(origin)).text()).toContain("wasm/physics.wasm");
    const { hash } = await hashCode(await env.currentProject());
    const moduleUrl = `${origin}/code/${hash}/wasm/physics.wasm`;
    await Bun.write(join(project, "src/physics.wasm"), new Uint8Array([0]));
    expect(await (await fetch(moduleUrl)).bytes()).toEqual(bytes);
  } finally {
    await stop?.();
    await env.dispose();
  }
});

test("a folder of assets that may not be read does not keep the editor closed, and an editor that cannot open leaves no session", async () => {
  const project = join(root, "closed");
  const files = { ...FILES, "takten.json": `{"name":"closed"}`, "assets/closed/a.png": "a" };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);
  const envs: Awaited<ReturnType<typeof createEditorTestHost>>[] = [];
  const nextEnv = async () => {
    const env = await createEditorTestHost(project);
    envs.push(env);
    return env;
  };
  const assets = join(project, "assets");
  const closed = join(assets, "closed");
  chmodSync(closed, 0);
  try {
    const first = await nextEnv();
    const { stop } = await openEditor(first.host, 0);
    const second = await nextEnv();
    const { client, close } = await second.openSession();
    expect(client.state.status.diskProblems).toMatchObject([{ file: "assets/closed" }]);
    close();
    await stop?.();

    // Without its assets there is no page.
    chmodSync(assets, 0);
    await expect(nextEnv().then((env) => openEditor(env.host, 0))).rejects.toThrow("EACCES");
    expect(await findSession(project)).toBeNull();
  } finally {
    chmodSync(assets, 0o755);
    chmodSync(closed, 0o755);
  }
  try {
    const fourth = await nextEnv();
    await (await openEditor(fourth.host, 0)).stop?.();
  } finally {
    for (const env of envs) await env.dispose();
  }
});

// The session, the generated types and the page have to describe the same components and commands.
test("opening the editor runs the code of src/authoring.ts once, and again when that code changes", async () => {
  const project = join(root, "once");
  const runs = join(root, "once.txt");
  const authoring = (layer: string) => `import { appendFileSync } from "node:fs";
${FILES["src/authoring.ts"].replace("world", layer)}
appendFileSync(${JSON.stringify(runs)}, "${layer}\\n");
`;
  const files = { ...FILES, "takten.json": `{"name":"once"}`, "src/authoring.ts": authoring("a") };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);
  const env = await createEditorTestHost(project);
  const ran = async () => (await Bun.file(runs).text()).trim().split("\n");
  const { url, stop } = await openEditor(env.host, 0);
  try {
    const page = async () => (await fetch(new URL(url).origin)).text();
    const first = await page();
    expect(await ran()).toEqual(["a"]);
    await Bun.write(join(project, "src/authoring.ts"), authoring("b"));
    // The page is the last thing that a build makes.
    while ((await page()) === first) await Bun.sleep(10);
    expect(await ran()).toEqual(["a", "b"]);
  } finally {
    await stop?.();
    await env.dispose();
  }
});

/**
 * Runs `save` once, when a build has read the code and has not made the page of it yet: before the first bundle for
 * a browser.
 */
function saveBeforeThePage(save: () => unknown) {
  const { build } = Bun;
  let isSaved = false;
  return spyOn(Bun, "build").mockImplementation((async (config: Bun.BuildConfig) => {
    if (config.target === "browser" && !isSaved) {
      isSaved = true;
      await save();
    }
    return build(config);
  }) as typeof build);
}

test("the page is built from the code that the session has loaded, also if the files have changed since", async () => {
  const project = join(root, "same");
  // Outside the project nobody watches it, so no later build puts right what this one did.
  const names = join(root, "same-names.ts");
  const later = join(root, "same-names-later.ts");
  await Bun.write(names, `export const layer = "layer-as-loaded";\n`);
  await Bun.write(later, `export const layer = "layer-saved-later";\n`);
  const files = {
    ...FILES,
    "takten.json": `{"name":"same"}`,
    "src/authoring.ts": `import { layer } from "../../same-names";
${FILES["src/authoring.ts"].replace('"world"', "layer")}`,
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);
  const env = await createEditorTestHost(project);
  using _save = saveBeforeThePage(() => copyFile(later, names));
  const { url, stop } = await openEditor(env.host, 0);
  const { client, close } = await env.openSession();
  try {
    const { origin } = new URL(url);
    const [, script] = /src="(\/code\/[^"]+)"/.exec(await (await fetch(origin)).text()) ?? [];
    const code = await (await fetch(`${origin}${script}`)).text();
    expect(code).toContain("layer-as-loaded");
    expect(code).not.toContain("layer-saved-later");
    // The session takes the layer that the page offers.
    const entity = { file: "scenes/main.scene", entity: "a" };
    await client.run("entity.create", entity);
    const sprite = (layer: string) =>
      client.run("component.add", { ...entity, component: "Sprite", fields: { layer } });
    await expect(sprite("layer-saved-later")).rejects.toThrow('there is no "layer-saved-later"');
    await sprite("layer-as-loaded");
  } finally {
    close();
    await stop?.();
    await env.dispose();
  }
});

test("no page is made of another file than the one that the session has loaded for the same import", async () => {
  const project = join(root, "edges");
  // Outside the project nobody watches them, so no later build puts right what this one did.
  const later = join(root, "edges-names-later.ts");
  await Bun.write(join(root, "edges-names/index.ts"), `export const layer = "layer-as-loaded";\n`);
  await Bun.write(later, `export const layer = "layer-saved-later";\n`);
  const files = {
    ...FILES,
    "takten.json": `{"name":"edges"}`,
    "src/authoring.ts": `import { layer } from "../../edges-names";
${FILES["src/authoring.ts"].replace('"world"', "layer")}`,
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);
  const env = await createEditorTestHost(project);
  // A new file, which "../../edges-names" means from then on.
  using _save = saveBeforeThePage(() => copyFile(later, join(root, "edges-names.ts")));
  const { url, stop } = await openEditor(env.host, 0);
  const { client, close } = await env.openSession();
  try {
    const shown = await fetch(new URL(url).origin);
    const text = await shown.text();
    expect(shown.status).toBe(500);
    expect(text).toContain("edges-names.ts");
    expect(text).toContain("edges-names/index.ts");
    // The session goes on with what it has loaded.
    const entity = { file: "scenes/main.scene", entity: "a" };
    await client.run("entity.create", entity);
    const fields = { layer: "layer-as-loaded" };
    await client.run("component.add", { ...entity, component: "Sprite", fields });
  } finally {
    close();
    await stop?.();
    await env.dispose();
  }
});

/** The script served to the currently open page. */
async function shownCode(link: string): Promise<string> {
  const { origin } = new URL(link);
  const [, script] = /src="(\/code\/[^"]+)"/.exec(await (await fetch(origin)).text()) ?? [];
  if (script === undefined) return "";
  return (await fetch(`${origin}${script}`)).text();
}

/** How the code names the constant that has `text`. */
const constantOf = (code: string, text: string) =>
  new RegExp(`(\\w+) = "${text}"`).exec(code)?.[1] ?? `no constant has ${text}`;

test("what the page offers is what the session has loaded, also where a file for the web stands in for the game", async () => {
  const project = join(root, "platforms");
  const files = {
    ...FILES,
    "takten.json": `{"name":"platforms","entry":"src/game/main.ts"}`,
    "src/game/names.ts": `export const layer = "layer-common";\n`,
    "src/game/names.headless.ts": `export const layer = "layer-headless";\n`,
    "src/game/names.web.ts": `export const layer = "layer-for-web";\n`,
    "src/authoring.ts": `import { layer } from "./game/names";
${FILES["src/authoring.ts"].replace('"world"', "layer")}`,
    // Not a part of what describes the documents: the game has the file of its platform.
    "src/game/main.ts": `import { layer } from "./names";
export const playedLayer = layer;
${FILES["src/main.ts"]}`,
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);
  const env = await createEditorTestHost(project);
  const { url, token, stop } = await openEditor(env.host, 0);
  const { client, close } = await env.openSession();
  try {
    const code = await shownCode(url);
    const [, offered] = /names:\s*\{\s*layer:\s*\[(\w+)\]/.exec(code) ?? [];
    expect(offered).toBe(constantOf(code, "layer-headless"));
    const [, played] = /playedLayer = (\w+)/.exec(code) ?? [];
    expect(played).toBe(constantOf(code, "layer-for-web"));

    // DevTools and the editor's stack view must agree on the platform file.
    const { origin } = new URL(url);
    const [, script] = /\/\/# sourceMappingURL=([\w.-]+\.js)\.map\s*$/.exec(code.slice(-256)) ?? [];
    expect(script).toBeDefined();
    const map = await fetch(`${origin}/code/${script}.map`);
    expect(map.headers.get("content-type")).toStartWith("application/json");
    const { sources } = (await map.json()) as { sources: string[] };
    expect(sources.some((file) => file.endsWith("/src/game/names.web.ts"))).toBe(true);
    const offset = code.indexOf('"layer-for-web"');
    const line = code.slice(0, offset).split("\n").length;
    const column = offset - code.lastIndexOf("\n", offset);
    const stack = await fetch(`${origin}/_editor/stack`, {
      method: "POST",
      headers: {
        Origin: origin,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ stack: `at game (${origin}/code/${script}:${line}:${column})` }),
    });
    expect(await stack.json()).toMatchObject({ main: { file: "src/game/names.web.ts", line: 1 } });

    const entity = { file: "scenes/main.scene", entity: "a" };
    await client.run("entity.create", entity);
    const sprite = (layer: string) =>
      client.run("component.add", { ...entity, component: "Sprite", fields: { layer } });
    await expect(sprite("layer-for-web")).rejects.toThrow('there is no "layer-for-web"');
    await sprite("layer-headless");
  } finally {
    close();
    await stop?.();
    await env.dispose();
  }
});

test("a new web override that appears after authoring loads never replaces the pinned authoring module", async () => {
  const project = join(root, "platforms-later");
  const files = {
    ...FILES,
    "takten.json": `{"name":"platforms-later"}`,
    "src/names.ts": `export const layer = "layer-common";\n`,
    "src/authoring.ts": `import { layer } from "./names";
${FILES["src/authoring.ts"].replace('"world"', "layer")}`,
    "src/main.ts": `import { layer } from "./names";
export const playedLayer = layer;
${FILES["src/main.ts"]}`,
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);
  const env = await createEditorTestHost(project);
  using _save = saveBeforeThePage(() =>
    Bun.write(join(project, "src/names.web.ts"), `export const layer = "layer-for-web";\n`),
  );
  const { url, stop } = await openEditor(env.host, 0);
  const { client, close } = await env.openSession();
  try {
    const checkLayers = async () => {
      const code = await shownCode(url);
      const [, offered] = /names:\s*\{\s*layer:\s*\[(\w+)\]/.exec(code) ?? [];
      const [, played] = /playedLayer = (\w+)/.exec(code) ?? [];
      expect(offered).toBe(constantOf(code, "layer-common"));
      expect(played).toBe(constantOf(code, "layer-for-web"));
    };
    await checkLayers();
    // Wait for the watcher rebuild triggered by src/names.web.ts and verify both still hold.
    await Bun.sleep(150);
    await checkLayers();
    const entity = { file: "scenes/main.scene", entity: "a" };
    await client.run("entity.create", entity);
    const sprite = (layer: string) =>
      client.run("component.add", { ...entity, component: "Sprite", fields: { layer } });
    await expect(sprite("layer-for-web")).rejects.toThrow('there is no "layer-for-web"');
    await sprite("layer-common");
  } finally {
    close();
    await stop?.();
    await env.dispose();
  }
});

test("a save that comes while the editor opens is taken, without another one", async () => {
  for (const when of ["before-watch", "during-first-build"] as const) {
    const project = join(root, `opening-${when}`);
    const names = join(project, "src/names.ts");
    const later = join(root, `opening-later-${when}.ts`);
    const saved = join(root, `opening-saved-${when}`);
    await Bun.write(later, `export const layer = "layer-saved-later";\n`);
    const files = {
      ...FILES,
      "takten.json": JSON.stringify({ name: `opening-${when}` }),
      "src/names.ts": `export const layer = "layer-as-loaded";\n`,
      "src/authoring.ts":
        when === "before-watch"
          ? `import { copyFileSync, existsSync, writeFileSync } from "node:fs";
import { layer } from "./names";
${FILES["src/authoring.ts"].replace('"world"', "layer")}
if (!existsSync(${JSON.stringify(saved)})) {
  writeFileSync(${JSON.stringify(saved)}, "");
  copyFileSync(${JSON.stringify(later)}, ${JSON.stringify(names)});
}
`
          : `import { layer } from "./names";
${FILES["src/authoring.ts"].replace('"world"', "layer")}`,
    };
    for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);
    const env = await createEditorTestHost(project);
    using _save =
      when === "during-first-build" ? saveBeforeThePage(() => copyFile(later, names)) : undefined;
    const { url, stop } = await openEditor(env.host, 0);
    const { client, close } = await env.openSession();
    try {
      const offered = async () => {
        const code = await shownCode(url);
        return ["layer-as-loaded", "layer-saved-later"].filter((layer) => code.includes(layer));
      };
      for (const deadline = Date.now() + 10_000; ; await Bun.sleep(20)) {
        const layers = await offered();
        if (layers.join() === "layer-saved-later") break;
        if (Date.now() > deadline) throw new Error(`${when}: the page still offers ${layers}`);
      }
      while (client.state.connection !== "open") await Bun.sleep(5);
      const entity = { file: "scenes/main.scene", entity: "a" };
      await client.run("entity.create", entity);
      const fields = { layer: "layer-saved-later" };
      await client.run("component.add", { ...entity, component: "Sprite", fields });
    } finally {
      close();
      await stop?.();
      await env.dispose();
    }
  }
});

test("the hash that a page gives its recordings is of the game that the page runs, also if the game is saved meanwhile", async () => {
  const project = join(root, "hashed");
  const main = (logic: string) => `export const logic = "${logic}";\n${FILES["src/main.ts"]}`;
  const files = { ...FILES, "takten.json": `{"name":"hashed"}`, "src/main.ts": main("logic-a") };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);
  const env = await createEditorTestHost(project);
  const hashOnDisk = async () => (await hashCode(await env.currentProject())).hash;
  const before = await hashOnDisk();
  using _save = saveBeforeThePage(() => Bun.write(join(project, "src/main.ts"), main("logic-b")));
  const { url, stop } = await openEditor(env.host, 0);
  try {
    const shown = async () => {
      const code = await shownCode(url);
      const [, hash] = /codeHash: "(\w+)"/.exec(code) ?? [];
      return { hash, logic: ["logic-a", "logic-b"].filter((logic) => code.includes(logic)) };
    };
    expect(await shown()).toEqual({ hash: before, logic: ["logic-a"] });
    // The save is followed like any other.
    for (const deadline = Date.now() + 10_000; ; await Bun.sleep(20)) {
      const now = await shown();
      if (now.logic.join() === "logic-b") {
        expect(now.hash).not.toBe(before);
        expect(now.hash).toBe(await hashOnDisk());
        break;
      }
      if (Date.now() > deadline) throw new Error(`the page still runs ${now.logic}`);
    }
  } finally {
    await stop?.();
    await env.dispose();
  }
});

test("a command whose input has no JSON Schema does not stop the editor from opening and still runs", async () => {
  const project = join(root, "unrepresentable");
  const files = {
    ...FILES,
    "takten.json": `{"name":"unrepresentable"}`,
    "src/main.ts": `import { Schema } from "effect";
export const gameSchema = Schema.String;
${FILES["src/main.ts"]}`,
    "src/authoring.ts": `import { defineCommand } from "@takten/commands";
import { Schema, SchemaTransformation } from "effect";
${FILES["src/authoring.ts"]}
const isoDateString = Schema.declare(
  (value): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value)),
  { expected: "an ISO date string" },
);
const isoDate = isoDateString.pipe(
  Schema.decodeTo(
    Schema.Date,
    SchemaTransformation.transform({
      decode: (value) => new Date(value),
      encode: (value) => value.toISOString(),
    }),
  ),
);
export const commands = [
  defineCommand(
    "test.stamp",
    "Places an entity at the year.",
    Schema.Struct({ file: Schema.String, entity: Schema.String, when: isoDate }),
    (draft, { file, entity, when }) => {
      draft.set(file, ["entities", entity], { Transform2D: { x: when.getUTCFullYear() } });
    },
  ),
];
`,
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);
  const env = await createEditorTestHost(project);
  const { url, stop } = await openEditor(env.host, 0);
  const { client, close } = await env.openSession();
  try {
    expect((await fetch(new URL(url).origin)).status).toBe(200);
    await expect(
      client.run("test.stamp", { file: "scenes/main.scene", entity: "a", when: "not-a-date" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await client.run("test.stamp", {
      file: "scenes/main.scene",
      entity: "a",
      when: "2026-06-01T00:00:00.000Z",
    });
    expect(client.state.documents.get("scenes/main.scene")).toEqual({
      entities: { a: { Transform2D: { x: 2026 } } },
    });
  } finally {
    close();
    await stop?.();
    await env.dispose();
  }
});

test("nobody hears of the new name of a picture while its rename is at work, nor if that is taken back", async () => {
  const project = join(root, "assets");
  const files = {
    ...FILES,
    "takten.json": `{"name":"assets"}`,
    "assets/a.png": "a",
    "scenes/one.scene": `{"entities":{"a":{"Sprite":{"texture":"a.png"}}}}`,
    "scenes/two.scene": `{"entities":{"a":{"Sprite":{"texture":"a.png"}}}}`,
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);
  const env = await createEditorTestHost(project);
  const { stop } = await openEditor(env.host, 0);
  const { client, close } = await env.openSession();
  const seen = new Set<string>();
  client.subscribe(() => {
    for (const asset of client.state.assets) seen.add(asset);
  });
  const { write } = Bun;
  let parts = 0;
  const writing = spyOn(Bun, "write").mockImplementation((async (
    ...args: Parameters<typeof write>
  ) => {
    if (String(args[1]).includes('"texture": "b.png"') && ++parts === 2) {
      // The watcher has long seen it by then.
      await Bun.sleep(1000);
      throw new Error("ENOSPC: no space left on device");
    }
    return write(...args);
  }) as typeof write);
  const rename = () => client.run("asset.rename", { from: "assets/a.png", to: "assets/b.png" });
  try {
    await expect(rename()).rejects.toMatchObject({ code: "MOVE_FAILED" });
    writing.mockRestore();
    await Bun.write(join(project, "assets/c.png"), "c");
    while (!client.state.assets.includes("c.png")) await Bun.sleep(10);
    expect([...seen].sort()).toEqual(["a.png", "c.png"]);
    await rename();
    while (!client.state.assets.includes("b.png")) await Bun.sleep(10);
    expect(client.state.assets).toEqual(["b.png", "c.png"]);
  } finally {
    writing.mockRestore();
    close();
    await stop?.();
    await env.dispose();
  }
});

async function copyMapmaker(destination: string): Promise<void> {
  await Bun.write(
    join(destination, "takten.json"),
    JSON.stringify({ name: "mapmaker", startScene: "scenes/crypt.scene" }),
  );
  for (const file of [
    "crypt.png",
    "country.png",
    "crypt.tileset.json",
    "country.tileset.json",
    "crypt.wfc.json",
    "country.wfc.json",
    "orchard.tilemap.json",
    "country.tilemap.json",
    "crypt.tilemap.json",
  ]) {
    await Bun.write(
      join(destination, "assets", file),
      Bun.file(join(EDITOR_FIXTURES, "mapmaker", file)),
    );
  }
  for (const file of ["country.scene", "orchard.scene", "crypt.scene"]) {
    await Bun.write(
      join(destination, "scenes", file),
      Bun.file(join(EDITOR_FIXTURES, "mapmaker", file)),
    );
  }
  await Bun.write(
    join(destination, "src/orchard.ts"),
    `import { cellRandom, CHUNK_SIZE, parseCell, type TilemapGenerator } from "@takten/tilemap";
const tree = parseCell("1:5,0");
const grass = parseCell("1:0,0");
const orchard: TilemapGenerator<number> = {
  version: 1,
  options: (r) => r.only("density").at("density").number(0, 1),
  create:
    ({ seed, options: density }) =>
    (_layer, cx, cy) =>
      Uint32Array.from({ length: CHUNK_SIZE * CHUNK_SIZE }, (_, index) => {
        const x = cx * CHUNK_SIZE + (index % CHUNK_SIZE);
        const y = cy * CHUNK_SIZE + Math.floor(index / CHUNK_SIZE);
        return y !== 0 && x % 2 === 0 && cellRandom(seed, x, y) < density ? tree : grass;
      }),
};
export const generators = { orchard };
`,
  );
  await Bun.write(
    join(destination, "src/authoring.ts"),
    `import { authoring as camera } from "@takten/camera/authoring";
import { generateTiles, wfcKind } from "@takten/procgen/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { authoring as render } from "@takten/render/authoring";
import { ComponentRegistry } from "@takten/scene";
import {
  authoring as tilemap,
  tilemapCommands,
  tilemapKindWithGenerators,
  tilesetKind,
} from "@takten/tilemap/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { generators } from "./orchard";
export const registry: ComponentRegistry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map((layer) => layer.name) },
}).use(transform, render, camera, tilemap);
export const maps = tilemapKindWithGenerators(generators);
export const dataKinds = [tilesetKind, maps, wfcKind];
export const commands = [...tilemapCommands, generateTiles];
`,
  );
  await Bun.write(
    join(destination, "src/main.ts"),
    `import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions } from "@takten/core";
import { Platform } from "@takten/platform";
import { wfcPlugin } from "@takten/procgen/tilemap";
import { headlessRender } from "@takten/render";
import { pixiRender, pixiTilemap } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { tilemapPlugin } from "@takten/tilemap";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { generators } from "./orchard";
export const inputs = [];
export const configure = Effect.fn("MapmakerFixture.configure")(function* (options: AppOptions) {
  const platform = yield* Platform;
  const app = createApp({ maxEntities: 64, deterministic: true, rollback: true, ...options })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender())
    .use(cameraPlugin)
    .use(tilemapPlugin({ files: platform, generators }))
    .use(wfcPlugin({ files: platform }));
  if (platform.name !== "headless") app.use(pixiTilemap());
  return app;
});
`,
  );
}

async function createLampPageFixture(project: string): Promise<void> {
  await Bun.write(
    join(project, "takten.json"),
    JSON.stringify({ name: "lamp-page", startScene: "scenes/cellar.scene" }),
  );
  await Bun.write(
    join(project, "assets/cellar.png"),
    Bun.file(join(EDITOR_FIXTURES, "lamp-lit.png")),
  );
  await Bun.write(
    join(project, "prefabs/lamp.prefab"),
    JSON.stringify({
      root: "lamp",
      entities: { lamp: { Transform2D: {}, PointLight2D: { range: 520 } } },
    }),
  );
  await Bun.write(
    join(project, "scenes/cellar.scene"),
    JSON.stringify({
      entities: {
        floor: { Transform2D: { x: 1200, y: 500 }, Sprite: { texture: "cellar.png" } },
        "lamp-1": {
          prefab: "prefabs/lamp",
          overrides: { lamp: { Transform2D: { x: 200, y: 200 } } },
        },
        "lamp-2": {
          prefab: "prefabs/lamp",
          overrides: { lamp: { Transform2D: { x: 2400, y: 1200 } } },
        },
      },
    }),
  );
  await Bun.write(join(project, "scenes/glasshouse.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(
    join(project, "src/authoring.ts"),
    `import { authoring as light2d } from "@takten/light2d/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map((l) => l.name), light2d: ["walls"] },
}).use(transform, sprite, light2d);
`,
  );
  await Bun.write(
    join(project, "src/main.ts"),
    `import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { light2dPlugin } from "@takten/light2d";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = Effect.fn("LampPage.configure")(function* () {
  const platform = yield* Platform;
  return createApp()
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(light2dPlugin)
    .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender());
});
`,
  );
  await Bun.write(
    join(project, "scripts/place-lamps.author.ts"),
    `import type { AuthoringScript } from "@takten/commands";
import { createRng } from "@takten/math";
import type * as authoring from "../src/authoring";
const placeLamps: AuthoringScript<typeof authoring> = ({ files, args, seed }) => {
  const file = "scenes/cellar.scene";
  if (!files[file]) throw new Error(\`Missing \${file}\`);
  const spacing = args.spacing ?? 160;
  if (typeof spacing !== "number" || spacing <= 0) throw new Error("Expected positive spacing");
  const random = createRng(seed);
  return Array.from({ length: 12 }, (_, i) => ({
    name: "prefab.instantiate" as const,
    input: {
      file,
      entity: \`hall-lamp-\${i + 1}\`,
      prefab: "prefabs/lamp",
      ...(i > 0 ? { parent: "hall-lamp-1" } : {}),
      overrides: {
        lamp: {
          Transform2D: {
            x: i === 0 ? 256 : i * spacing,
            y: i === 0 ? 320 : Math.floor(random() * 32),
          },
        },
      },
    },
  }));
};
export default placeLamps;
`,
  );
}

async function waitInView<T>(
  view: Bun.WebView,
  expression: string,
  timeoutMs = 15_000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = (await view.evaluate(expression)) as T | null | undefined | false;
    if (value) return value as NonNullable<T>;
    await Bun.sleep(40);
  }
  const info = await view.evaluate(`document.body.innerText.replace(/\\s+/g, " ").slice(0, 300)`);
  throw new Error(`timed out waiting in view for: ${expression} (body: ${String(info)})`);
}

const CLICK_HELPER = `(() => {
  const SELECTOR = "button, [role=button], [role=tab], [role=treeitem], [role=option], [role=menuitem]";
  const nameOf = (el) => {
    const by = el.getAttribute("aria-labelledby");
    const labelled = by ? document.getElementById(by)?.innerText : null;
    return (el.getAttribute("aria-label") ?? labelled ?? el.innerText ?? "").replace(/\\s+/g, " ").trim();
  };
  const matches = (actual, wanted) =>
    wanted.startsWith("^") ? new RegExp(wanted).test(actual) : actual === wanted;
  window.__clickByLabel = (label, scopeSelector) => {
    const scope = scopeSelector ? document.querySelector(scopeSelector) : document;
    if (!scope) return false;
    const found = [...scope.querySelectorAll(SELECTOR)].find(
      (el) => el.checkVisibility({ visibilityProperty: true }) && matches(nameOf(el), label),
    );
    if (!found) return false;
    found.click();
    return true;
  };
  window.__hasVisibleLabel = (label, scopeSelector) => {
    const scope = scopeSelector ? document.querySelector(scopeSelector) : document;
    if (!scope) return false;
    return [...scope.querySelectorAll(SELECTOR)].some(
      (el) => el.checkVisibility({ visibilityProperty: true }) && matches(nameOf(el), label),
    );
  };
  return true;
})()`;

test("Editor script preview and apply share the live project revision and the user's undo step", async () => {
  const project = join(root, "script-plan");
  const script = "scripts/place-lamps.author.ts";
  await createLampPageFixture(project);
  const env = await createEditorTestHost(project);
  const { url, token, stop } = await openEditor(env.host, 0);
  const observer = await env.openSession();
  await using view = await openWebView({ width: 1280, height: 800 });
  try {
    await view.navigate(`${url}#${token}`);
    await waitInView(view, `document.querySelectorAll("[role=tab]").length >= 2`);
    await view.evaluate(CLICK_HELPER);
    const mac = process.platform === "darwin";
    await view.evaluate(
      `document.dispatchEvent(new KeyboardEvent("keydown",{key:"k",metaKey:${mac},ctrlKey:${!mac},bubbles:true}))`,
    );
    await waitInView(view, `Boolean(document.querySelector('[role=dialog] input'))`);
    await view.evaluate(`(() => {
      const input = document.querySelector('[role=dialog] input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"Preview Authoring Script");
      input.dispatchEvent(new Event("input",{bubbles:true}));
      return true;
    })()`);
    await waitInView(
      view,
      `[...document.querySelectorAll('[role=dialog] [role=option]')].some(el=>el.textContent.includes("Authoring Script"))`,
    );
    await view.evaluate(
      `document.querySelector('[role=dialog] input').dispatchEvent(new KeyboardEvent("keydown", {key:"Enter",bubbles:true}))`,
    );
    await waitInView(view, `window.__clickByLabel("Preview","[role=dialog]")`);
    await waitInView(view, `window.__hasVisibleLabel("Apply","[role=dialog]")`);
    const review = await observer.client.request({
      type: "scriptPreview",
      input: { script, seed: 0, args: {}, replace: [] },
    });
    expect(
      await view.evaluate(`(() => {
      const dialog = document.querySelector('[role=dialog]');
      return dialog.scrollWidth <= dialog.clientWidth && dialog.scrollHeight <= dialog.clientHeight;
    })()`),
    ).toBe(true);
    expect(await view.evaluate(`document.querySelector('[role=dialog] pre').textContent`)).toBe(
      JSON.stringify(review, null, 2),
    );
    expect(observer.client.state.history).toHaveLength(0);
    await view.evaluate(`window.__clickByLabel("Apply","[role=dialog]")`);
    await waitInView(view, `window.__hasVisibleLabel("Done","[role=dialog]")`);
    expect(observer.client.state.history).toHaveLength(1);
    expect(observer.client.state.history[0]?.source).toMatch(/^user:/);
    expect(observer.client.state.documents.get("scenes/cellar.scene")?.entities).toMatchObject({
      "hall-lamp-12": { parent: "hall-lamp-1", prefab: "prefabs/lamp" },
    });
  } finally {
    observer.close();
    await stop?.();
    await env.dispose();
  }
});

test("the orchard stays generated until the reviewed crop is converted and undo restores its generator", async () => {
  const project = join(root, "orchard-crop");
  await copyMapmaker(project);
  await Bun.write(
    join(project, "takten.json"),
    JSON.stringify({
      name: "mapmaker",
      startScene: "scenes/orchard.scene",
    }),
  );
  const env = await createEditorTestHost(project);
  const { url, token, stop } = await openEditor(env.host, 0);
  const observer = await env.openSession();
  await using view = await openWebView({ width: 1440, height: 960 });
  try {
    const file = "assets/orchard.tilemap.json";
    const map = () => observer.client.state.data.get(file);
    const initial = map();
    await view.navigate(`${url}#${token}`);
    await waitInView(view, 'document.querySelectorAll("[role=tab]").length >= 2');
    await view.evaluate(CLICK_HELPER);
    await waitInView(view, 'window.__clickByLabel("grove")');
    await waitInView(view, 'window.__clickByLabel("Tiles")');
    await waitInView(view, 'window.__clickByLabel("Preview crop")');
    await waitInView(view, 'window.__hasVisibleLabel("Convert crop to editable tiles")');
    expect(await view.evaluate('window.__hasVisibleLabel("Erase")')).toBe(false);
    expect(observer.client.state.history).toHaveLength(0);
    await view.evaluate('window.__clickByLabel("Convert crop to editable tiles")');
    await waitInView(view, 'window.__hasVisibleLabel("Erase")');
    const converted = map();
    expect(converted).not.toHaveProperty("generator");
    expect(observer.client.state.history).toHaveLength(1);
    await observer.client.request({
      type: "edit",
      label: "paint",
      expectedRevision: (await observer.client.request({ type: "list" })).revision,
      commands: [
        {
          name: "tilemap.paint",
          input: { file, layer: "grove", rows: [{ x: 0, y: 0, tiles: "." }] },
        },
      ],
    });
    expect(map()).not.toEqual(converted);
    await observer.client.request({ type: "undo" });
    expect(map()).toEqual(converted);
    await view.evaluate('window.__clickByLabel("^Undo")');
    await waitInView(view, 'window.__hasVisibleLabel("Preview crop")');
    expect(map()).toEqual(initial);
  } finally {
    observer.close();
    await stop?.();
    await env.dispose();
  }
});

test("WFC panel hides Apply and never sends tilemap.paint when the session lacks tilemap commands", async () => {
  const project = join(root, "wfc-no-paint");
  await copyMapmaker(project);
  await Bun.write(
    join(project, "src/authoring.ts"),
    `import { authoring as camera } from "@takten/camera/authoring";
import { wfcKind } from "@takten/procgen/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { authoring as render } from "@takten/render/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as tilemap, tilemapKind, tilesetKind } from "@takten/tilemap/authoring";
import { authoring as transform } from "@takten/transform/authoring";

export const registry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map((layer) => layer.name) },
}).use(transform, render, camera, tilemap);

const formatOnlyTilemap = { ...tilemapKind, commands: [] };
export const dataKinds = [tilesetKind, formatOnlyTilemap, wfcKind];
`,
  );

  const env = await createEditorTestHost(project);
  const { url, token, stop } = await openEditor(env.host, 0);
  await using view = await openWebView({ width: 1280, height: 800 });
  try {
    await view.navigate(`${url}#${token}`);
    await waitInView(view, `document.querySelectorAll("button, [role=tab]").length > 5`);
    await waitInView(
      view,
      `(() => {
        const viewport = document.querySelector('main[data-canvas]');
        if (!viewport) return false;
        if (viewport.querySelector('pre')) return true;
        const canvas = viewport.querySelector('[role="application"] canvas');
        if (!canvas) return false;
        const rect = canvas.getBoundingClientRect();
        return (
          canvas.width > 0 &&
          canvas.height > 0 &&
          rect.width > 0 &&
          rect.height > 0 &&
          !viewport.innerText.includes("Starting")
        );
      })()`,
    );
    const viewportState = (await view.evaluate(`(() => {
      const viewport = document.querySelector('main[data-canvas]');
      const canvas = viewport?.querySelector('[role="application"] canvas');
      const rect = canvas?.getBoundingClientRect();
      return {
        error: viewport?.querySelector('pre')?.textContent ?? null,
        hasStarting: viewport?.innerText.includes("Starting") ?? true,
        hasNoBackend: viewport?.innerText.includes("no backend provides") ?? true,
        canvasReady: Boolean(
          canvas &&
            canvas.width > 0 &&
            canvas.height > 0 &&
            rect &&
            rect.width > 0 &&
            rect.height > 0,
        ),
      };
    })()`)) as {
      readonly error: string | null;
      readonly hasStarting: boolean;
      readonly hasNoBackend: boolean;
      readonly canvasReady: boolean;
    };
    expect(viewportState.error).toBeNull();
    expect(viewportState.hasStarting).toBe(false);
    expect(viewportState.hasNoBackend).toBe(false);
    expect(viewportState.canvasReady).toBe(true);
    await view.evaluate(CLICK_HELPER);
    await view.evaluate(`(() => {
      window.__sentPaint = 0;
      const origSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string" && data.includes('"tilemap.paint"')) window.__sentPaint++;
        return origSend.call(this, data);
      };
      return true;
    })()`);

    await waitInView(view, `window.__clickByLabel("ground")`);
    await waitInView(view, `window.__clickByLabel("Generate Tiles")`);
    await waitInView(view, `window.__clickByLabel("Generate")`);
    await waitInView(view, `window.__hasVisibleLabel("Discard")`);

    const hasApply = await view.evaluate(`window.__hasVisibleLabel("Apply")`);
    expect(hasApply).toBe(false);

    await view.evaluate(`(() => {
      const firstResult = document.querySelector('[role=group][aria-label="Results"] button');
      firstResult?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      return true;
    })()`);
    await Bun.sleep(100);
    expect(await view.evaluate(`window.__sentPaint`)).toBe(0);
    expect(await view.evaluate(`document.body.innerText.includes("UNKNOWN_COMMAND")`)).toBe(false);
  } finally {
    await stop?.();
    await env.dispose();
  }
});

test("unmounting the standalone tileset create form while its write is pending keeps the current editor view", async () => {
  const project = join(root, "tileset-unmount");
  await copyMapmaker(project);

  const env = await createEditorTestHost(project);
  const { url, token, stop } = await openEditor(env.host, 0);
  const { client, close } = await env.openSession();
  await using view = await openWebView({ width: 1280, height: 800 });
  try {
    await view.navigate(`${url}#${token}`);
    await waitInView(view, `document.querySelectorAll("button, [role=tab]").length > 5`);
    await view.evaluate(CLICK_HELPER);
    await view.evaluate(`(() => {
      window.__heldTilesetCreates = [];
      const origSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string" && data.includes('"tilemap.createTileset"')) {
          window.__heldTilesetCreates.push(() => origSend.call(this, data));
          return;
        }
        return origSend.call(this, data);
      };
      return true;
    })()`);

    await waitInView(view, `window.__clickByLabel("Assets")`);
    await waitInView(view, `window.__clickByLabel("New")`);
    await waitInView(view, `window.__clickByLabel("Tileset")`);
    await waitInView(view, `window.__clickByLabel("^Texture:")`);
    await waitInView(view, `window.__clickByLabel("crypt.png", "[role=dialog] [role=listbox]")`);
    await waitInView(
      view,
      `(() => { const btn = document.querySelector('button[type="submit"]:not(:disabled)'); if (!btn) return false; btn.click(); return true; })()`,
    );
    await waitInView(view, `window.__heldTilesetCreates.length === 1`);

    // Switch sidebar tab to Entities while tilemap.createTileset is in flight, unmounting AssetsTilesetForm!
    await waitInView(view, `window.__clickByLabel("Entities")`);
    await Bun.sleep(60);

    await view.evaluate(`(() => { window.__heldTilesetCreates.shift()(); return true; })()`);
    const deadline = Date.now() + 10_000;
    while (!client.state.data.has("assets/maps/tiles.tileset.json") && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(client.state.data.has("assets/maps/tiles.tileset.json")).toBe(true);
    await Bun.sleep(150);

    // The tileset view ("Add Atlas" / "Tile Properties") must NOT have opened over the current scene!
    const jumpedToTileset = await view.evaluate(
      `window.__hasVisibleLabel("Add Atlas") || document.body.innerText.includes("Tile Properties")`,
    );
    expect(jumpedToTileset).toBe(false);
  } finally {
    close();
    await stop?.();
    await env.dispose();
  }
});

test("reverting a broken src/main.ts to the same build clears the banner without reloading or aborting an active drag transaction", async () => {
  const project = join(root, "same-build-recovery");
  const files = {
    ...FILES,
    "takten.json": JSON.stringify({ name: "same-build-recovery" }),
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);

  const env = await createEditorTestHost(project);
  const { url, token, stop } = await openEditor(env.host, 0);
  const { origin } = new URL(url);
  const { client, close } = await env.openSession();

  const received: unknown[] = [];
  const ws = new WebSocket(`${origin.replace("http", "ws")}/_editor/code`, {
    protocols: [...codeWsProtocols(token)],
    headers: { origin },
  } as never);
  ws.onmessage = ({ data }) => {
    received.push(JSON.parse(data as string));
  };

  let reconnectWs: WebSocket | undefined;
  const until = async (check: () => boolean, label: string) => {
    const deadline = Date.now() + 15_000;
    while (!check()) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${label}; received=${JSON.stringify(received)}`);
      }
      await Bun.sleep(20);
    }
  };

  try {
    await until(
      () =>
        received.some(
          (m) => typeof m === "object" && m !== null && "buildId" in m && !("contentUpdated" in m),
        ),
      "initial handshake",
    );
    const initialHandshake = received.find(
      (m) => typeof m === "object" && m !== null && "buildId" in m && !("contentUpdated" in m),
    ) as { buildId: string; clearError?: boolean };
    expect(initialHandshake.clearError).toBe(true);

    // Create an unsaved entity and open an active uncommitted drag transaction.
    await client.run("entity.create", { file: "scenes/main.scene", entity: "hero" });
    await client.run("component.add", {
      file: "scenes/main.scene",
      entity: "hero",
      component: "Transform2D",
      fields: { x: 1, y: 2 },
    });
    expect(client.state.status.unsaved).toContain("scenes/main.scene");

    const drag = client.drag("move-hero");
    drag.update([
      {
        name: "component.set",
        input: {
          file: "scenes/main.scene",
          entity: "hero",
          component: "Transform2D",
          fields: { x: 42 },
        },
      },
    ]);
    const heroX = () => {
      const doc = client.state.documents.get("scenes/main.scene") as
        { entities?: { hero?: { Transform2D?: { x?: number } } } } | undefined;
      return doc?.entities?.hero?.Transform2D?.x;
    };
    await until(
      () => client.state.status.busy !== null && heroX() === 42,
      "active drag transaction",
    );

    // Break src/main.ts so the editor broadcasts a build error banner.
    await Bun.write(join(project, "src/main.ts"), "export const broken = (;\n");
    await until(
      () =>
        received.some(
          (m) =>
            typeof m === "object" &&
            m !== null &&
            "error" in m &&
            typeof (m as { error: unknown }).error === "string",
        ),
      "build error message",
    );

    const beforeRecoveryCount = received.length;
    // Revert src/main.ts back to the exact original source (same build).
    await Bun.write(join(project, "src/main.ts"), files["src/main.ts"]);
    await until(
      () =>
        received
          .slice(beforeRecoveryCount)
          .some(
            (m) =>
              typeof m === "object" &&
              m !== null &&
              "contentUpdated" in m &&
              (m as { clearError?: unknown }).clearError === true,
          ),
      "same-build clearError recovery",
    );

    const afterRecovery = received.slice(beforeRecoveryCount);
    expect(afterRecovery).not.toContain("reload");
    expect(afterRecovery).toContainEqual({
      contentUpdated: true,
      buildId: initialHandshake.buildId,
      clearError: true,
    });

    // A client reconnecting after same-build recovery gets `{ buildId, clearError: true }` and no `{ error }`.
    const reconnectMessages: unknown[] = [];
    reconnectWs = new WebSocket(`${origin.replace("http", "ws")}/_editor/code`, {
      protocols: [...codeWsProtocols(token)],
      headers: { origin },
    } as never);
    reconnectWs.onmessage = ({ data }) => {
      reconnectMessages.push(JSON.parse(data as string));
    };
    await until(() => reconnectMessages.length >= 2, "reconnect handshake");
    expect(reconnectMessages[0]).toEqual({
      buildId: initialHandshake.buildId,
      clearError: true,
    });
    expect(reconnectMessages.some((m) => typeof m === "object" && m !== null && "error" in m)).toBe(
      false,
    );

    // Active drag transaction and unsaved entity edits survived untouched.
    expect(client.state.status.busy).not.toBeNull();
    expect(heroX()).toBe(42);
    await drag.commit();
    expect(client.state.status.busy).toBeNull();
  } finally {
    reconnectWs?.close();
    ws.close();
    close();
    await stop?.();
    await env.dispose();
  }
});

test("POST /_editor/code/rebuild enforces auth and reports build success or failure explicitly", async () => {
  const project = join(root, "rebuild-route");
  const files = {
    ...FILES,
    "takten.json": JSON.stringify({ name: "rebuild-route" }),
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(project, path), text);

  const env = await createEditorTestHost(project);
  const { url, token, stop } = await openEditor(env.host, 0);
  const origin = new URL(url).origin;

  try {
    const badMethod = await fetch(`${origin}/_editor/code/rebuild`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(badMethod.status).toBe(405);
    expect(badMethod.headers.get("cache-control")).toBe("no-store");

    const unauthorized = await fetch(`${origin}/_editor/code/rebuild`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(unauthorized.status).toBe(403);
    expect(unauthorized.headers.get("cache-control")).toBe("no-store");

    const badOrigin = await fetch(`${origin}/_editor/code/rebuild`, {
      method: "POST",
      headers: {
        Origin: "http://evil.example",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get("cache-control")).toBe("no-store");

    const excessField = await fetch(`${origin}/_editor/code/rebuild`, {
      method: "POST",
      headers: {
        Origin: origin,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ extra: 1 }),
    });
    expect(excessField.status).toBe(400);
    expect(excessField.headers.get("cache-control")).toBe("no-store");

    // Concurrent rebuild requests coalesce and each caller gets its own independent 200 JSON response
    const [ok1, ok2] = await Promise.all([
      fetch(`${origin}/_editor/code/rebuild`, {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      fetch(`${origin}/_editor/code/rebuild`, {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
    ]);
    expect(ok1.status).toBe(200);
    expect(ok2.status).toBe(200);
    expect(ok1.headers.get("cache-control")).toBe("no-store");
    expect(ok2.headers.get("cache-control")).toBe("no-store");
    expect(await ok1.json()).toEqual({ ok: true, pendingSave: false });
    expect(await ok2.json()).toEqual({ ok: true, pendingSave: false });

    // Corrupt takten.json and verify rebuild refreshes projectService and fails with 500
    await Bun.write(join(project, "takten.json"), "{ broken json");
    const cfgErrRes = await fetch(`${origin}/_editor/code/rebuild`, {
      method: "POST",
      headers: {
        Origin: origin,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(cfgErrRes.status).toBe(500);
    expect(cfgErrRes.headers.get("cache-control")).toBe("no-store");
    const cfgErrBody = (await cfgErrRes.json()) as { ok: boolean; error: string };
    expect(cfgErrBody.ok).toBe(false);
    expect(cfgErrBody.error.length).toBeGreaterThan(0);

    // Restore valid takten.json and break src/main.ts, then fix src/main.ts
    await Bun.write(join(project, "takten.json"), files["takten.json"]);
    await Bun.write(join(project, "src/main.ts"), "export const broken = ;\n");
    const errRes = await fetch(`${origin}/_editor/code/rebuild`, {
      method: "POST",
      headers: {
        Origin: origin,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(errRes.status).toBe(500);
    const body = (await errRes.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error.length).toBeGreaterThan(0);

    // Closing while a rebuild is queued/running fails closed (503 or connection error), never 200
    await Bun.write(join(project, "src/main.ts"), files["src/main.ts"]);
    const closingRebuild = fetch(`${origin}/_editor/code/rebuild`, {
      method: "POST",
      headers: {
        Origin: origin,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    }).then(
      (res) => res.status,
      () => 503,
    );
    await stop?.();
    const closingStatus = await closingRebuild;
    expect(closingStatus).not.toBe(200);
  } finally {
    await stop?.();
    await env.dispose();
  }
});

function assertBrandSvgFaviconHtml(html: string, cspHeader: string | null): string {
  if (cspHeader !== null) expect(cspHeader).toContain("img-src 'self' data:");
  const match = /<link rel="icon" href="(data:image\/svg\+xml,[^"]+)"\s*\/>/.exec(html);
  expect(match).not.toBeNull();
  const decodedSvg = decodeURIComponent(match![1]!.slice("data:image/svg+xml,".length));
  expect(decodedSvg).toContain("<svg ");
  expect(decodedSvg).toContain('viewBox="0 0 64 64"');
  expect(decodedSvg).toContain("#0C1118");
  expect(decodedSvg).toContain("#22B8CF");
  return match![1]!;
}

async function openHiddenWorkspace(view: Bun.WebView, url: string, token: string, setup = "") {
  await view.navigate(url);
  await waitInView(view, 'typeof globalThis.engineToken?.arrived === "function"');
  await view.evaluate(`(() => {
    globalThis.requestAnimationFrame = () => 0;
    globalThis.handoffs = [];
    globalThis.__electrobunSendToHost = message => globalThis.handoffs.push(message);
    ${setup}
    globalThis.engineToken.arrived(${JSON.stringify(token)});
  })()`);
}

test("the hidden workspace draws and fits the first scene before handing off without animation frames", async () => {
  const project = join(root, "scene-startup");
  await createLampPageFixture(project);
  const env = await createEditorTestHost(project);
  const { url, token, stop } = await openEditor(env.host, 0);
  try {
    await using view = await openWebView({ width: 1280, height: 800 });
    await openHiddenWorkspace(
      view,
      url,
      token,
      `
      Object.defineProperty(document, "hidden", { value: true });
      const fetchAsset = globalThis.fetch;
      globalThis.floorAttempts = 0;
      globalThis.fetch = (url, options) => {
        if (String(url).endsWith("/cellar.png")) return Promise.resolve(new Response(null, { status: 503 }));
        return fetchAsset(url, options);
      };
      const decode = HTMLImageElement.prototype.decode;
      HTMLImageElement.prototype.decode = async function () {
        if (this.src.endsWith("/cellar.png")) {
          if (++globalThis.floorAttempts === 1) throw new Error("Temporary image failure");
          await new Promise(resolve => { globalThis.releaseFloor = resolve; });
        }
        return decode.call(this);
      };
      globalThis.zoom = () => document.querySelector('main [aria-label^="Zoom "][aria-label$="%"]')?.textContent;
      globalThis.__electrobunSendToHost = message => globalThis.handoffs.push({ message, zoom: globalThis.zoom() });
    `,
    );
    await waitInView(view, 'typeof globalThis.releaseFloor === "function"');
    expect(await view.evaluate("globalThis.floorAttempts")).toBe(2);
    expect(await view.evaluate("globalThis.handoffs")).toEqual([]);
    expect(await view.evaluate('!!document.getElementById("editor-loading")')).toBe(true);
    await view.evaluate("globalThis.releaseFloor()");
    await waitInView(view, "globalThis.handoffs.length");
    expect(await view.evaluate('!!document.getElementById("editor-loading")')).toBe(false);
    const mac = process.platform === "darwin";
    await view.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "0", metaKey: ${mac}, ctrlKey: ${!mac}, bubbles: true
    }))`);
    await waitInView(view, 'globalThis.zoom() === "100%"');
    await view.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "F", shiftKey: true, bubbles: true
    }))`);
    const fitted = await waitInView(view, 'globalThis.zoom() !== "100%" && globalThis.zoom()');
    expect(await view.evaluate("globalThis.handoffs")).toEqual([
      { message: { _tag: "WorkspaceReady" }, zoom: fitted },
    ]);
  } finally {
    await stop?.();
    await env.dispose();
  }
});

test("empty projects and data repair hand off without a scene or animation frames", async () => {
  for (const repair of [false, true]) {
    const name = repair ? "repair-startup" : "empty-startup";
    const project = join(root, name);
    const i18n = repair ? { dir: "locales", source: "en", locales: [] } : undefined;
    const startScene = { id: "title" };
    await Bun.write(join(project, "takten.json"), JSON.stringify({ name, i18n, startScene }));
    await Bun.write(
      join(project, "src/main.ts"),
      `${FILES["src/main.ts"]}
import { defineScene } from "@takten/scene/runtime";
export const scenes = [defineScene({ id: "title" })];`,
    );
    await Bun.write(join(project, "src/authoring.ts"), FILES["src/authoring.ts"]);
    if (repair) await Bun.write(join(project, "locales/en.messages"), "{");
    const env = await createEditorTestHost(project);
    const { url, token, stop } = await openEditor(env.host, 0);
    try {
      await using view = await openWebView({ width: 800, height: 600 });
      await openHiddenWorkspace(view, url, token);
      await waitInView(view, "globalThis.handoffs.length");
      expect(await view.evaluate("globalThis.handoffs")).toEqual([{ _tag: "WorkspaceReady" }]);
      expect(
        await view.evaluate(
          '!!document.querySelector("#editor > *") && !document.getElementById("editor-loading")',
        ),
      ).toBe(true);
      expect(await view.evaluate("document.title")).toContain(
        repair ? "Data Repair Mode" : "Editor",
      );
    } finally {
      await stop?.();
      await env.dispose();
    }
  }
});

test("the editor keeps its branded opening page until the workspace or an error is visible", async () => {
  const overviewHref = assertBrandSvgFaviconHtml(OVERVIEW_HTML, null);
  const normalProject = join(root, "favicon-normal");
  for (const [path, text] of Object.entries({
    ...FILES,
    "takten.json": JSON.stringify({ name: "favicon-normal" }),
    "src/main.ts": `${FILES["src/main.ts"]}
if (typeof document !== "undefined") {
  globalThis.requestAnimationFrame = () => 0;
  globalThis.handoffs = [];
  globalThis.__electrobunSendToHost = message => globalThis.handoffs.push({
    message,
    workspace: !!document.querySelector("#editor main"),
    error: !!document.querySelector("#loading-status[role=alert]"),
  });
  if (location.search === "?startup-error") throw new Error("Cannot initialize the project");
}`,
  })) {
    await Bun.write(join(normalProject, path), text);
  }
  const normalEnv = await createEditorTestHost(normalProject);
  const normalOpened = await openEditor(normalEnv.host, 0);
  let normalHref = "";
  try {
    const res = await fetch(new URL(normalOpened.url).origin);
    expect(res.status).toBe(200);
    const html = await res.text();
    normalHref = assertBrandSvgFaviconHtml(html, res.headers.get("content-security-policy"));
    expect(normalHref).toBe(overviewHref);
    expect(html).toContain("<title>favicon-normal</title>");
    expect(html).toContain('role="status"');
    expect(html).toContain("Loading editor…");
    await using view = await openWebView({ width: 800, height: 600 });
    await view.navigate(normalOpened.url);
    // Hold the desktop token until the client is running, then observe every DOM handoff.
    await waitInView(view, 'typeof globalThis.engineToken?.arrived === "function"');
    expect(await view.evaluate("document.title")).toBe("favicon-normal - Editor");
    expect(await view.evaluate("globalThis.handoffs")).toEqual([]);
    expect(
      await view.evaluate(`(() => {
      const status = document.querySelector('[role="status"]');
      const root = document.getElementById("editor");
      const controls = document.querySelector('[aria-label="Window controls"]');
      const commands = [];
      globalThis.__taktenWindowControl = action => commands.push(action);
      dispatchEvent(new CustomEvent("takten:window-chrome", {
        detail: { windowControls: "custom-right", maximized: true }
      }));
      if (controls.hidden) return false;
      for (const label of ["Minimize", "Restore", "Close"]) {
        controls.querySelector('[aria-label="' + label + '"]').click();
      }
      delete globalThis.__taktenWindowControl;
      if (commands.join(",") !== "minimize,toggleMaximize,close") return false;
      globalThis.blankDuringStartup = false;
      const observer = new MutationObserver(() => {
        if (!status.isConnected) {
          globalThis.blankDuringStartup = !root.querySelector("main");
          observer.disconnect();
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      return status.textContent === "Connecting to project…" && status.getBoundingClientRect().height > 0 &&
        document.body.innerText.includes("Takten") && document.body.innerText.includes("favicon-normal");
    })()`),
    ).toBe(true);
    await view.evaluate(`globalThis.engineToken.arrived(${JSON.stringify(normalOpened.token)})`);
    await waitInView(view, "globalThis.handoffs.length");
    const message = { _tag: "WorkspaceReady" };
    expect(await view.evaluate("globalThis.handoffs")).toEqual([
      { message, workspace: true, error: false },
    ]);
    expect(decodeLockedPageHostMessage(message)._tag).toBe("Success");
    expect(decodeLockedPageHostMessage({ ...message, extra: true })._tag).toBe("Failure");
    expect(await view.evaluate("globalThis.blankDuringStartup")).toBe(false);
    await view.navigate(`${normalOpened.url}?startup-error`);
    expect(
      await waitInView(view, 'document.querySelector("[role=alert]")?.textContent', 2000),
    ).toContain("Cannot initialize the project");
    expect(await view.evaluate('document.querySelector("#loading-reload")?.hidden')).toBe(false);
    expect(await view.evaluate("globalThis.handoffs")).toEqual([
      { message, workspace: false, error: true },
    ]);
  } finally {
    await normalOpened.stop?.();
    await normalEnv.dispose();
  }

  const brokenProject = join(root, "favicon-failure");
  for (const [path, text] of Object.entries({
    ...FILES,
    "takten.json": JSON.stringify({ name: "favicon-failure" }),
    "src/main.ts": "export const broken = (;\n",
  })) {
    await Bun.write(join(brokenProject, path), text);
  }
  const brokenEnv = await createEditorTestHost(brokenProject);
  const brokenOpened = await openEditor(brokenEnv.host, 0);
  try {
    const res = await fetch(new URL(brokenOpened.url).origin);
    expect(res.status).toBe(500);
    const html = await res.text();
    const failureHref = assertBrandSvgFaviconHtml(html, res.headers.get("content-security-policy"));
    expect(failureHref).toBe(normalHref);
    expect(html).toContain("<title>Build failed</title>");
    expect(html).toContain('id="failure-message"');
    expect(html).not.toContain('role="status"');
    const script = await fetch(new URL("/_editor/failure.js", brokenOpened.url));
    const handoffs: unknown[] = [];
    runInNewContext(await script.text(), {
      location: { hash: "" },
      sessionStorage: { getItem: () => null },
      __electrobunSendToHost: (message: unknown) => handoffs.push(message),
    });
    expect(handoffs).toEqual([{ _tag: "WorkspaceReady" }]);
  } finally {
    await brokenOpened.stop?.();
    await brokenEnv.dispose();
  }
});

test("desktopBridge enables desktop WS hello, menu command push, and authenticated POST /_editor/desktop/action while Web mode refuses it", async () => {
  const webProject = join(root, "desktop-bridge-web");
  const desktopProject = join(root, "desktop-bridge-desktop");
  for (const project of [webProject, desktopProject]) {
    for (const [path, text] of Object.entries({
      ...FILES,
      "takten.json": JSON.stringify({ name: "bridge-test" }),
    })) {
      await Bun.write(join(project, path), text);
    }
  }

  // Keep CSP strictly unchanged.
  expect(buildEditorCsp("http://127.0.0.1:4310").meta).toBe(
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self' ws://127.0.0.1:4310 data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'",
  );

  // 1. Web mode (desktopBridge omitted): no desktop flag in hello, POST /_editor/desktop/action refuses with 404.
  const webEnv = await createEditorTestHost(webProject);
  const webOpened = await openEditor(webEnv.host, 0);
  const webOrigin = new URL(webOpened.url).origin;
  const webMessages: unknown[] = [];
  const webWs = new WebSocket(`${webOrigin.replace("http", "ws")}/_editor/code`, {
    protocols: [...codeWsProtocols(webOpened.token)],
    headers: { origin: webOrigin },
  } as never);
  webWs.onmessage = ({ data }) => webMessages.push(JSON.parse(data as string));

  try {
    const deadline = Date.now() + 15_000;
    while (webMessages.length === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(webMessages[0]).toMatchObject({ clearError: true });
    expect("desktop" in (webMessages[0] as Record<string, unknown>)).toBe(false);

    const webActionRes = await fetch(`${webOrigin}/_editor/desktop/action`, {
      method: "POST",
      headers: {
        Origin: webOrigin,
        Authorization: `Bearer ${webOpened.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ _tag: "OpenLauncher" }),
    });
    expect(webActionRes.status).toBe(404);
  } finally {
    webWs.close();
    await webOpened.stop?.();
    await webEnv.dispose();
  }

  // 2. Desktop mode (desktopBridge provided): hello has desktop: true, menu commands push over WS, POST validates auth + PageAction schema.
  const actions: PageAction[] = [];
  const listeners = new Set<(command: string) => void>();
  let unsubscribed = false;

  const desktopEnv = await createEditorTestHost(desktopProject);
  const desktopOpened = await openEditor(desktopEnv.host, 0, {
    desktopBridge: {
      onPageAction: (action) => actions.push(action),
      subscribeMenuCommand: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          unsubscribed = true;
        };
      },
    },
  });
  const desktopOrigin = new URL(desktopOpened.url).origin;
  const desktopMessages: unknown[] = [];
  const desktopWs = new WebSocket(`${desktopOrigin.replace("http", "ws")}/_editor/code`, {
    protocols: [...codeWsProtocols(desktopOpened.token)],
    headers: { origin: desktopOrigin },
  } as never);
  desktopWs.onmessage = ({ data }) => desktopMessages.push(JSON.parse(data as string));

  try {
    const deadline = Date.now() + 15_000;
    while (desktopMessages.length === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(desktopMessages[0]).toMatchObject({ clearError: true, desktop: true });

    for (const listener of listeners) listener("edit.undo");
    const menuDeadline = Date.now() + 15_000;
    while (
      !desktopMessages.some(
        (m) =>
          typeof m === "object" && m !== null && (m as { type?: string }).type === "desktopMenu",
      ) &&
      Date.now() < menuDeadline
    ) {
      await Bun.sleep(10);
    }
    expect(desktopMessages).toContainEqual({ type: "desktopMenu", command: "edit.undo" });

    // Auth checks
    const noAuth = await fetch(`${desktopOrigin}/_editor/desktop/action`, {
      method: "POST",
      headers: { Origin: desktopOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ _tag: "OpenLauncher" }),
    });
    expect(noAuth.status).toBe(403);

    const badOrigin = await fetch(`${desktopOrigin}/_editor/desktop/action`, {
      method: "POST",
      headers: {
        Origin: "http://evil.example",
        Authorization: `Bearer ${desktopOpened.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ _tag: "OpenLauncher" }),
    });
    expect(badOrigin.status).toBe(403);

    // Invalid payloads rejected by PageAction Schema
    const badPath = await fetch(`${desktopOrigin}/_editor/desktop/action`, {
      method: "POST",
      headers: {
        Origin: desktopOrigin,
        Authorization: `Bearer ${desktopOpened.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ _tag: "Reveal", path: ".takten/secret.ts" }),
    });
    expect(badPath.status).toBe(400);

    const badExcess = await fetch(`${desktopOrigin}/_editor/desktop/action`, {
      method: "POST",
      headers: {
        Origin: desktopOrigin,
        Authorization: `Bearer ${desktopOpened.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ _tag: "OpenLauncher", extra: true }),
    });
    expect(badExcess.status).toBe(400);

    const badMetrics = await fetch(`${desktopOrigin}/_editor/desktop/action`, {
      method: "POST",
      headers: {
        Origin: desktopOrigin,
        Authorization: `Bearer ${desktopOpened.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ _tag: "SetTitlebarMetrics", barHeight: 10 }),
    });
    expect(badMetrics.status).toBe(400);

    const malformedJson = await fetch(`${desktopOrigin}/_editor/desktop/action`, {
      method: "POST",
      headers: {
        Origin: desktopOrigin,
        Authorization: `Bearer ${desktopOpened.token}`,
        "Content-Type": "application/json",
      },
      body: "{bad json",
    });
    expect(malformedJson.status).toBe(400);

    const oversizedJson = await fetch(`${desktopOrigin}/_editor/desktop/action`, {
      method: "POST",
      headers: {
        Origin: desktopOrigin,
        Authorization: `Bearer ${desktopOpened.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ _tag: "SetTitle", title: "x".repeat(70_000), unsaved: false }),
    });
    expect(oversizedJson.status).toBe(413);

    const unknownTag = await fetch(`${desktopOrigin}/_editor/desktop/action`, {
      method: "POST",
      headers: {
        Origin: desktopOrigin,
        Authorization: `Bearer ${desktopOpened.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ _tag: "DeleteDisk" }),
    });
    expect(unknownTag.status).toBe(400);

    for (const badRevealPath of [
      "../escape.ts",
      ".git/config",
      "src\\main.ts",
      "src/\u0000main.ts",
    ]) {
      const badReveal = await fetch(`${desktopOrigin}/_editor/desktop/action`, {
        method: "POST",
        headers: {
          Origin: desktopOrigin,
          Authorization: `Bearer ${desktopOpened.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ _tag: "Reveal", path: badRevealPath }),
      });
      expect(badReveal.status).toBe(400);
    }
    expect(actions).toEqual([]);

    // Valid actions accepted and forwarded
    const validReveal = await fetch(`${desktopOrigin}/_editor/desktop/action`, {
      method: "POST",
      headers: {
        Origin: desktopOrigin,
        Authorization: `Bearer ${desktopOpened.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ _tag: "Reveal", path: "src/main.ts" }),
    });
    expect(validReveal.status).toBe(200);
    expect(validReveal.headers.get("cache-control")).toBe("no-store");

    const validMetrics = await fetch(`${desktopOrigin}/_editor/desktop/action`, {
      method: "POST",
      headers: {
        Origin: desktopOrigin,
        Authorization: `Bearer ${desktopOpened.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ _tag: "SetTitlebarMetrics", barHeight: 40 }),
    });
    expect(validMetrics.status).toBe(200);

    expect(actions).toEqual([
      { _tag: "Reveal", path: "src/main.ts" },
      { _tag: "SetTitlebarMetrics", barHeight: 40 },
    ]);
  } finally {
    desktopWs.close();
    await desktopOpened.stop?.();
    await desktopEnv.dispose();
  }
  expect(unsubscribed).toBe(true);
});

test("editor startup isolates runtime throws during plugins/editor module evaluation and reports the error", async () => {
  const dir = join(root, "plugin-eval-throw");
  const files = {
    ...FILES,
    "takten.json": `{"name":"plugin-eval-throw"}`,
    "plugins/editor.tsx": `throw new Error("boom during plugin module eval");\nexport const editorPlugins = [];\n`,
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text);
  const env = await createEditorTestHost(dir);
  const opened = await openEditor(env.host, 0);
  try {
    await using view = await openWebView({ width: 1280, height: 800 });
    await view.navigate(`${opened.url}#${opened.token}`);
    await view.evaluate(CLICK_HELPER);
    await waitInView(view, 'window.__clickByLabel("^Problems")');
    const diagnostic = await waitInView<string>(
      view,
      `[...document.querySelectorAll("[data-panel=problems] li")]
        .find(row => row.innerText.includes("boom during plugin module eval"))?.innerText`,
    );
    expect(diagnostic).toContain("plugins/editor.tsx");
  } finally {
    await opened.stop?.();
    await env.dispose();
  }
});

test("republishing a sprite set refreshes the same logical paths during an unsaved edit", async () => {
  const dir = join(root, "sprite-publication");
  const files = {
    ...FILES,
    "takten.json": JSON.stringify({ name: "sprites", plugins: [{ use: "@takten/media/models" }] }),
    "src/authoring.ts":
      FILES["src/authoring.ts"] +
      'import {authoring as camera} from "@takten/camera/authoring"; import {authoring as graphics} from "@takten/graphics3d/authoring"; registry.use(camera, graphics);',
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text);
  for (const path of ["assets/owl.voxel", "motions/owl.motion3d.json"]) {
    await Bun.write(
      join(dir, path),
      Bun.file(join(import.meta.dir, "../../cli/tests/fixtures/motion", path.split("/")[1]!)),
    );
  }
  const env = await createEditorTestHost(dir);
  const { url, token, stop } = await openEditor(env.host, 0);
  const { origin } = new URL(url);
  const { client, close } = await env.openSession();
  const bake = async (input: object) => {
    const reply = await fetch(origin + "/api/models/motion/bake", {
      method: "POST",
      headers: {
        Origin: origin,
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    });
    if (!reply.ok) throw new Error(await reply.text());
    return (await reply.json()) as {
      revision: string;
      candidateHash: string;
      previous: string | null;
      frames: { texture: string }[];
    };
  };
  try {
    const file = "scenes/main.scene";
    await client.run("entity.create", { file, entity: "pending" });
    const pngs: Uint8Array[] = [];
    for (const heading of [0, 90]) {
      const request = {
        model: "owl.voxel",
        name: "owl",
        recipe: {
          actions: [{ id: "cheer", samples: 2, loop: true }],
          headings: [heading],
          width: 128,
          height: 96,
          padding: 2,
          camera: "front",
        },
      };
      const { revision, candidateHash, previous, frames } = await bake(request);
      const before = client.state.assets;
      const path = frames[0]!.texture;
      expect(path).toBe("sprites/owl/0-0/0.png");
      await bake({ ...request, expectedRevision: revision, publish: { candidateHash, previous } });
      const deadline = Date.now() + 5000;
      while (client.state.assets === before && Date.now() < deadline) await Bun.sleep(10);
      expect(client.state.assets).not.toBe(before);
      expect(client.state.assets).toContain(path);
      expect(client.state.status.unsaved).toContain(file);
      const image = await fetch(origin + "/assets/" + path);
      expect(image.status).toBe(200);
      pngs.push(new Uint8Array(await image.arrayBuffer()));
    }
    expect(pngs[1]).not.toEqual(pngs[0]);
  } finally {
    close();
    await stop?.();
    await env.dispose();
  }
});

test("Assets previews material PNGs while Play reads their imported texels", async () => {
  const dir = join(root, "material-previews");
  for (const [path, text] of Object.entries({ ...FILES, "takten.json": '{"name":"materials"}' }))
    await Bun.write(join(dir, path), text);
  const textures = [
    ["stone path.layers.png", "layers", "workbench/assets/puff.png", 48, 48],
    ["weights.srgba.png", "srgba", "lamp-lit.png", 96, 160],
  ] as const;
  for (const [name, , file] of textures)
    await Bun.write(join(dir, "assets", name), Bun.file(join(EDITOR_FIXTURES, file)));
  const env = await createEditorTestHost(dir);
  const { url, token, stop } = await openEditor(env.host, 0);
  const { origin } = new URL(url);
  try {
    await using view = await openWebView({ width: 1280, height: 800 });
    await view.navigate(`${url}#${token}`);
    await view.evaluate(CLICK_HELPER);
    await waitInView(view, 'window.__clickByLabel("Assets")');
    const result = await fetch(origin + "/api/content/play", {
      method: "POST",
      headers: {
        Origin: origin,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ source: "disk" }),
    });
    if (!result.ok) throw new Error(await result.text());
    const play = (await result.json()) as { assets: { path: string; version: string }[] };
    for (const [name, kind, , width, height] of textures) {
      await waitInView(view, `window.__clickByLabel("${name}")`);
      for (const parent of [
        `[role=treeitem][title="assets/${name}"]`,
        `section[aria-label="${name}"]`,
      ]) {
        const selector = JSON.stringify(parent + " img");
        await waitInView(view, `Boolean(document.querySelector(${selector}))`);
        expect(
          await view.evaluate(`(async () => {
          const image = document.querySelector(${selector});
          await image.decode();
          return [image.naturalWidth, image.naturalHeight];
        })()`),
        ).toEqual([width, height]);
      }
      const version = play.assets.find((asset) => asset.path === name)!.version;
      const imported = await fetch(
        `${origin}/assets/${encodeURIComponent(name)}?snapshot=${version}`,
      );
      expect(imported.status).toBe(200);
      const texture = readMaterialTexture(await imported.bytes(), kind);
      expect([texture.width, texture.height, texture.layers]).toEqual([width, height, 1]);
    }
  } finally {
    await stop?.();
    await env.dispose();
  }
});

test("Play in a planar game leaves empty model drafts editable in session and on disk", async () => {
  const dir = join(root, "planar");
  for (const [path, text] of Object.entries({
    ...FILES,
    "takten.json": JSON.stringify({ name: "planar", plugins: [{ use: "@takten/media/models" }] }),
    "assets/icon.txt": "icon",
  }))
    await Bun.write(join(dir, path), text);
  const env = await createEditorTestHost(dir);
  const opened = await openEditor(env.host, 0);
  const { origin } = new URL(opened.url);
  const { client, close } = await env.openSession();
  try {
    expect((await fetch(origin)).status).toBe(200);
    const file = "assets/blank.voxel";
    await client.request({
      type: "run",
      name: "voxel.edit",
      input: { file, create: createVoxel() },
    });
    for (const source of ["session", "disk"]) {
      if (source === "disk")
        await client.request({
          type: "save",
          files: [file],
          expectedRevision: (await client.request({ type: "snapshot" })).revision,
        });
      const result = await fetch(origin + "/api/content/play", {
        method: "POST",
        headers: {
          Origin: origin,
          Authorization: `Bearer ${opened.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ source }),
      });
      if (!result.ok) throw new Error(await result.text());
      const play = (await result.json()) as { assets: { path: string }[] };
      expect(play.assets.map((item) => item.path)).toEqual(["icon.txt"]);
      expect(client.state.data.has(file)).toBe(true);
    }
  } finally {
    close();
    await opened.stop?.();
    await env.dispose();
  }
});

test("Play resolves an active entity through the same live lookup from both project modules", async () => {
  const dir = join(root, "scene-lookups");
  const files = {
    ...FILES,
    "takten.json": JSON.stringify({ name: "scene-lookups" }),
    "scenes/main.scene": '{"entities":{"hero":{}}}',
    "src/main.ts": `import { createApp } from "@takten/core";
import type { GameModule } from "@takten/build/runtime";
import { onSceneEnter, scenesPlugin } from "@takten/scene/runtime";
import { sceneEntities } from "@project/documents";
import { sceneEntities as byLayout } from "@project/prefabs";
import { Effect } from "effect";
export const inputs = [];
export const configure: GameModule["configure"] = options => Effect.succeed(
  createApp(options).use(scenesPlugin).startup(app => {
    onSceneEnter(app, ({instance, world}) => {
      if (!instance) return;
      const hero = sceneEntities["scenes/main.scene"](instance).require(world, "hero");
      Object.assign(globalThis, { sceneLookup: {
        shared: byLayout === sceneEntities,
        active: world.isActive(hero) && hero === instance.entities.get("hero"),
      }});
    });
  }),
);
`,
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text);
  const env = await createEditorTestHost(dir);
  try {
    const opened = await openEditor(env.host, 0);
    try {
      await using view = await openWebView({ width: 1280, height: 800 });
      await view.navigate(`${opened.url}#${opened.token}`);
      await view.evaluate(CLICK_HELPER);
      await waitInView(view, 'window.__clickByLabel("Play")');
      expect(await waitInView(view, "window.sceneLookup")).toEqual({ shared: true, active: true });
    } finally {
      await opened.stop?.();
    }
  } finally {
    await env.dispose();
  }
});

test("sequence export blocks a stale dynamic prefab and recovers after undo", async () => {
  const dir = join(root, "sequence-prefab");
  const file = "prefabs/marker.prefab";
  const marker = (x: number) => ({ root: "marker", entities: { marker: { Transform2D: { x } } } });
  const files = {
    "takten.json": JSON.stringify({ name: "sequence-prefab", startScene: { id: "main" } }),
    "scenes/main.scene": JSON.stringify({ entities: { fixed: { prefab: "prefabs/marker" } } }),
    [file]: JSON.stringify(marker(-1)),
    "assets/intro.timeline.json": JSON.stringify(newSequence({ id: "main" }, 60)),
    "src/authoring.ts":
      FILES["src/authoring.ts"] +
      `
import { animationKinds, animationCommands } from "@takten/animation/authoring";
export const dataKinds = animationKinds({ registry, events: [] });
export const commands = animationCommands;
`,
    "src/main.ts": `import { documents } from "@project/documents";
import { Animations, animationPlugin } from "@takten/animation";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin, Camera3D } from "@takten/camera";
import { createApp, type AppOptions } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { pixiRender } from "@takten/render-pixi";
import { defineScene, Library, loadPrefab } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const scenes = [defineScene({
  id: "main", layout: "scenes/main.scene",
  onEnter(ctx) {
    ctx.spawn(loadPrefab(documents["prefabs/marker.prefab"], ctx.world.getResource(Library).options));
    ctx.world.flush();
  },
})];
export const configure = (options: AppOptions) => Effect.succeed(
  createApp({ ...options, presentationEntities: 16 })
    .use(transformPlugin).use(assetsPlugin).use(spritePlugin).use(cameraPlugin)
    .use(graphics3D({ storage: "presentation" })).use(animationPlugin()).use(pixiRender())
    .presentationFrame("picture", app => {
      const paths = app.get(Animations);
      app.onDispose(paths.bindSpatialSequence(paths.timeline("intro.timeline.json"), () => app.stepIndex));
      const camera = app.presentation.spawn();
      addTransform3D(app.presentation, camera);
      app.presentation.add(camera, Camera3D);
      return () => {};
    }),
);
`,
  };
  for (const [name, text] of Object.entries(files)) await Bun.write(join(dir, name), text);
  const env = await createEditorTestHost(dir);
  const { url, token, stop } = await openEditor(env.host, 0);
  const { client, close } = await env.openSession();
  try {
    await using view = await openWebView({ width: 1280, height: 800 });
    await view.navigate(`${url}#${token}`);
    await view.evaluate(CLICK_HELPER);
    await waitInView(view, 'window.__clickByLabel("Assets")');
    await waitInView(
      view,
      `document.querySelector('[title="assets/intro.timeline.json"][role="treeitem"]')
      ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`,
    );
    const disabled = `[...document.querySelectorAll("button")].find(b => b.textContent.includes("Export MP4"))?.disabled`;
    await waitInView(view, disabled + " === false");
    await client.run("document.write", { file, document: marker(1) });
    const conflict = await waitInView<string>(
      view,
      `[...document.querySelectorAll('[role="alert"]')]
      .find(el => el.textContent.includes("${file}"))?.textContent`,
    );
    expect(conflict).toContain("save and reload");
    expect(await view.evaluate(disabled)).toBe(true);
    await client.request({ type: "undo" });
    await waitInView(view, disabled + " === false");
  } finally {
    close();
    await stop?.();
    await env.dispose();
  }
});

test("editor page wires codeLoaders into Play and exposes asset/scene subpackages only in PlayRun metadata", async () => {
  const dir = join(root, "subpackages-wiring");
  const files = {
    "takten.json": JSON.stringify(
      {
        name: "subpkg-demo",
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: {
              entries: { play: "src/playSubpackage.ts" },
            },
          },
        ],
        subpackages: {
          sfx: { assets: ["audio/sfx/**"] },
          scenes: { scenes: ["scenes/coop.scene"] },
        },
      },
      null,
      2,
    ),
    "tsconfig.json": JSON.stringify({ extends: "./.takten/tsconfig.json" }, null, 2),
    "src/playSubpackage.ts": `export const playMarker = "loaded-play-subpackage";\n`,
    "src/main.ts": `import { createApp } from "@takten/core";
import type { GameModule } from "@takten/build/runtime";
import { Platform } from "@takten/platform";
import { requireSubpackage } from "@project/subpackages";
import { Effect } from "effect";
export const inputs = [];
export const configure: GameModule["configure"] = (options, start) => Effect.gen(function* () {
  if (start.scene) {
    const platform = yield* Platform;
    yield* platform.loadSubpackage("play");
    Object.assign(globalThis, { playMarker: requireSubpackage("play").playMarker });
  }
  return createApp(options);
});
`,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform);
`,
    "scenes/main.scene": `{"entities":{}}`,
    "scenes/coop.scene": `{"entities":{}}`,
    "assets/audio/sfx/hit.txt": "hit-sound",
    "assets/ui/logo.txt": "logo-data",
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text);

  const env = await createEditorTestHost(dir);
  const opened = await openEditor(env.host, 0);
  const { origin } = new URL(opened.url);
  const headers = { Authorization: `Bearer ${opened.token}` };
  const messages: unknown[] = [];
  const ws = new WebSocket(`${origin.replace("http", "ws")}/_editor/code`, {
    protocols: [...codeWsProtocols(opened.token)],
    headers: { origin },
  } as never);
  ws.onmessage = ({ data }) => {
    messages.push(JSON.parse(data as string));
  };

  try {
    await using view = await openWebView({ width: 1280, height: 800 });
    await view.navigate(`${opened.url}#${opened.token}`);
    await view.evaluate(CLICK_HELPER);
    await waitInView(view, 'window.__clickByLabel("Play")');
    expect(await waitInView<string>(view, "window.playMarker")).toBe("loaded-play-subpackage");

    const state1 = (await (
      await fetch(`${origin}/api/content/state`, { headers })
    ).json()) as EditorContentStateResponse;
    // EditView snapshot.subpackages stays restricted to tables/locales (no asset/scene load gates in EditView).
    expect(state1.snapshot.subpackages).toEqual({});
    expect(state1.snapshot.assetSubpackages).toEqual({ "audio/sfx/hit.txt": "sfx" });
    expect(state1.snapshot.sceneSubpackages).toEqual({ "scenes/coop.scene": "scenes" });

    messages.length = 0;
    await Bun.write(join(dir, "assets/audio/sfx/boom.txt"), "boom-sound");
    const hasContentUpdated = () =>
      messages.some(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          "contentUpdated" in m &&
          (m as { readonly contentUpdated?: boolean }).contentUpdated === true,
      );
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !hasContentUpdated()) {
      await Bun.sleep(20);
    }
    expect(hasContentUpdated()).toBe(true);

    const state2 = (await (
      await fetch(`${origin}/api/content/state`, { headers })
    ).json()) as EditorContentStateResponse;
    expect(state2.snapshot.assetSubpackages).toEqual({
      "audio/sfx/boom.txt": "sfx",
      "audio/sfx/hit.txt": "sfx",
    });
  } finally {
    ws.close();
    await opened.stop?.();
    await env.dispose();
  }
});

test("asset-only path changes omit clearError and preserve told while code-hash-verified content updates send clearError: true", async () => {
  const dir = join(root, "asset-clear-error-guard");
  const validMain = `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`;
  const files = {
    "takten.json": JSON.stringify(
      {
        name: "asset-clear-error-guard",
        i18n: { dir: "locales", source: "zh-CN", locales: [] },
        subpackages: { sfx: { assets: ["audio/sfx/**"] } },
      },
      null,
      2,
    ),
    "tsconfig.json": JSON.stringify({ extends: "./.takten/tsconfig.json" }, null, 2),
    "src/main.ts": validMain,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform);
`,
    "scenes/main.scene": `{"entities":{}}`,
    "locales/zh-CN.messages": JSON.stringify({ hello: "Hello" }, null, 2) + "\n",
    "assets/audio/sfx/hit.txt": "hit-sound",
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text);

  const env = await createEditorTestHost(dir);
  const opened = await openEditor(env.host, 0);
  const { origin } = new URL(opened.url);
  const messages: Record<string, unknown>[] = [];
  const connectWs = (sink: unknown[]) => {
    const sock = new WebSocket(`${origin.replace("http", "ws")}/_editor/code`, {
      protocols: [...codeWsProtocols(opened.token)],
      headers: { origin },
    } as never);
    sock.onmessage = ({ data }) => {
      const parsed = JSON.parse(data as string) as unknown;
      if (typeof parsed === "object" && parsed !== null) sink.push(parsed);
      else sink.push({ raw: parsed });
    };
    return sock;
  };
  const until = async (pred: () => boolean) => {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && !pred()) await Bun.sleep(20);
    if (!pred()) {
      throw new Error(`until timeout: messages=${JSON.stringify(messages)}`);
    }
  };

  const ws1 = connectWs(messages);
  const { client, close: closeSession } = await env.openSession();
  try {
    await until(() => messages.some((m) => "buildId" in m));

    // 1. Active build error (`told = { error: "..." }`): adding an asset must NOT send clearError or wipe told.
    messages.length = 0;
    await Bun.write(join(dir, "src/main.ts"), "export const broken = (;\n");
    await until(() => messages.some((m) => typeof m["error"] === "string"));

    messages.length = 0;
    await Bun.write(join(dir, "assets/audio/sfx/boom.txt"), "boom-sound");
    await until(() => messages.some((m) => m["contentUpdated"] === true));
    const assetMsgOnError = messages.find((m) => m["contentUpdated"] === true)!;
    expect(assetMsgOnError["clearError"]).toBeUndefined();

    const probe1: Record<string, unknown>[] = [];
    const wsProbe1 = connectWs(probe1);
    try {
      await until(() => probe1.some((m) => typeof m["error"] === "string"));
    } finally {
      wsProbe1.close();
    }

    // 2. Restore valid main (same-build recovery clears banner without reload), hold unsaved scene edits, edit main -> `told = { error: null }`.
    messages.length = 0;
    await Bun.write(join(dir, "src/main.ts"), validMain);
    await until(() =>
      messages.some((m) => m["contentUpdated"] === true && m["clearError"] === true),
    );

    await client.run("entity.create", { file: "scenes/main.scene", entity: "pending" });
    messages.length = 0;
    await Bun.write(join(dir, "src/main.ts"), `${validMain}export const extraFlag = 1;\n`);
    await until(() => messages.some((m) => m["error"] === null));

    // Adding an asset while waiting for unsaved edits must keep `told = { error: null }` so saving later still reloads.
    messages.length = 0;
    await Bun.write(join(dir, "assets/audio/sfx/pending.txt"), "pending-sound");
    await until(() => messages.some((m) => m["contentUpdated"] === true));
    const assetMsgOnPending = messages.find((m) => m["contentUpdated"] === true)!;
    expect(assetMsgOnPending["clearError"]).toBeUndefined();

    messages.length = 0;
    const review = await client.request({ type: "list" });
    await client.request({
      type: "save",
      files: ["scenes/main.scene"],
      expectedRevision: review.revision,
    });
    await until(() => messages.some((m) => m["raw"] === "reload"));

    // 3. Managed i18n edit (`needsCodeHashCheck === true`) verifies code hash and sends `clearError: true`.
    messages.length = 0;
    await Bun.write(
      join(dir, "locales/zh-CN.messages"),
      JSON.stringify({ hello: "Hi" }, null, 2) + "\n",
    );
    await until(() => messages.some((m) => m["contentUpdated"] === true));
    const i18nMsg = messages.find((m) => m["contentUpdated"] === true)!;
    expect(i18nMsg["clearError"]).toBe(true);
  } finally {
    ws1.close();
    closeSession();
    await opened.stop?.();
    await env.dispose();
  }
});

test("editor page merges auto-discovered defineComponent exports into client registry and passes declared subpackages", async () => {
  const dir = join(root, "discovered-components-editor-page");
  const files = {
    "takten.json": JSON.stringify(
      {
        name: "discovered-demo",
        subpackages: {
          sfx: ["audio/sfx/**"],
          art: { assets: ["art/**"] },
        },
      },
      null,
      2,
    ),
    "tsconfig.json": JSON.stringify({ extends: "./.takten/tsconfig.json" }, null, 2),
    "src/components.ts": `import { defineComponent, f32 } from "@takten/ecs";
export const InlineStats = defineComponent("InlineStats", { hp: f32(10) });
`,
    "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform);
`,
    "prefabs/hero.prefab": JSON.stringify(
      { root: "hero", entities: { hero: { InlineStats: { hp: 25 } } } },
      null,
      2,
    ),
    "scenes/main.scene": JSON.stringify(
      { entities: { hero: { prefab: "prefabs/hero" } } },
      null,
      2,
    ),
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text);

  const env = await createEditorTestHost(dir);
  const opened = await openEditor(env.host, 0);
  const { origin } = new URL(opened.url);
  try {
    const html = await (await fetch(origin)).text();
    const scriptMatch = /src="(\/code\/[^"]+)"/.exec(html);
    expect(scriptMatch).not.toBeNull();
    const bundleText = await (await fetch(`${origin}${scriptMatch![1]}`)).text();
    expect(bundleText.includes("InlineStats")).toBe(true);
    expect(/subpackages:\s*\[\s*"sfx",\s*"art"\s*\]/.test(bundleText)).toBe(true);
  } finally {
    await opened.stop?.();
    await env.dispose();
  }
});

test("editor page bundle instruments project .tsx files with jsxDEV debugSource while preserving auto-reactivity", async () => {
  const dir = join(root, "play-tsx-debug-source");
  const files = {
    "takten.json": JSON.stringify({ name: "play-tsx-debug-source" }, null, 2),
    "tsconfig.json": JSON.stringify({ extends: "./.takten/tsconfig.json" }, null, 2),
    "src/hud.tsx":
      [
        `import { Box, signal, Text } from "@takten/ui";`,
        `const hp = signal(100);`,
        `export function Hud() {`,
        `  return (`,
        `    <Box sourceId="hud-root" style={{ width: 200, height: 60 }}>`,
        `      <Text sourceId="hud-hp">{hp()}</Text>`,
        `    </Box>`,
        `  );`,
        `}`,
      ].join("\n") + "\n",
    "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
export { Hud } from "./hud";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform);
`,
    "scenes/main.scene": JSON.stringify({ entities: {} }, null, 2),
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text);

  const env = await createEditorTestHost(dir);
  const opened = await openEditor(env.host, 0);
  const { origin } = new URL(opened.url);
  try {
    const html = await (await fetch(origin)).text();
    const scriptMatch = /src="(\/code\/[^"]+)"/.exec(html);
    expect(scriptMatch).not.toBeNull();
    const bundleText = await (await fetch(`${origin}${scriptMatch![1]}`)).text();
    expect(bundleText).toContain('fileName: "src/hud.tsx"');
    expect(bundleText).toContain("lineNumber: 5");
    expect(bundleText).toContain("columnNumber: 5");
    // Auto-reactive child wrapping `() => hp()` is preserved alongside debugSource.
    expect(bundleText).toMatch(/\(\)\s*=>\s*hp\(\)/);
  } finally {
    await opened.stop?.();
    await env.dispose();
  }
});

test("bundleScriptDigest ignores Bun module paths and source map links while catching code changes", async () => {
  const baseline = await bundleScriptDigest({
    text: async () =>
      [
        "// ../tmp/engine-cli-test/proj/src/components.ts",
        'var Player = "ok";',
        "//# debugId=1111111111111111",
        "//# sourceMappingURL=main-aaaa.js.map",
      ].join("\n"),
  });
  const pathVariants = await bundleScriptDigest({
    text: async () =>
      [
        "// /tmp/engine-cli-test/proj/src/components.ts",
        'var Player = "ok";',
        "//# debugId=2222222222222222",
        "//# sourceMappingURL=main-bbbb.js.map",
      ].join("\n"),
  });
  const codeChanged = await bundleScriptDigest({
    text: async () =>
      [
        "// /tmp/engine-cli-test/proj/src/components.ts",
        'var Player = "changed";',
        "//# debugId=2222222222222222",
        "//# sourceMappingURL=main-bbbb.js.map",
      ].join("\n"),
  });
  expect(pathVariants).toBe(baseline);
  expect(codeChanged).not.toBe(baseline);
});
