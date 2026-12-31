/** Exercise lighting through the editor, its real project session and a Web release. */
import { strict as assert } from "node:assert";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { readLightProbeData } from "@takten/graphics3d";
import { bakeDirectionalShadow } from "@takten/media/model-bake";
import { componentsOf, entitiesOf } from "@takten/scene";
import { temporaryFolder } from "@takten/tools-host";
import { grid } from "../../media/tests/gridFixture";
import { openEditor } from "../src/run";
import { createEditorTestHost, withEditorRoutes } from "../src/testing";
import { Page } from "./page";

await using folder = await temporaryFolder("takten-light-review-");
const root = join(folder.path, "courtyard");
const output = process.argv[2] ?? folder.path;
await mkdir(output, { recursive: true });
const write = (path: string, content: string | Uint8Array | object) =>
  Bun.write(
    join(root, path),
    typeof content === "string" || content instanceof Uint8Array
      ? content
      : JSON.stringify(content),
  );
const file = "scenes/courtyard.scene";
const dark = "previous.layers.png";
const sun = "sun.layers.png";
const bounce = "hall.probes";
const config = { name: "courtyard", startScene: file, plugins: [{ use: "@takten/media/models" }] };
await write("takten.json", config);
await write(
  "src/authoring.ts",
  `
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, camera, graphics);
`,
);
const game = (install: boolean) =>
  `
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect, Layer } from "effect";
export const inputs = [];
export const configure = Effect.fn("Courtyard.configure")(function* (options) {
  const platform = yield* Platform;
  const probes = {};
  return createApp({ maxEntities:64, presentationEntities:64, ...options })
    .use(scenesPlugin).use(transformPlugin).use(assetsPlugin).use(spritePlugin).use(cameraPlugin)
    .use(graphics3D({ storage:"presentation", probes }))
    INSTALL
    .use(platform.name==="headless"?headlessRender({ platform }):pixiRender());
});
`.replace(
    "INSTALL",
    install
      ? '.layer(Layer.effectDiscard(Effect.gen(function* () { probes.courtyard = yield* platform.fetchBytes("hall.probes"); })))'
      : "",
  );
