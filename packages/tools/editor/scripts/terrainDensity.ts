/** Run with bun scripts/terrainDensity.ts [screenshots] in the editor package. */
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { DataReader } from "@takten/assets";
import { readTerrain, terrainDensity } from "@takten/graphics3d";
import { affine3D, type Vec3 } from "@takten/math";
import { scatterSurface } from "@takten/procgen";
import { TestEditor } from "./editor";

const editor = await TestEditor.open("spatial");
const { page } = editor;
const output = process.argv[2] ?? editor.root;
const source = "ridge.terrain.json";
const path = editor.file("assets/" + source);
const button = (name: string) => ({ role: "button", name });
const input = (name: string) => ({ css: "input", name });
const grid = {
  columns: 24,
  rows: 16,
  width: 12,
  depth: 8,
  heights: Array.from({ length: 25 * 17 }, (_, i) => (Math.floor(i / 17) + (i % 17) - 20) / 48),
  colors: Array<number>(25 * 17).fill(0xffffff),
};
const tile = { source, x: 3, endX: 21, z: 2, endZ: 14 };
const valley = { x: -4.4, z: 3.3, qy: 0.316227766, qw: 0.948683298, scaleX: 1.1 };
const echo = { x: 4.4, z: -3.3, qy: -0.15, qw: 0.988685997, scaleX: 0.85 };
const read = async () => readTerrain(new DataReader(await Bun.file(path).json(), path));

async function capture(name: string) {
  const file = join(output, "density-" + name + ".png");
  await page.screenshot(file);
  return "data:image/png;base64," + Buffer.from(await Bun.file(file).bytes()).toString("base64");
}

async function view(name: string) {
  await page.move({ x: 720, y: 215 });
  await page.waitFor(button("Foliage"));
  return page.evaluate(
    async (url) => {
      const image = new Image();
      image.src = url;
      await image.decode();
      const box = document.querySelector("[data-canvas]")!.getBoundingClientRect();
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(box.width / 2) - 5;
      canvas.height = Math.floor(box.height / 3);
      const ctx = canvas.getContext("2d")!;
      const top = Math.floor(box.top + box.height / 3);
      const left = Math.ceil(box.left + 5);
      const strips = [left + canvas.width, left].map((x) => {
        ctx.drawImage(image, -x, -top);
        return canvas.toDataURL();
      });
      // The last strip contains the rotated green tile. Start the drag at its center.
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let x = 0,
        y = 0,
        count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 1]! <= data[i]! + 25 || data[i + 1]! <= data[i + 2]! + 40) continue;
        x += (i / 4) % canvas.width;
        y += Math.floor(i / 4 / canvas.width);
        count++;
      }
      return { strips, count, x: left + Math.round(x / count), y: top + Math.round(y / count) };
    },
    await capture(name),
  );
}

async function checkPlay(name: string, points: Vec3[]) {
  await page.press("Meta+Enter");
  await page.waitFor(button("Pause"));
  const missing = await page.evaluate(
    async (url, points) => {
      const image = new Image();
      image.src = url;
      await image.decode();
      const frame = document.createElement("canvas");
      frame.width = image.width;
      frame.height = image.height;
      const ctx = frame.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(image, 0, 0);
      const canvas = document.querySelector("[data-game] canvas")!;
      const screen = canvas.getBoundingClientRect();
      return points.filter((p) => {
        const col = Math.floor(screen.x + screen.width / 2 + (p.x * screen.height) / 22);
        const row = Math.floor(screen.y + screen.height / 2 + (p.z * screen.height) / 22);
        const rgb = ctx.getImageData(col, row, 1, 1).data;
        return rgb[0]! >= 50 || rgb[1]! <= 65 || rgb[1]! >= 125;
      });
    },
    await capture(name),
    points,
  );
  assert.deepEqual(missing, []);
  await page.press("Meta+Enter");
  await page.waitFor(button("Terrain brush"));
}

