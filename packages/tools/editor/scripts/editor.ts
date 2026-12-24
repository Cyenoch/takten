import { constants, cpSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { atExit, temporaryFolder } from "@takten/tools-host";

import { Page, type Target } from "./page";

const CHECKOUT = resolve(import.meta.dir, "../../../..");
const FIXTURES = resolve(import.meta.dir, "../tests/fixtures");
const MEDIA_FIXTURES = resolve(import.meta.dir, "../../media/tests/fixtures");

const copy = (from: string, to: string) =>
  cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    filter: (path) => !/\/(?:\.takten|dist)$/.test(path),
  });

async function populateMapmaker(dest: string): Promise<void> {
  const source = join(FIXTURES, "mapmaker");
  await Bun.write(
    join(dest, "takten.json"),
    JSON.stringify({ name: "mapmaker", startScene: "scenes/crypt.scene" }, null, 2) + "\n",
  );
  for (const file of [
    "country.png",
    "country.tileset.json",
    "country.wfc.json",
    "country.tilemap.json",
    "crypt.png",
    "crypt.tileset.json",
    "crypt.wfc.json",
    "crypt.tilemap.json",
    "orchard.tilemap.json",
  ]) {
    await Bun.write(join(dest, "assets", file), Bun.file(join(source, file)));
  }
  for (const scene of ["country.scene", "crypt.scene", "orchard.scene"]) {
    await Bun.write(join(dest, "scenes", scene), Bun.file(join(source, scene)));
  }
  await Bun.write(
    join(dest, "src/orchard.ts"),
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
    join(dest, "src/authoring.ts"),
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
    join(dest, "src/main.ts"),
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

export const configure = Effect.fn("Mapmaker.configure")(function* (options: AppOptions) {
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

async function populateSpatial(dest: string): Promise<void> {
  await Bun.write(
    join(dest, "takten.json"),
    JSON.stringify(
      {
        name: "spatial",
        startScene: "scenes/clearing.scene",
        plugins: [{ use: "@takten/media/models" }],
      },
      null,
      2,
    ) + "\n",
  );
  await Bun.write(join(dest, "assets/head.voxel"), Bun.file(join(MEDIA_FIXTURES, "head.voxel")));
  await Bun.write(join(dest, "scenes/clearing.scene"), JSON.stringify({ entities: {} }) + "\n");
  await Bun.write(
    join(dest, "src/authoring.ts"),
    `import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";

export const registry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map((layer) => layer.name) },
}).use(transform, sprite, camera, graphics);
`,
  );
  await Bun.write(
    join(dest, "src/main.ts"),
    `import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";

export const inputs = [];

export const configure = Effect.fn("SpatialFixture.configure")(function* (options: AppOptions) {
  const platform = yield* Platform;
  return createApp({ maxEntities: 64, deterministic: true, rollback: true, ...options })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(graphics3D({ storage: "simulation" }))
    .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender());
});
`,
  );
}

async function prepareFixture(project: string, dest: string): Promise<void> {
  mkdirSync(dest, { recursive: true });
  if (project === "workbench") {
    copy(join(FIXTURES, "workbench"), dest);
  } else if (project === "mapmaker") {
    await populateMapmaker(dest);
  } else if (project === "spatial") {
    await populateSpatial(dest);
  } else {
    const fromExample = join(CHECKOUT, "examples", project);
    if (existsSync(fromExample)) copy(fromExample, dest);
  }
}

export interface Look {
  readonly scheme: "light" | "dark";
  readonly density: "compact" | "roomy";
}

/**
 * The editor with a fixture project in a copy of the checkout: the work of others does not reload the page in the
 * middle of something, and nothing that is done in the editor gets into the real project.
 */
export class TestEditor {
  private server: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
  private link = "";

  private constructor(
    readonly page: Page,
    /** Of the copied checkout. */
    readonly root: string,
    /** Of the copied packages. */
    readonly packages: string,
    private project: string,
  ) {}

  static async open(project = "workbench"): Promise<TestEditor> {
    const { path } = await temporaryFolder("takten-editor-");
    copy(join(CHECKOUT, "packages"), join(path, "packages"));
    symlinkSync(join(CHECKOUT, "node_modules"), join(path, "node_modules"));
    await Bun.write(join(path, "package.json"), Bun.file(join(CHECKOUT, "package.json")));
    await Bun.write(
      join(path, "THIRD_PARTY_NOTICES.md"),
      Bun.file(join(CHECKOUT, "THIRD_PARTY_NOTICES.md")),
    );
    await prepareFixture(project, join(path, "projects", project));
    const packages = join(path, "packages");
    const editor = new TestEditor(await Page.open(1440, 900), path, packages, project);
    atExit(() => editor.server?.kill());
    return editor;
  }

  private get cli(): string {
    return join(this.packages, "tools/cli/src/main.ts");
  }

  /** In the project. */
  file(path: string): string {
    return join(this.root, "projects", this.project, path);
  }

  /** The project as it is in the fixture, opened by a new server and by somebody who was never here. */
  async restart(look: Look = { scheme: "light", density: "compact" }): Promise<void> {
    await this.stop();
    if (this.project === "workbench") {
      for (const folder of ["assets", "prefabs", "scenes"]) {
        const original = join(FIXTURES, "workbench", folder);
        if (!existsSync(original)) continue;
        rmSync(this.file(folder), { recursive: true, force: true });
        copy(original, this.file(folder));
      }
    } else if (this.project === "mapmaker" || this.project === "spatial") {
      for (const folder of ["assets", "prefabs", "scenes"]) {
        rmSync(this.file(folder), { recursive: true, force: true });
      }
      await prepareFixture(this.project, this.file("."));
    } else {
      for (const folder of ["assets", "prefabs", "scenes"]) {
        const original = join(CHECKOUT, "examples", this.project, folder);
        if (!existsSync(original)) continue;
        rmSync(this.file(folder), { recursive: true, force: true });
        copy(original, this.file(folder));
      }
    }
    await this.start(look);
  }

  /** Makes the project, for one that fixtures do not have. */
  create(): void {
    const { success, stderr } = Bun.spawnSync([process.execPath, this.cli, "new", this.file(".")]);
    if (!success) throw new Error(`[editor] no new project: ${stderr.toString()}`);
  }

  async start(look: Look = { scheme: "light", density: "compact" }): Promise<void> {
    this.server = Bun.spawn([process.execPath, this.cli, "editor", this.file("."), "--port", "0"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    this.link = await linkIn(this.server.stdout);
    // Any page of the same origin: the editor would keep what is cleared here.
    await this.page.goto(new URL("/none", this.link).href);
    await this.page.evaluate((value) => {
      sessionStorage.clear();
      localStorage.clear();
      localStorage.setItem("takten-editor.look", value);
    }, JSON.stringify(look));
    await this.load();
  }

  async load(): Promise<void> {
    await this.page.goto(this.link);
    await this.page.waitFor({ css: "[data-canvas] [role=application]" });
    // The edit view loads its images.
    await Bun.sleep(3000);
  }

  async stop(): Promise<void> {
    this.server?.kill();
    await this.server?.exited;
    this.server = undefined;
  }

  row(name: string): Target {
    return { role: "treeitem", name };
  }

  /** Runs a command by its name, or opens a file or entity. */
  async command(text: string): Promise<void> {
    await this.page.press("Meta+k");
    await this.page.waitFor({ css: "[role=dialog] input" });
    await this.page.type(text);
    // On a busy machine the list is later than the text.
    await this.page.waitFor({ css: "[role=dialog] [role=option][data-highlighted]" });
    await Bun.sleep(300);
    await this.page.press("Enter");
    await this.page.waitUntilGone({ css: "[role=dialog]" });
    await Bun.sleep(300);
  }

  /** To an entry of the zoom menu. */
  async zoom(to: string): Promise<void> {
    await this.page.click({ role: "button", name: /\d+%/, within: "[data-canvas]" });
    const item = to === "Fit" ? /^Frame All/ : to;
    await this.page.click({ css: "[role^=menuitem]", name: item });
    await Bun.sleep(500);
  }

  async focusCanvas(): Promise<void> {
    await this.page.evaluate(() =>
      document.querySelector<HTMLElement>("[data-canvas] [role=application]")?.focus(),
    );
  }

  async scrollEntities(to: "top" | "bottom"): Promise<void> {
    await this.page.evaluate((place) => {
      const tree = document.querySelector("[role=tree]");
      if (tree) tree.scrollTop = place === "top" ? 0 : tree.scrollHeight;
    }, to);
    await Bun.sleep(250);
  }
}

async function linkIn(output: ReadableStream<Uint8Array>): Promise<string> {
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of output) {
    text += decoder.decode(chunk, { stream: true });
    const link = /http\S+(?=\s)/.exec(text)?.[0];
    if (link !== undefined) return link;
  }
  throw new Error(`[editor] it ended without a link: ${text}`);
}