await write("src/main.ts", game(false));
const old = await bakeDirectionalShadow([], { x: 0, y: 1, z: 0 }, { side: 64 });
await write("assets/" + dark, old);
await write("assets/clay.glb", await grid(false, 1, 3));
const light = {
  domain: "presentation",
  Transform3D: {
    x: -3.2,
    y: 3.1,
    z: 0.4,
    qx: -0.4474496841370415,
    qy: -0.3848067283578557,
    qw: 0.8072871620285964,
  },
  Light3D: { kind: "directional", intensity: 3.8, bakedShadow: dark, bakedTexelSize: 0.04 },
};
const solid = (
  x: number,
  y: number,
  z: number,
  scaleX: number,
  scaleY: number,
  scaleZ: number,
  color: string,
) => ({
  domain: "presentation",
  Transform3D: { x, y, z, scaleX, scaleY, scaleZ },
  Primitive3D: { castShadow: true, receiveShadow: true },
  Surface3D: { color },
});
const wall = solid(-2, 1, -1, 2, 2, 0.1, "#b44e21");
const entities = {
  sun: light,
  hall: {
    domain: "presentation",
    Transform3D: { y: 1 },
    LightProbeVolume3D: { source: "courtyard", intensity: 1.3 },
  },
  fill: {
    domain: "presentation",
    Transform3D: { x: 3, y: 2 },
    Light3D: { kind: "ambient", intensity: 0.32 },
  },
  wall: { ...wall, Surface3D: { ...wall.Surface3D, emissive: "#ff3410" } },
  clay: {
    domain: "presentation",
    Transform3D: { x: 2.25, y: 1, z: -1 },
    Model3D: { source: "clay.glb", castShadow: true },
  },
  floor: solid(0, -0.15, 0, 6.8, 0.3, 5.2, "#d0cabd"),
  pier: solid(-1, 0.8, 0.25, 0.42, 1.6, 0.42, "#496071"),
  post: solid(0.85, 0.8, 0.25, 0.42, 1.6, 0.42, "#496071"),
  lintel: solid(-0.075, 1.73, 0.25, 2.5, 0.26, 0.72, "#aa5a3c"),
  // The floor framed in the default inspection camera. Keep its pose and projection in the game.
  camera: {
    domain: "presentation",
    Transform3D: {
      x: 6.798095501197775,
      y: 5.515079584331479,
      z: 9.064127334930367,
      qw: 0.923305061152576,
      qx: -0.21796275840160825,
      qy: 0.3077683537175253,
      qz: 0.07265425280053608,
    },
    Camera3D: { fovY: (Math.PI * 50) / 180, near: 0.01, far: 100000, clearColor: "#242831" },
  },
};
await write(file, { entities });
await write("scenes/loft.scene", {
  entities: { sun: light, basin: solid(0, 0, 0, 4, 1, 4, "#679278") },
});
using page = await Page.open(1440, 900);
const button = (name: string) => ({ role: "button", name });
const select = (id: string) => page.click({ css: '[data-entity-id="' + id + '"]' });
const press = (name: string) => page.click(button(name));
const check = (name: string) => page.click({ role: "checkbox", name });
const scene = () => Bun.file(join(root, file)).json() as Promise<{ entities: typeof entities }>;
const startShadow = async () => {
  await press("Bake shadow");
  await check("clay · clay.glb");
  await check("lintel · Box");
  await check("pier · Box");
  await check("post · Box");
  await press("Bake");
};
async function settle() {
  await page.evaluate(async () => {
    for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
  });
}
async function receiver(name: string) {
  await settle();
  const path = join(output, "lighting-" + name + ".png");
  await page.screenshot(path);
  const image =
    "data:image/png;base64," + Buffer.from(await Bun.file(path).bytes()).toString("base64");
  return page.evaluate(async (url) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const { left, top, width, height } = document.querySelector("canvas")!.getBoundingClientRect();
    const canvas = document.createElement("canvas");
    canvas.width = 164;
    canvas.height = 22;
    const context = canvas.getContext("2d")!;
    context.drawImage(img, -Math.round(left + width / 2 - 90), -Math.round(top + height / 2 + 2));
    return canvas.toDataURL();
  }, image);
}
const env = await createEditorTestHost(root);
const hold = () => ({
  ready: Promise.withResolvers<number>(),
  resume: Promise.withResolvers<void>(),
});
let held = hold();
async function waitForBake() {
  await page.waitFor(button("Cancel"));
  const status = await Promise.race([
    held.ready.promise,
    Bun.sleep(10000).then(() => {
      throw new Error("No lighting response to hold");
    }),
  ]);
  assert.equal(status, 200);
}
let afterStage: (() => Promise<void>) | undefined;
const server = withEditorRoutes(env.host, {
  "/_editor/upload": (next) => async (request, path) => {
    const response = await next(request, path);
    if (response.ok && afterStage) await afterStage();
    return response;
  },
  "/api/models/lighting": (next) => async (request, path) => {
    const current = held;
    const response = await next(request, path);
    current.ready.resolve(response.status);
    await current.resume.promise;
    return response;
  },
});
let size: { width: number; height: number };
let preview: string;
try {
  const { url, token, stop } = await openEditor(server, 0);
  const { client, close } = await env.openSession();
  try {
    const unchanged = () => {
      assert.deepEqual(client.state.assets, ["clay.glb", dark]);
      assert.equal(client.state.history.length, 0);
      assert.equal(
        componentsOf(entitiesOf(client.state.documents.get(file)!).sun!).Light3D?.bakedShadow,
        dark,
      );
    };
    await page.goto(url + "?lang=en#" + token);
    await page.waitFor({ css: "canvas" });
    await press("Show Grid");
    await select("sun");
    const entered = await receiver("entry");
    await startShadow();
    await waitForBake();
    await press("Cancel");
    held.resume.resolve();
    assert.equal(await receiver("cancel"), entered);
    unchanged();
    held = hold();
    await startShadow();
    await waitForBake();
    await press("courtyard Entry");
    await page.click({ role: "option", name: "loft" });
    await select("sun");
    const before = await receiver("loft");
    held.resume.resolve();
    assert.equal(await receiver("late"), before);
    unchanged();
    await page.click({ role: "tab", name: /^courtyard/ });
    await select("floor");
    await press("Frame Selection");
    await select("sun");
    await startShadow();
    await press("Current");
    const original = await receiver("current");
    await press("Baked");
    const baked = await receiver("shadow");
    assert.notEqual(baked, original);
    await press("Close lighting review");
    assert.equal(await receiver("dismiss"), original);
    unchanged();
    await startShadow();
    await page.waitFor(button("Save field"));
    await page.press("Meta+Enter");
    await page.waitFor(button("Pause"));
    assert.equal(await page.count({ css: '[aria-label="Lighting review"]' }), 0);
    unchanged();
    await page.press("Meta+Enter");
    await page.waitFor(button("Bake shadow"));
    assert.equal(await receiver("after-play"), original);
    unchanged();
    await startShadow();
    await page.waitFor(button("Save field"));
    await write("assets/clay.glb", await grid(false, 0.8, 3));
    // The watcher may have withdrawn the review before the click reaches the button.
    await page.evaluate(() => {
      const actions = document.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Lighting review"] button',
      );
      [...actions].find((action) => action.innerText === "Save field")?.click();
    });
    await page.waitFor({ role: "alert", name: /clay.glb/ });
    await page.waitUntilGone(button("Save field"));
    unchanged();
    await page.click({ css: "button:enabled", name: "Bake" });
    await page.waitFor(button("Save field"));
    const destination = { role: "textbox", name: "Output file" };
    await page.fill(destination, dark);
    await page.waitFor({ role: "alert", name: /File exists/ });
    assert.equal(await page.count({ css: "button:disabled", name: "Save field" }), 1);
    await page.fill(destination, sun);
    // A concurrent edit can land after staging, before the asset move.
    afterStage = async () => {
      await write("assets/clay.glb", await grid(false, 0.6, 3));
      afterStage = undefined;
    };
    await press("Save field");
    await page.waitFor({ role: "alert", name: /clay.glb/ });
    assert.equal(afterStage, undefined);
    unchanged();
    assert.equal(await Bun.file(join(root, "assets", sun)).exists(), false);
    await page.click({ css: "button:enabled", name: "Bake" });
    await page.waitFor(button("Save field"));
    const accepted = await receiver("reviewed");
    await press("Save field");
    await page.waitFor({ css: "button:enabled", name: "Assign to light" });
    assert.equal(await receiver("saved"), original);
    await press("Assign to light");
    await page.waitFor(button("Bake shadow"));
    assert.equal(await receiver("assigned"), accepted);
    await press("Undo");
    assert.equal(await receiver("undo"), original);
    assert.ok(await Bun.file(join(root, "assets", sun)).exists());
    assert.deepEqual(await Bun.file(join(root, "assets", dark)).bytes(), new Uint8Array(old));
    await press("Bake shadow");
    await page.click({ role: "combobox", name: "Lighting field" });
    await page.click({ role: "option", name: sun });
    await press("Open field");
    await page.waitFor(button("Assign to light"));
    assert.equal(await receiver("reopened"), accepted);
    await press("Assign to light");
    await press("Save");
    await page.waitFor({
      css: 'button[aria-label="Save"]:disabled,button[aria-label="Save"][aria-disabled="true"]',
    });
    assert.equal((await scene()).entities.sun.Light3D.bakedShadow, sun);
    await select("hall");
    await press("Bake probes");
    await check("wall · Box");
    await check("floor · Box");
    await check("sun · Directional");
    await press("Bake");
    await press("Current");
    const direct = await receiver("direct");
    await press("Baked");
    preview = await receiver("bounce");
    assert.notEqual(preview, direct);
    await press("Save field");
    await page.waitFor({ role: "status", name: "Saved assets/hall.probes" });
    assert.match(
      await page.evaluate(
        () => document.querySelector<HTMLElement>('[aria-label="Lighting review"]')!.innerText,
      ),
      /Probe source .*courtyard/,
    );
    assert.equal(
      readLightProbeData(await Bun.file(join(root, "assets", bounce)).bytes(), bounce).validCount >
        0,
      true,
    );
    await page.click({ role: "button", name: "Back", within: '[aria-label="Lighting review"]' });
    await page.click({ role: "combobox", name: "Lighting field" });
    await page.click({ role: "option", name: bounce });
    await press("Open field");
    await page.waitFor(button("Current"));
    assert.equal(await receiver("probe-reopened"), preview);
    size = await page.evaluate(() => {
      const { width, height } = document.querySelector("canvas")!;
      return { width, height };
    });
  } catch (error) {
    await page.screenshot(join(output, "lighting-failure.png"));
    console.error(
      await page.evaluate(() => document.body.innerText.slice(0, 700)),
      page.logs.slice(-3),
    );
    throw error;
  } finally {
    held.resume.resolve();
    await page.goto("about:blank");
    await close();
    await stop?.();
  }
} finally {
  await env.dispose();
}
await write("src/main.ts", game(true));
const cli = join(import.meta.dir, "../../cli/src/main.ts");
const build = Bun.spawn(
  [process.execPath, cli, "build", "--source", "disk", "--target", "web", root],
  { stdout: "inherit", stderr: "inherit" },
);
assert.equal(await build.exited, 0);
const dist = join(root, "dist/web");
for (const chunk of await readdir(join(dist, "code"))) {
  if (chunk.endsWith(".js"))
    assert.doesNotMatch(
      await Bun.file(join(dist, "code", chunk)).text(),
      /bakeDirectionalShadow|cachedLightProbeVolume|baked shadow: side must|light probe bake: |@gltf-transform\/core/,
    );
}
const gameServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const route = new URL(request.url).pathname;
    const path = join(dist, route === "/" ? "index.html" : route);
    return path.startsWith(dist + "/")
      ? new Response(Bun.file(path))
      : new Response(null, { status: 404 });
  },
});
try {
  await page.resize(size.width, size.height);
  await page.goto(String(gameServer.url));
  await page.waitFor({ css: "#game canvas" });
  await page.waitUntilGone({ css: ".engine-start" });
  assert.equal(await receiver("web"), preview);
} finally {
  await gameServer.stop(true);
}