async function checkToolbar() {
  const clipped = await page.evaluate(() => {
    const canvas = document.querySelector("[data-canvas]")!;
    const box = canvas.getBoundingClientRect();
    return [...canvas.querySelectorAll<HTMLElement>("[role=toolbar] button, [role=toolbar] input")]
      .filter((el) => {
        if (!el.checkVisibility() || !el.clientWidth) return false;
        const rect = el.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return (
          rect.left < box.left ||
          rect.right > box.right ||
          rect.top < box.top ||
          rect.bottom > box.bottom ||
          !el.contains(hit) ||
          el.scrollWidth > el.clientWidth + 2
        );
      })
      .map((el) => el.getAttribute("aria-label") ?? el.innerText);
  });
  assert.deepEqual(clipped, []);
}

async function save(check: (data: Awaited<ReturnType<typeof read>>) => boolean) {
  await page.press("Meta+s");
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const data = await read();
    if (check(data)) return data;
    await Bun.sleep(50);
  }
  throw new Error("The expected terrain revision did not reach disk");
}

async function openBrush() {
  await editor.start();
  await page.click(editor.row("ridge"));
  await page.click(button("Terrain brush"));
  await page.click(button("Foliage"));
  await page.fill(input("Density"), "85");
  await page.fill(input("Radius"), "2");
  await page.fill(input("Strength"), "100");
  await editor.focusCanvas();
  await page.press("Meta+=");
  await page.press("Meta+=");
  await page.waitFor(button("Erase foliage"));
  await checkToolbar();
}

try {
  await Bun.write(path, JSON.stringify(grid));
  const authoring = editor.file("src/authoring.ts");
  await Bun.write(
    authoring,
    (await Bun.file(authoring).text()) +
      `
import { simulationTerrainKind } from "@takten/graphics3d/authoring";
export const dataKinds = [simulationTerrainKind()];
`,
  );
  await Bun.write(
    editor.file("scenes/clearing.scene"),
    JSON.stringify({
      entities: {
        valley: { domain: "presentation", Transform3D: valley },
        ridge: {
          domain: "presentation",
          parent: "valley",
          Transform3D: {},
          Terrain3D: tile,
          Surface3D: { kind: "basic", color: "#86ac72" },
        },
        echo: {
          domain: "presentation",
          Transform3D: echo,
          Terrain3D: { ...tile, stride: 2 },
          Surface3D: { kind: "basic", color: "#dbb678" },
        },
      },
    }),
  );
  await Bun.write(
    editor.file("src/main.ts"),
    `
import { assetsPlugin } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { createApp, FRAME_ORDER, type AppOptions } from "@takten/core";
import { graphics3D, Primitive3D, Surface3D, Terrain3D, terrainDensity, terrainSource } from "@takten/graphics3d";
import { Platform } from "@takten/platform";
import { scatterSurface } from "@takten/procgen";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, ChildOf, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

export const inputs = [];
export const configure = Effect.fn("Meadow.configure")(function* (options: AppOptions) {
  const platform = yield* Platform;
  return createApp({ maxEntities: 64, presentationEntities: 512, deterministic: true, rollback: true, ...options })
    .use(scenesPlugin).use(transformPlugin).use(assetsPlugin).use(spritePlugin).use(cameraPlugin)
    .use(graphics3D({ storage: "presentation" }))
    .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender())
    .presentationFrame("meadow.plant", (app) => {
      const world = app.presentation;
      const tiles = world.query(Terrain3D);
      let planted = false;
      return () => {
        if (app.isEditorPreview || planted || !tiles.count()) return;
        const camera = world.spawn();
        addTransform3D(world, camera, { y: 20, qx: -Math.SQRT1_2, qw: Math.SQRT1_2 });
        world.add(camera, Camera3D, { projection: "orthographic", height: 22, clearColor: 0x242831 });
        const surface = terrainSource(app, "ridge.terrain.json");
        const scatter = scatterSurface({
          surface,
          density: terrainDensity(surface),
          seed: 430,
          spacing: 0.5,
          scale: [0.8, 1.2],
        });
        const poses = scatter({ x: -4.5, y: -3, width: 9, height: 6 });
        const parents = Array.from({ length: tiles.count() }, (_, i) => tiles.seek(i));
        for (const parent of parents) for (const pose of poses) {
          const plant = world.spawn();
          const size = 0.22 * pose.scaleX;
          world.relate(plant, ChildOf, parent);
          addTransform3D(world, plant, { ...pose, y: pose.y + 0.12, scaleX: size, scaleY: 0.32, scaleZ: size });
          world.add(plant, Primitive3D, { kind: "cylinder" });
          world.add(plant, Surface3D, { kind: "basic", color: 0x155b3a });
        }
        planted = true;
      };
    }, FRAME_ORDER.poseInput);
});
`,
  );
  await openBrush();
  const { x, y, count, strips } = await view("empty");
  assert.ok(count > 5000, "Missing rotated tile");
  const from = { x: x - 65, y },
    to = { x: x + 65, y };
  await page.drag(from, to, async () => {
    assert.deepEqual(await read(), grid);
    await capture("dragging");
  });
  const painted = await save((field) => !!field.density);
  assert.deepEqual(painted.heights, grid.heights);
  assert.deepEqual(painted.colors, grid.colors);
  const peak = Math.max(...painted.density!);
  assert.ok(peak > 0.75 && peak <= 0.85, "The brush must approach the entered density");
  const scatter = scatterSurface({
    surface: painted,
    density: terrainDensity(painted),
    seed: 430,
    spacing: 0.5,
    scale: [0.8, 1.2],
  });
  const poses = scatter({ x: -4.5, y: -3, width: 9, height: 6 });
  assert.ok(poses.length > 10);
  const points = [valley, echo].flatMap((placement) => {
    const basis = affine3D.fromTRS(affine3D.identity(), {
      y: 0,
      qx: 0,
      qz: 0,
      scaleY: 1,
      scaleZ: 1,
      ...placement,
    });
    return poses.map((pose) => affine3D.transformPoint({ x: 0, y: 0, z: 0 }, basis, pose));
  });
  const wide = await view("wide");
  assert.ok(wide.strips.every((strip, i) => strip !== strips[i]));
  const matches = (image: typeof wide) =>
    image.strips.every((strip, i) => strip === wide.strips[i]);
  await page.click(button("Erase foliage"));
  await page.drag(from, to, async () => {
    await capture("erase");
    await page.press("Escape");
  });
  assert.ok(matches(await view("cancelled")), "Cancelling must restore both displays");
  await page.drag(from, to);
  const erased = await save((data) => data.density!.some((v, i) => v < painted.density![i]!));
  assert.deepEqual(erased.heights, grid.heights);
  assert.ok((await view("erased")).strips.every((strip, i) => strip !== wide.strips[i]));
  await page.press("Meta+z");
  assert.ok(matches(await view("undo")), "One undo must restore both displays");
  await checkPlay("play-draft", points);
  assert.deepEqual(await read(), erased);
  assert.deepEqual(
    await save((data) => data.density!.every((v, i) => v === painted.density![i])),
    painted,
  );
  await editor.stop();
  await openBrush();
  assert.deepEqual(await read(), painted);
  assert.ok(matches(await view("reopened")), "Both planted tiles must match after reopening");
  await checkPlay("play", points);
  await page.resize(960, 700);
  await page.goto(
    await page.evaluate(() => {
      const next = new URL(location.href);
      next.searchParams.set("lang", "zh-CN");
      return next.href;
    }),
  );
  await page.waitFor({ css: "[data-canvas] canvas" });
  await page.click(button("地形笔刷"));
  await page.click(button("植被"));
  await page.fill(input("密度"), "85");
  await page.fill(input("半径"), "2");
  await page.fill(input("强度"), "100");
  await page.click(button("擦除植被"));
  await page.click(button("擦除植被"));
  assert.equal(
    await page.evaluate(
      () => document.querySelector<HTMLInputElement>('input[aria-label="密度"]')?.value,
    ),
    "85",
  );
  await editor.focusCanvas();
  await page.press("Shift+f");
  await page.press("Meta+=");
  await page.waitFor(button("擦除植被"));
  await checkToolbar();
  await capture("narrow");
  assert.equal(await page.count({ css: "[data-notice-root]" }), 0);
  console.log(
    "Verified",
    poses.length,
    "placements per tile in draft and saved Play. Peak density",
    peak,
  );
} catch (error) {
  await capture("failure");
  console.error(page.logs.slice(-5));
  throw error;
} finally {
  await editor.stop();
  page[Symbol.dispose]();
}
