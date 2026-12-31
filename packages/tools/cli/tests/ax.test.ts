import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { detectStaleTypes, loadAuthoring } from "@takten/build";
import { Effect } from "effect";

import { nextActionsForProblems, wantsJsonOutput } from "../src/answer";
import { applyEdit, dryRunEdit } from "../src/editing";
import { cliIn, configure, connectAgent, openTestTools, SCENE } from "./testbed";
import {
  buildContextFromRun,
  projectFields,
  queryCameraVisibleEntities,
  queryPhysicsOverlaps,
  querySceneBounds,
  queryUiLayoutTree,
  type RuntimeUiTreeNode,
} from "../src/spatial";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-cli-ax-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, newProject, newProjectByCommand, succeed } = cliIn(() => temp);

/** Builds a small 16x32 RGBA PNG buffer for Sprite texture size checks. */
function makePng(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(24);
  buf.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(8, 13, false);
  buf.set([73, 72, 68, 82], 12); // IHDR
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return buf;
}

async function setupSpatialProject(name: string) {
  const project = await newProject(name);
  await Bun.write(join(project, "assets/sprite_32x16.png"), makePng(32, 16));
  await Bun.write(
    join(project, "src/setup.ts"),
    `import { defineLayers } from "@takten/render";
export const layers = defineLayers("ground", "actors", { name: "ui", space: "screen" });
export const names = { layer: layers.defs.map((l) => l.name), physics: ["world", "hero", "coin"] };
`,
  );
  await Bun.write(
    join(project, "src/authoring.ts"),
    `import { authoring as camera } from "@takten/camera/authoring";
import { authoring as physics2d } from "@takten/physics2d/authoring";
import { authoring as shapes } from "@takten/shapes/authoring";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as text } from "@takten/text/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { ComponentRegistry } from "@takten/scene";
import { names } from "./setup";

export const registry = new ComponentRegistry({ names }).use(
  transform,
  sprite,
  shapes,
  text,
  camera,
  physics2d,
);
`,
  );
  await configure(project, { viewSize: { width: 800, height: 600 } });
  await Bun.write(
    join(project, SCENE),
    JSON.stringify(
      {
        entities: {
          cam_main: {
            Transform2D: { x: 0, y: 0 },
            Camera2D: { active: true, layerMask: "ground actors" },
          },
          hero: {
            Transform2D: { x: 100, y: 50 },
            Sprite: { texture: "sprite_32x16.png", layer: "actors" },
            Collider2D: { shape: "circle", radius: 20, layer: "hero", mask: "world coin" },
          },
          hero_badge: {
            parent: "hero",
            Transform2D: { x: 10, y: -15 },
            Primitive2D: { kind: "rect", width: 12, height: 8, layer: "actors" },
          },
          coin_near: {
            Transform2D: { x: 115, y: 50 },
            Sprite: { texture: "sprite_32x16.png", layer: "actors" },
            Collider2D: {
              shape: "circle",
              radius: 10,
              layer: "coin",
              mask: "hero",
              isSensor: true,
            },
          },
          far_enemy: {
            Transform2D: { x: 2000, y: 2000 },
            Primitive2D: { kind: "rect", width: 40, height: 40, layer: "actors" },
            Collider2D: {
              shape: "box",
              halfWidth: 20,
              halfHeight: 20,
              layer: "world",
              mask: "hero",
            },
          },
          hidden_prop: {
            Transform2D: { x: 0, y: 0 },
            Primitive2D: { kind: "rect", width: 20, height: 20, layer: "actors", visible: false },
          },
          ui_panel: {
            Transform2D: { x: 120, y: 40 },
            Sprite: { layer: "ui" },
            NineSlice: { width: 200, height: 60 },
          },
          ui_title: {
            parent: "ui_panel",
            Transform2D: { x: 0, y: 0 },
            Text2D: { text: "Score", layer: "ui", size: 20 },
          },
        },
      },
      null,
      2,
    ),
  );
  return project;
}

async function setupPhysicsProject(name: string) {
  const project = await setupSpatialProject(name);
  const main = join(project, "src/main.ts");
  const original = await Bun.file(main).text();
  await Bun.write(
    main,
    `import { physics2dPlugin } from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
${original.replace(".use(playerPlugin)", ".use(physics2dPlugin({ backend: box2dPhysics2d() })).use(playerPlugin)")}`,
  );
  return project;
}

describe("AX spatial queries (CLI + MCP): scene.bounds, camera.visible_entities, ui.layout_tree, physics.overlaps", () => {
  test("physics.overlaps scales child positions but keeps collider sizes and offsets in world units", async () => {
    const project = await setupSpatialProject("collider-poses");
    const circle = { shape: "circle", radius: 1 };
    await Bun.write(
      join(project, SCENE),
      JSON.stringify({
        entities: {
          parent: { Transform2D: { scaleX: 3, scaleY: 3 } },
          orb: {
            parent: "parent",
            Transform2D: { x: 10, scaleX: 2 },
            Collider2D: { ...circle, offsetX: 2 },
          },
          far: { Transform2D: { x: 35 }, Collider2D: circle },
          near: { Transform2D: { x: 33.5 }, Collider2D: circle },
          tiny: { Transform2D: { scaleX: 0.25, scaleY: 0.25 }, Collider2D: circle },
          touch: { Transform2D: { x: 1.5 }, Collider2D: circle },
          flipped: { Transform2D: { x: 100, scaleX: -1 }, Collider2D: { ...circle, offsetX: 5 } },
          flat: {
            Transform2D: { x: 200, scaleX: 0, rotation: Math.PI / 2 },
            Collider2D: { ...circle, offsetX: 5 },
          },
          stretch: { Transform2D: { x: 300, scaleX: 3 } },
          turned: {
            parent: "stretch",
            Transform2D: { rotation: Math.PI / 4 },
            Collider2D: { ...circle, offsetX: Math.SQRT2 * 5 },
          },
          tip: { parent: "turned", Transform2D: { x: Math.SQRT2 * 10 }, Collider2D: circle },
          locked: {
            parent: "turned",
            Transform2D: { x: 20 },
            Inherit2D: { within: "stretch", rotation: false, position: false },
            Collider2D: { ...circle, offsetX: 5 },
          },
        },
      }),
    );
    const { client, json } = await connectAgent(project);
    try {
      const { overlaps } = await json("physics.overlaps", {});
      expect(overlaps.map(({ a, b }: { a: string; b: string }) => [a, b])).toEqual([
        ["far", "near"],
        ["near", "orb"],
        ["tiny", "touch"],
      ]);
      const { entities } = await json("scene.bounds", {
        ids: ["flat", "flipped", "locked", "orb", "tip", "turned"],
      });
      expect(entities).toMatchObject([
        { id: "flat", bounds: { minX: 199, minY: 4 } },
        { id: "flipped", bounds: { minX: 104, maxX: 106 } },
        { id: "locked", bounds: { minX: 364, minY: -1 } },
        { id: "orb", bounds: { minX: 31, maxX: 33 } },
        { id: "tip", bounds: { minX: 329, minY: 29 } },
        { id: "turned", bounds: { minX: 304, minY: 4 } },
      ]);
    } finally {
      await client.close();
    }
  });

  test("physics.overlaps reads stored vertices, rounded segment ends and solid chain edges", async () => {
    const project = await setupPhysicsProject("collider-points");
    const segment = { shape: "segment", radius: 4 };
    await Bun.write(
      join(project, SCENE),
      JSON.stringify({
        entities: {
          named: {
            Transform2D: {},
            Collider2D: { ...segment, vertices: { a: 0, b: 0, c: 100, d: 0 } },
          },
          slots: { Transform2D: {}, Collider2D: { ...segment, vertices: { "slot-2": 100 } } },
          points: {
            Transform2D: {},
            Collider2D: { ...segment, vertices: { p0x: 0, p0y: 0, p1x: 100, p1y: 0 } },
          },
          line: { Transform2D: {}, Collider2D: { ...segment, radius: 0, vertices: { p1x: 100 } } },
          chain: {
            Transform2D: {},
            Collider2D: { shape: "chain", vertices: { p0x: -100, p1x: -50, p2x: -10, p3x: 100 } },
          },
          probe: { Transform2D: { x: 50, y: 3 }, Collider2D: { shape: "circle", radius: 1 } },
          mirrored: { Transform2D: { x: 500, scaleX: -2 } },
          child: {
            parent: "mirrored",
            Transform2D: { x: 10, rotation: Math.PI / 2 },
            Collider2D: { ...segment, vertices: { p1x: 10 } },
          },
        },
      }),
    );
    const { client, json, call } = await connectAgent(project);
    try {
      const { overlaps } = await json("physics.overlaps", { entity: "probe" });
      expect(overlaps.map(({ a, b }: { a: string; b: string }) => [a, b])).toEqual([
        ["named", "probe"],
        ["points", "probe"],
        ["probe", "slots"],
      ]);
      const { entities } = await json("scene.bounds", { ids: ["chain", "line", "slots"] });
      expect(entities.map(({ bounds }: { bounds: unknown }) => bounds)).toMatchObject([
        { minX: -50, maxX: -10 },
        { minX: 0, maxX: 100, height: 0 },
        { minX: -4, maxX: 104, height: 8 },
      ]);
      const { run } = await json("run_start", { seed: 7, width: 320, height: 180 });
      const live = await json("scene.bounds", { run, ids: ["chain", "line", "slots", "child"] });
      expect(live.entities.filter(({ id }: { id: string }) => id !== "child")).toEqual(entities);
      const child = live.entities.find(({ id }: { id: string }) => id === "child");
      expect(child.bounds.minX).toBeCloseTo(476);
      expect(child.bounds.minY).toBeCloseTo(-14);
      await call("run_close", { run });
    } finally {
      await client.close();
    }
  });

  test("physics.overlaps uses stored precision in scenes and runs while run_entities rounds for display", async () => {
    const project = await setupPhysicsProject("collider-precision");
    const circle = { shape: "circle", radius: 1 };
    await Bun.write(
      join(project, SCENE),
      JSON.stringify({
        entities: {
          edge: {
            Transform2D: {},
            Collider2D: { shape: "segment", radius: 0, vertices: { p1x: 12000.123 } },
          },
          probe: { Transform2D: { x: 12001 }, Collider2D: { ...circle, radius: 0.878 } },
          shallow: {
            Transform2D: { y: 100 },
            Collider2D: {
              shape: "polygon",
              vertices: { p1x: 12000, p2x: 12000.002, p2y: 5, p3x: 12000, p3y: 10, p4y: 10 },
            },
          },
          left: { Transform2D: { y: 200 }, Collider2D: circle },
          right: { Transform2D: { x: 2.0000001, y: 200 }, Collider2D: circle },
        },
      }),
    );
    const { client, json, call } = await connectAgent(project);
    try {
      const { run } = await json("run_start", { seed: 7, width: 320, height: 180 });
      const { entities } = await json("run_entities", { run, ids: ["shallow"] });
      expect(entities[0].components.Collider2D.vertices[4]).toBe(12000);
      for (const source of [{ run }, {}]) {
        const { overlaps } = await json("physics.overlaps", source);
        expect(overlaps).toMatchObject([{ a: "edge", b: "probe" }]);
        // Inside the stored Float32 endpoint, just outside its authored decimal value.
        const endpoint = await json("physics.overlaps", {
          ...source,
          entity: "edge",
          region: { minX: 12000.12304, maxX: 12000.12304, minY: 0, maxY: 0 },
        });
        expect(endpoint.total).toBe(1);
        const result = await json("scene.bounds", { ...source, ids: ["edge", "shallow"] });
        expect(result.entities).toMatchObject([
          { id: "edge", bounds: { maxX: 12000.123047 } },
          { id: "shallow", bounds: { maxX: 12000.001953 } },
        ]);
      }
      await call("run_close", { run });
    } finally {
      await client.close();
    }
  });

  test("CLI query subcommands return pure JSON in non-TTY, support pagination, --fields projection, and CSV output", async () => {
    const project = await setupSpatialProject("spatial-cli");

    // 1. scene.bounds in non-TTY outputs valid pure JSON with zero ANSI codes.
    const boundsRes = await engine("query", "scene.bounds", project, "--limit", "3");
    expect(boundsRes.code).toBe(0);
    expect(boundsRes.stderr).toBe("");
    expect(boundsRes.stdout).not.toContain("\u001b[");
    const page1 = JSON.parse(boundsRes.stdout);
    expect(page1.ok).toBe(true);
    expect(page1.result.total).toBe(8);
    expect(page1.result.entities).toHaveLength(3);
    expect(page1.result.nextCursor).toBe("3");
    expect(page1.next_actions).toContainEqual(
      expect.objectContaining({ command: expect.stringContaining("--cursor 3") }),
    );

    // Deterministic pagination cursor advances cleanly without overlap.
    const page2Res = await engine(
      "query",
      "scene.bounds",
      project,
      "--limit",
      "3",
      "--cursor",
      page1.result.nextCursor,
      "--fields",
      "id,layer,bounds.width,bounds.height",
    );
    expect(page2Res.code).toBe(0);
    const page2 = JSON.parse(page2Res.stdout);
    expect(page2.result.entities).toHaveLength(3);
    const ids1 = page1.result.entities.map((e: { id: string }) => e.id);
    const ids2 = page2.result.entities.map((e: { id: string }) => e.id);
    expect(new Set([...ids1, ...ids2]).size).toBe(6);
    expect(Object.keys(page2.result.entities[0]).sort()).toEqual(["bounds", "id", "layer"]);
    expect(Object.keys(page2.result.entities[0].bounds).sort()).toEqual(["height", "width"]);

    // Verify parent-child transform + PNG texture size on hero and hero_badge.
    const heroRes = await engine("query", "scene.bounds", project, "--ids", "hero,hero_badge");
    expect(heroRes.code).toBe(0);
    const heroBounds = JSON.parse(heroRes.stdout).result.entities;
    expect(heroBounds).toEqual([
      expect.objectContaining({
        id: "hero",
        layer: "actors",
        x: 100,
        y: 50,
        bounds: { minX: 84, minY: 42, maxX: 116, maxY: 58, width: 32, height: 16 },
      }),
      expect.objectContaining({
        id: "hero_badge",
        parent: "hero",
        layer: "actors",
        x: 110,
        y: 35,
        bounds: { minX: 104, minY: 31, maxX: 116, maxY: 39, width: 12, height: 8 },
      }),
    ]);

    // CSV format returns compact RFC-4180 CSV with projected fields.
    const csvRes = await engine(
      "query",
      "scene.bounds",
      project,
      "--ids",
      "hero,coin_near",
      "--fields",
      "id,x,y",
      "--format",
      "csv",
    );
    expect(csvRes.code).toBe(0);
    expect(csvRes.stdout).toBe("id,x,y\ncoin_near,115,50\nhero,100,50\n");

    // 2. camera.visible_entities filters out far_enemy, hidden_prop, and ui-layer entities outside camera layerMask.
    const visRes = await engine("query", "camera.visible_entities", project);
    expect(visRes.code).toBe(0);
    const vis = JSON.parse(visRes.stdout).result;
    const visIds = vis.entities.map((e: { id: string }) => e.id);
    expect(visIds).toContain("hero");
    expect(visIds).toContain("hero_badge");
    expect(visIds).toContain("coin_near");
    expect(visIds).not.toContain("far_enemy");
    expect(visIds).not.toContain("hidden_prop");
    expect(visIds).not.toContain("ui_panel");
    const heroVis = vis.entities.find((e: { id: string }) => e.id === "hero");
    // Camera at (0,0) with 800x600 viewport -> world (100, 50) maps to screen (500, 350) -> normalized (0.625, 0.5833...).
    expect(heroVis.viewportPos.x).toBeCloseTo(0.625, 4);
    expect(heroVis.viewportPos.y).toBeCloseTo(350 / 600, 4);

    // 3. ui.layout_tree outputs UI-layer / NineSlice / Text2D hierarchy truthfully.
    const uiRes = await engine("query", "ui.layout_tree", project);
    expect(uiRes.code).toBe(0);
    const ui = JSON.parse(uiRes.stdout).result;
    expect(ui.retainedRuntimeTreeAvailable).toBe(false);
    expect(ui.nodes.map((n: { id: string }) => n.id)).toEqual(["ui_panel", "ui_title"]);
    expect(ui.nodes[0]).toMatchObject({
      id: "ui_panel",
      depth: 0,
      parent: null,
      children: ["ui_title"],
    });
    expect(ui.nodes[1]).toMatchObject({
      id: "ui_title",
      depth: 1,
      parent: "ui_panel",
      text: "Score",
    });

    // 4. physics.overlaps detects overlapping Collider2D pairs and respects layer/mask.
    const overlapsRes = await engine("query", "physics.overlaps", project);
    expect(overlapsRes.code).toBe(0);
    const overlaps = JSON.parse(overlapsRes.stdout).result;
    expect(overlaps.overlaps).toEqual([
      expect.objectContaining({
        a: "coin_near",
        b: "hero",
        sensor: true,
      }),
    ]);
  });

  test("MCP exposes scene.bounds, camera.visible_entities, ui.layout_tree, and physics.overlaps with pagination and fields", async () => {
    const project = await setupSpatialProject("spatial-mcp");
    const { client, errors, json } = await connectAgent(project);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain("scene.bounds");
      expect(names).toContain("camera.visible_entities");
      expect(names).toContain("ui.layout_tree");
      expect(names).toContain("physics.overlaps");

      const bounds = await json("scene.bounds", {
        ids: ["hero"],
        fields: ["id", "bounds.width", "bounds.height"],
      });
      expect(bounds.entities).toEqual([{ id: "hero", bounds: { width: 32, height: 16 } }]);

      const visible = await json("camera.visible_entities", { limit: 2 });
      expect(visible.entities).toHaveLength(2);
      expect(visible.total).toBeGreaterThanOrEqual(3);
      expect(visible.nextCursor).toBe("2");

      const ui = await json("ui.layout_tree", {});
      expect(ui.nodes.map((n: { id: string }) => n.id)).toEqual(["ui_panel", "ui_title"]);

      const overlaps = await json("physics.overlaps", { entity: "hero" });
      expect(overlaps.overlaps).toHaveLength(1);
      expect(overlaps.overlaps[0]).toMatchObject({ a: "coin_near", b: "hero" });

      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test("the CLI and MCP game UI guide opens and closes a dialog in a new game", async () => {
    const project = await newProjectByCommand("game-ui");
    const instructions = join(project, "AGENTS.md");
    const example = join(project, ".takten/docs/game-ui.md");
    const guide = await Bun.file(example).text();
    await Bun.write(instructions, "Custom instructions\n");
    await rm(example);
    const index = (await succeed("docs", project)).trim();
    expect(await Bun.file(index).text()).toContain("](game-ui.md)");
    expect(await Bun.file(instructions).text()).toBe("Custom instructions\n");
    expect(await Bun.file(example).text()).toBe(guide);
    const [view, imports, setup] = Array.from(
      guide.matchAll(/^```tsx?\n([\s\S]*?)^```/gm),
      (block) => block[1]!,
    );
    if (!view || !imports || !setup) throw new Error("Incomplete TSX example");
    await Bun.write(join(project, "src/hud.tsx"), view);
    const entry = join(project, "src/main.ts");
    const source = await Bun.file(entry).text();
    await Bun.write(
      entry,
      imports + source.replace(/return createApp\([\s\S]*?\.use\(playerPlugin\);/, setup),
    );

    const { client, call, json } = await connectAgent(project);
    try {
      expect((await call("ui.guide")).text).toBe(guide);
      const width = 240;
      const { run } = await json("run_start", { width, height: 320 });
      const tree = async (): Promise<Pick<RuntimeUiTreeNode, "text" | "rect" | "role">[]> =>
        (await json("ui.layout_tree", { run })).nodes;
      const tap = async (caption: string) => {
        const button = (await tree()).find((node) => node.text === caption);
        if (!button) throw new Error(`Missing button: ${caption}`);
        const { x, y, width, height } = button.rect;
        await json("run_frames", { run, tap: { x: x + width / 2, y: y + height / 2 }, frames: 30 });
      };
      expect((await tree()).some((node) => node.text === "Back")).toBe(false);
      await tap("Controls");
      const dialog = (await tree()).find((node) => node.role === "dialog");
      if (!dialog) throw new Error("Controls did not open");
      expect(dialog.rect.x).toBeGreaterThanOrEqual(0);
      expect(dialog.rect.x + dialog.rect.width).toBeLessThanOrEqual(width);
      await tap("Back");
      expect((await tree()).some((node) => node.text === "Back")).toBe(false);
      await call("run_close", { run });
    } finally {
      await client.close();
    }
  });

  test("MCP ui.layout_tree bridges live @takten/ui inspect snapshots with retainedRuntimeTreeAvailable: true, maxDepth, pagination, and offline/non-UI fallbacks", async () => {
    const nonUiProject = await newProject("ui-live-nonui");
    const nonUiConn = await connectAgent(nonUiProject);
    try {
      const offline = await nonUiConn.json("ui.layout_tree", {});
      expect(offline.retainedRuntimeTreeAvailable).toBe(false);

      const { run } = await nonUiConn.json("run_start", { seed: 7, width: 320, height: 180 });
      const liveWithoutUi = await nonUiConn.json("ui.layout_tree", { run });
      expect(liveWithoutUi.retainedRuntimeTreeAvailable).toBe(false);
      expect(liveWithoutUi.source).toBe("run");
      await nonUiConn.call("run_close", { run });
      expect(nonUiConn.errors).toEqual([]);
    } finally {
      await nonUiConn.client.close();
    }

    const uiProject = await newProject("ui-live-bridge");
    await Bun.write(
      join(uiProject, "src/hud.tsx"),
      `import { Box, Column, Text } from "@takten/ui";

export function LiveHud() {
  const longText = "Header-" + "X".repeat(320);
  return (
    <Column width={360} height={180} overflow="hidden" focusId="hud-panel" role="region" label="HUD">
      <Box
        width={140}
        height={44}
        focusId="hud-badge"
        role="button"
        label="Action"
        onPress={() => {}}
        ref={(n) => {
          n.debugSource = { file: "src/hud.tsx", line: 8, column: 7 };
        }}
      >
        <Text>{longText}</Text>
      </Box>
    </Column>
  );
}
`,
    );
    const origMain = await Bun.file(join(uiProject, "src/main.ts")).text();
    await Bun.write(
      join(uiProject, "src/main.ts"),
      origMain
        .replace(
          'import { Effect } from "effect";',
          'import { Effect } from "effect";\nimport { textPlugin } from "@takten/text";\nimport { UiApi, uiPlugin } from "@takten/ui";\nimport { LiveHud } from "./hud";',
        )
        .replace(
          ".use(playerPlugin);",
          `.use(textPlugin())
      .use(uiPlugin({ platform }))
      .use(playerPlugin)
      .use({
        name: "live-hud",
        requires: ["ui"],
        build(b) {
          b.startup((app) => {
            app.get(UiApi).mount(() => LiveHud());
          });
        },
      });`,
        ),
    );

    const uiConn = await connectAgent(uiProject);
    try {
      const { run } = await uiConn.json("run_start", { seed: 3, width: 480, height: 320 });
      const fullTree = await uiConn.json("ui.layout_tree", { run });
      expect(fullTree.retainedRuntimeTreeAvailable).toBe(true);
      expect(fullTree.source).toBe("run");
      expect(fullTree.total).toBeGreaterThanOrEqual(4);

      const badge = (fullTree.nodes as Array<Record<string, unknown>>).find(
        (n) => n.label === "Action",
      );
      expect(badge).toBeDefined();
      expect(badge).toMatchObject({
        name: "Box",
        focusable: true,
        role: "button",
        label: "Action",
        clipMode: "nothing",
        canvasGroup: false,
      });
      expect((badge!.rect as { width: number; height: number }).width).toBe(140);
      expect((badge!.debugSource as { file: string; line: number }).file).toContain("hud.tsx");

      const panel = (fullTree.nodes as Array<Record<string, unknown>>).find(
        (n) => n.label === "HUD",
      );
      expect(panel).toMatchObject({
        name: "Column",
        clipMode: "sdf",
        focusable: false,
        role: "region",
        label: "HUD",
      });

      const boundedText = (fullTree.nodes as Array<Record<string, unknown>>).find(
        (n) => typeof n.text === "string" && n.text.startsWith("Header-"),
      );
      expect(boundedText).toBeDefined();
      expect((boundedText!.text as string).length).toBeLessThanOrEqual(256);
      expect((boundedText!.text as string).endsWith("...")).toBe(true);

      const limitedDepth = await uiConn.json("ui.layout_tree", {
        run,
        maxDepth: 1,
        limit: 2,
        fields: ["id", "name", "depth", "clipMode"],
      });
      expect(limitedDepth.retainedRuntimeTreeAvailable).toBe(true);
      expect(limitedDepth.nodes).toHaveLength(2);
      expect(limitedDepth.nextCursor).toBe("2");
      for (const item of limitedDepth.nodes as Array<Record<string, unknown>>) {
        expect(item.depth).toBeLessThanOrEqual(1);
        expect(Object.keys(item).sort()).toEqual(["clipMode", "depth", "id", "name"]);
      }

      const subtree = await uiConn.json("ui.layout_tree", { run, root: String(badge!.id) });
      expect(subtree.retainedRuntimeTreeAvailable).toBe(true);
      expect(subtree.nodes[0]).toMatchObject({ id: badge!.id, label: "Action", depth: 0 });
      expect(subtree.total).toBeGreaterThanOrEqual(2);

      // Should-Fix #5: non-UI live spatial queries skip run.uiTree(), and includeUiTree succeeds even past MAX_LIMIT ECS entities.
      let uiTreeCalls = 0;
      const denseRun = {
        entities: async () => ({
          total: 250,
          entities: Array.from({ length: 200 }, (_, i) => ({
            entity: i + 1,
            id: `e_${i}`,
            components: { Transform2D: { x: i, y: 0 } },
          })),
        }),
        uiTree: async () => {
          uiTreeCalls++;
          return {
            id: 1,
            name: "Root",
            rect: { x: 0, y: 0, width: 320, height: 180 },
            clipMode: "nothing",
            canvasGroup: false,
            focusable: false,
            focused: false,
            hit: "auto",
            children: [],
          };
        },
      } as unknown as Parameters<typeof buildContextFromRun>[2];

      await expect(
        buildContextFromRun({ config: { startScene: SCENE } } as never, null, denseRun),
      ).rejects.toThrow(/exceeding the runtime inspection limit/);
      expect(uiTreeCalls).toBe(0);

      const denseUiCtx = await buildContextFromRun(
        { config: { startScene: SCENE } } as never,
        null,
        denseRun,
        { includeUiTree: true },
      );
      expect(uiTreeCalls).toBe(1);
      const denseTree = queryUiLayoutTree(denseUiCtx, {});
      expect(denseTree.retainedRuntimeTreeAvailable).toBe(true);
      expect(denseTree.nodes).toHaveLength(1);

      await uiConn.call("run_close", { run });
      expect(uiConn.errors).toEqual([]);
    } finally {
      await uiConn.client.close();
    }
  });
});

describe("AX editing & CLI JSON/next_actions: apply --dry-run, idempotencyKey, MCP edit, and non-TTY JSON", () => {
  test("live catalog, MCP, CLI preview and commit agree after a permission-only change", async () => {
    const project = await newProject("field-contract");
    const authoring = join(project, "src/authoring.ts");
    const original = await Bun.file(authoring).text();
    const registration = (role: string) => `${original}
import { Lamp } from "./lamp";
registry.register(Lamp, {fields:{lit:{role:"${role}"},speed:{unit:"px/s"}}});
`;
    await Bun.write(
      join(project, "src/lamp.ts"),
      `import { bool, defineComponent, f32 } from "@takten/ecs";
export const Lamp = defineComponent("Lamp", {lit:bool(false), speed:f32(10, {authoring:{min:1,max:50}})});
`,
    );
    await Bun.write(authoring, registration("authored"));
    const file = join(project, SCENE);
    const before = JSON.stringify({ entities: { lamp: { Lamp: {}, Transform2D: {} } } });
    await Bun.write(file, before);
    await Bun.write(
      join(project, "prefabs/lamp.prefab"),
      JSON.stringify({ root: "body", entities: { body: { Lamp: {} } } }),
    );
    const tools = await openTestTools(project);
    const types = async () => {
      const result = await engine("types", project);
      expect(result.code, result.stderr).toBe(0);
    };
    await types();
    const live = await tools.serveLive({ port: 0, authoring: await loadAuthoring(tools.project) });
    const { client, call, json } = await connectAgent(project);
    try {
      const catalog = async () => (await json("components", { names: ["Lamp"] })).components.Lamp;
      expect((await catalog()).lit.role).toBe("authored");
      await Bun.write(authoring, registration("state"));
      expect(detectStaleTypes(tools.project).staleInputs).toContain("src/authoring.ts");
      await types();
      expect(detectStaleTypes(tools.project).fresh).toBe(true);
      await Effect.runPromise(live.restart(await loadAuthoring(tools.project)));
      const fields = await catalog();
      expect(fields).toEqual(live.documents.catalog.components["Lamp"]);
      expect(fields.lit).toMatchObject({
        role: "state",
        default: false,
        hidden: false,
        debug: false,
        permissions: { source: false, initial: false, step: false, promotion: false },
        denied: { source: expect.stringContaining("state") },
      });
      expect(fields.speed).toMatchObject({
        role: "authored",
        min: 1,
        max: 50,
        unit: { en: "px/s" },
        permissions: { source: true, promotion: true },
      });
      for (const kind of ["scene", "prefab"]) {
        const schema = await Bun.file(join(project, `.takten/${kind}.schema.json`)).json();
        for (const mode of ["full", "override"]) {
          const writable = schema.$defs[`${mode}.Lamp`].properties;
          expect(writable.lit).toBeUndefined();
          expect(writable.speed).toMatchObject({ minimum: 1, maximum: 50 });
        }
      }
      const prefabs = await Bun.file(join(project, ".takten/prefabs.ts")).text();
      expect(prefabs).toContain("speed: number");
      expect(prefabs).not.toContain("lit: boolean");
      const session = live.documents.session;
      const snapshot = session.documents;
      const depth = session.history.length;
      for (const [key, value] of [
        ["lit", false],
        ["speed", 51],
      ] as const) {
        const commands = [
          {
            name: "component.set",
            input: { file: SCENE, entity: "lamp", component: "Transform2D", fields: { x: 17 } },
          },
          {
            name: "component.set",
            input: { file: SCENE, entity: "lamp", component: "Lamp", fields: { [key]: value } },
          },
        ];
        const path = `${SCENE}#/entities/lamp/Lamp/${key}`;
        const edit = join(project, "batch.json");
        await Bun.write(edit, JSON.stringify({ commands }));
        for (const dryRun of [true, false]) {
          const mcp = await call("edit", { commands, dryRun });
          expect(mcp.failed).toBe(true);
          expect(mcp.text).toContain(path);
          const cli = await engine(
            "apply",
            edit,
            project,
            "--json",
            ...(dryRun ? ["--dry-run"] : []),
          );
          expect(cli.code).toBe(1);
          expect(cli.stdout).toContain(path);
        }
        expect(session.documents).toBe(snapshot);
        expect(session.history).toHaveLength(depth);
        expect(await Bun.file(file).text()).toBe(before);
      }
    } finally {
      await client.close();
      await live.stop();
      await tools.dispose();
    }
  });

  test("takten apply --dry-run previews diffs in pure JSON (non-TTY and --json) without touching disk and includes next_actions", async () => {
    const project = await setupSpatialProject("apply-dry-run");
    const scenePath = join(project, SCENE);
    const beforeScene = await Bun.file(scenePath).text();
    const editFile = join(project, "dry-edit.json");
    await Bun.write(
      editFile,
      JSON.stringify({
        label: "Add crate",
        commands: [
          {
            name: "entity.create",
            input: {
              file: SCENE,
              entity: "crate_01",
              components: { Transform2D: { x: 40, y: 80 } },
            },
          },
        ],
      }),
    );

    // Non-TTY --dry-run without explicit --json still outputs valid pure JSON with zero ANSI.
    const nonTtyDry = await engine("apply", editFile, project, "--dry-run");
    expect(nonTtyDry.code).toBe(0);
    expect(nonTtyDry.stdout).not.toContain("\u001b[");
    const dryBody = JSON.parse(nonTtyDry.stdout);
    expect(dryBody.ok).toBe(true);
    expect(dryBody.result).toMatchObject({
      dryRun: true,
      changed: true,
      affectedFiles: [SCENE],
      entities: [
        {
          file: SCENE,
          entity: "crate_01",
          action: "created",
          components: ["Transform2D"],
        },
      ],
    });
    expect(dryBody.next_actions).toContainEqual(
      expect.objectContaining({
        command: expect.stringContaining(`takten apply ${editFile} ${project}`),
      }),
    );
    // Original file on disk must be untouched.
    expect(await Bun.file(scenePath).text()).toBe(beforeScene);

    // Invalid command in --dry-run --json returns structured failure JSON + next_actions.
    const badEditFile = join(project, "bad-edit.json");
    await Bun.write(
      badEditFile,
      JSON.stringify({
        commands: [
          {
            name: "component.set",
            input: {
              file: SCENE,
              entity: "nonexistent",
              component: "Transform2D",
              fields: { x: 1 },
            },
          },
        ],
      }),
    );
    const badDry = await engine("apply", badEditFile, project, "--dry-run", "--json");
    expect(badDry.code).toBe(1);
    expect(badDry.stdout).not.toContain("\u001b[");
    const badBody = JSON.parse(badDry.stdout);
    expect(badBody.ok).toBe(false);
    expect(badBody.problems.length).toBeGreaterThan(0);
    expect(badBody.next_actions).toContainEqual(
      expect.objectContaining({
        command: expect.stringContaining("takten query scene.bounds"),
      }),
    );
  });

  test("takten apply --idempotency-key deduplicates identical retries and rejects conflicting payloads", async () => {
    const project = await setupSpatialProject("apply-idempotency");
    const editFile = join(project, "create-crate.json");
    await Bun.write(
      editFile,
      JSON.stringify({
        label: "Add crate",
        commands: [
          {
            name: "entity.create",
            input: {
              file: SCENE,
              entity: "crate_01",
              components: { Transform2D: { x: 12, y: 34 } },
            },
          },
        ],
      }),
    );

    const first = await engine(
      "apply",
      editFile,
      project,
      "--idempotency-key",
      "crate-key-1",
      "--json",
    );
    expect(first.code).toBe(0);
    const firstBody = JSON.parse(first.stdout);
    expect(firstBody.ok).toBe(true);
    expect(firstBody.result.changed).toEqual([SCENE]);
    expect(firstBody.next_actions.length).toBeGreaterThan(0);

    // Retry with canonically identical payload (different key order) succeeds as replay without ID_TAKEN.
    const reorderedEditFile = join(project, "create-crate-reordered.json");
    await Bun.write(
      reorderedEditFile,
      JSON.stringify({
        label: "Add crate",
        commands: [
          {
            input: {
              components: { Transform2D: { y: 34, x: 12 } },
              entity: "crate_01",
              file: SCENE,
            },
            name: "entity.create",
          },
        ],
      }),
    );
    const replay = await engine(
      "apply",
      reorderedEditFile,
      project,
      "--idempotency-key",
      "crate-key-1",
      "--json",
    );
    expect(replay.code).toBe(0);
    const replayBody = JSON.parse(replay.stdout);
    expect(replayBody.ok).toBe(true);
    expect(replayBody.result).toEqual({ ...firstBody.result, replay: true });

    // Reusing same key with different payload explicitly fails with CONFLICT.
    const conflictEditFile = join(project, "create-other.json");
    await Bun.write(
      conflictEditFile,
      JSON.stringify({
        commands: [
          {
            name: "entity.create",
            input: { file: SCENE, entity: "crate_02" },
          },
        ],
      }),
    );
    const conflict = await engine(
      "apply",
      conflictEditFile,
      project,
      "--idempotency-key",
      "crate-key-1",
      "--json",
    );
    expect(conflict.code).toBe(1);
    const conflictBody = JSON.parse(conflict.stdout);
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.problems[0]?.message).toContain("CONFLICT");
    expect(conflictBody.next_actions.length).toBeGreaterThan(0);
    const sceneJson = await Bun.file(join(project, SCENE)).json();
    expect(Object.keys(sceneJson.entities)).toContain("crate_01");
    expect(Object.keys(sceneJson.entities)).not.toContain("crate_02");
  });

  test("MCP edit tool supports dryRun preview and idempotencyKey deduplication/conflict rejection", async () => {
    const project = await setupSpatialProject("mcp-ax-edit");
    const { client, errors, call, json } = await connectAgent(project);
    try {
      const preview = await json("edit", {
        dryRun: true,
        commands: [
          {
            name: "entity.create",
            input: {
              file: SCENE,
              entity: "barrel",
              components: { Transform2D: { x: 50, y: 60 } },
            },
          },
        ],
      });
      expect(preview).toMatchObject({
        dryRun: true,
        changed: true,
        entities: [
          { file: SCENE, entity: "barrel", action: "created", components: ["Transform2D"] },
        ],
      });
      expect(preview.next_actions.length).toBeGreaterThan(0);
      expect(Object.keys((await json("read", { file: SCENE })).entities)).not.toContain("barrel");

      const first = await call("edit", {
        idempotencyKey: "mcp-barrel-1",
        commands: [{ name: "entity.create", input: { file: SCENE, entity: "barrel" } }],
      });
      expect(first.failed).toBe(false);

      const retry = await call("edit", {
        idempotencyKey: "mcp-barrel-1",
        commands: [{ name: "entity.create", input: { entity: "barrel", file: SCENE } }],
      });
      expect(retry.failed).toBe(false);
      expect(JSON.parse(retry.text)).toMatchObject({ replay: true, changed: [SCENE] });

      const conflict = await call("edit", {
        idempotencyKey: "mcp-barrel-1",
        commands: [{ name: "entity.create", input: { file: SCENE, entity: "barrel_2" } }],
      });
      expect(conflict.failed).toBe(true);
      expect(conflict.text).toContain("CONFLICT");
      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test("CLI validation failures and query errors in --json / non-TTY emit pure JSON with next_actions", async () => {
    const project = await setupSpatialProject("cli-next-actions");

    // Non-TTY query error (invalid cursor) outputs pure JSON + next_actions on stdout.
    const badQuery = await engine(
      "query",
      "ui.layout_tree",
      "--max-depth",
      "2",
      project,
      "--cursor",
      "abc",
    );
    expect(badQuery.code).toBe(1);
    expect(badQuery.stdout).not.toContain("\u001b[");
    const badQueryBody = JSON.parse(badQuery.stdout);
    expect(badQueryBody.ok).toBe(false);
    expect(badQueryBody.problems[0]?.code).toBe("query");
    expect(badQueryBody.next_actions).toContainEqual(
      expect.objectContaining({ command: `takten check ${project} --json` }),
    );

    // Usage error with --json outputs next_actions pointing to --help.
    const badUsage = await engine("run", project, "--json");
    expect(badUsage.code).toBe(2);
    const badUsageBody = JSON.parse(badUsage.stdout);
    expect(badUsageBody.ok).toBe(false);
    expect(badUsageBody.problems[0]?.code).toBe("usage");
    expect(badUsageBody.next_actions).toContainEqual(
      expect.objectContaining({ command: "takten run --help" }),
    );
  });

  test("projectFields blocks prototype pollution, prototype leaks, and shared reference mutation", () => {
    expect(() => projectFields([{ id: "hero" }], ["__proto__.toString"])).toThrow(/\[query\]/);
    expect(() => projectFields([{ id: "hero" }], ["constructor.name"])).toThrow(/\[query\]/);
    expect(() => projectFields([{ id: "hero" }], ["bounds.prototype.x"])).toThrow(/\[query\]/);

    const clean = projectFields([{ id: "hero", x: 10 }], ["toString", "id"]);
    expect(clean).toHaveLength(1);
    expect(Object.getPrototypeOf(clean[0])).toBeNull();
    expect(Object.hasOwn(clean[0]!, "toString")).toBe(false);
    expect((clean[0] as Record<string, unknown>).toString).toBeUndefined();
    expect((clean[0] as Record<string, unknown>).id).toBe("hero");

    const source = [{ id: "hero", bounds: { minX: 0, minY: 0, maxX: 32, maxY: 16, width: 32 } }];
    const projected = projectFields(source, ["bounds", "bounds.width"]);
    (projected[0]!.bounds as Record<string, unknown>).width = 999;
    expect(source[0]!.bounds.width).toBe(32);
  });

  test("spatial queries handle degenerate cameras, UI cycles, root+layer, collider geometry, and live truncation", async () => {
    const fakeProject = {
      root: temp,
      config: { startScene: SCENE, viewSize: { width: 1280, height: 720 } },
    } as never;

    const makeRun = (
      entities: ReadonlyArray<{
        entity: number;
        id?: string;
        components: Record<string, Record<string, unknown>>;
        relations?: { ChildOf?: number[] };
      }>,
      total = entities.length,
    ) =>
      ({
        entities: async () => ({ total, entities }),
      }) as never;

    // 4A: viewportWidth = 0 or negative zoom rejects explicitly instead of dividing by zero to null.
    const camCtx = await buildContextFromRun(
      fakeProject,
      null,
      makeRun([
        {
          entity: 1,
          id: "cam",
          components: { Transform2D: { x: 0, y: 0 }, Camera2D: { viewportWidth: 0, active: true } },
        },
        {
          entity: 2,
          id: "hero",
          components: { Transform2D: { x: 10, y: 20 }, Primitive2D: { width: 10, height: 10 } },
        },
      ]),
    );
    expect(() => queryCameraVisibleEntities(camCtx, {})).toThrow(/\[query\]/);
    expect(() => queryCameraVisibleEntities(camCtx, { viewportWidth: 0 })).toThrow(/\[query\]/);

    // 4B: UI parent cycle fails explicitly with/without root, and root+layer combine properly.
    const cycleCtx = await buildContextFromRun(
      fakeProject,
      null,
      makeRun([
        {
          entity: 1,
          id: "a",
          components: { Transform2D: { x: 0, y: 0 }, NineSlice: { width: 10, height: 10 } },
          relations: { ChildOf: [2] },
        },
        {
          entity: 2,
          id: "b",
          components: { Transform2D: { x: 0, y: 0 }, NineSlice: { width: 10, height: 10 } },
          relations: { ChildOf: [1] },
        },
      ]),
    );
    expect(() => queryUiLayoutTree(cycleCtx, { root: "a" })).toThrow(/\[query\].*cycle/i);
    expect(() => queryUiLayoutTree(cycleCtx, { includeAll: true })).toThrow(/\[query\].*cycle/i);

    const uiFilterCtx = await buildContextFromRun(
      fakeProject,
      null,
      makeRun([
        {
          entity: 1,
          id: "panel",
          components: {
            Transform2D: { x: 0, y: 0 },
            Sprite: { layer: 2, visible: true },
            NineSlice: { width: 100, height: 100 },
          },
        },
        {
          entity: 2,
          id: "btn",
          components: {
            Transform2D: { x: 10, y: 10 },
            Sprite: { layer: 2, visible: true },
            NineSlice: { width: 40, height: 20 },
          },
          relations: { ChildOf: [1] },
        },
        {
          entity: 3,
          id: "actorChild",
          components: {
            Transform2D: { x: 20, y: 20 },
            Sprite: { layer: 1, visible: true },
          },
          relations: { ChildOf: [1] },
        },
      ]),
    );
    const filteredUi = queryUiLayoutTree(uiFilterCtx, { root: "panel", layer: "2" });
    expect(filteredUi.nodes.map((n) => n.id)).toEqual(["panel", "btn"]);

    // 4C: Negative radius rejects explicitly; rotated circle AABB is not sqrt(2)-inflated;
    // inverted within/region reject explicitly; entity+region combine; NaN coordinates sanitized.
    await expect(
      buildContextFromRun(
        fakeProject,
        null,
        makeRun([
          {
            entity: 1,
            id: "badCircle",
            components: {
              Transform2D: { x: 0, y: 0 },
              Collider2D: { shape: "circle", radius: -10 },
            },
          },
        ]),
      ),
    ).rejects.toThrow(/\[query\]/);

    const negRadiusBodyCtx = await buildContextFromRun(
      fakeProject,
      null,
      makeRun([
        {
          entity: 1,
          id: "badSpriteCircle",
          components: {
            Transform2D: { x: 0, y: 0 },
            NineSlice: { width: 10, height: 10 },
            Collider2D: { shape: "circle", radius: -10 },
          },
        },
      ]),
    );
    expect(() => queryPhysicsOverlaps(negRadiusBodyCtx, {})).toThrow(/\[query\]/);

    const rotCircleCtx = await buildContextFromRun(
      fakeProject,
      null,
      makeRun([
        {
          entity: 1,
          id: "orb",
          components: {
            Transform2D: { x: 0, y: 0, rotation: Math.PI / 4 },
            Collider2D: { shape: "circle", radius: 10 },
          },
        },
        {
          entity: 2,
          id: "nearBox",
          components: {
            Transform2D: { x: 12, y: 0 },
            Collider2D: { shape: "box", halfWidth: 1, halfHeight: 1 },
          },
        },
        {
          entity: 3,
          id: "nanEnt",
          components: {
            Transform2D: { x: Number.NaN, y: 5 },
          },
        },
      ]),
    );
    const orbRow = querySceneBounds(rotCircleCtx, { ids: ["orb"] }).entities[0] as {
      bounds: { minX: number; maxX: number; width: number };
    };
    expect(orbRow.bounds.width).toBe(20);
    expect(orbRow.bounds.minX).toBe(-10);
    expect(orbRow.bounds.maxX).toBe(10);

    // Non-finite Transform2D in live run must not emit null/NaN.
    const nanRow = querySceneBounds(rotCircleCtx, { ids: ["nanEnt"] }).entities[0] as {
      x: number;
      bounds: { minX: number };
    };
    expect(Number.isFinite(nanRow.x)).toBe(true);
    expect(Number.isFinite(nanRow.bounds.minX)).toBe(true);

    // Region between rotated orb (maxX=10) and nearBox (minX=11) must NOT hit rotated orb (previously inflated to 14.142).
    expect(
      queryPhysicsOverlaps(rotCircleCtx, { region: { minX: 10.2, minY: -1, maxX: 10.8, maxY: 1 } })
        .overlaps,
    ).toEqual([]);
    const bothFiltered = queryPhysicsOverlaps(rotCircleCtx, {
      entity: "nearBox",
      region: { minX: -20, minY: -20, maxX: 20, maxY: 20 },
    });
    expect(bothFiltered.overlaps.map((o) => (o as { id: string }).id)).toEqual(["nearBox"]);

    expect(() =>
      querySceneBounds(rotCircleCtx, { within: { minX: 10, minY: 0, maxX: 0, maxY: 10 } }),
    ).toThrow(/\[query\]/);
    expect(() =>
      queryPhysicsOverlaps(rotCircleCtx, { region: { minX: 0, minY: 10, maxX: 10, maxY: 0 } }),
    ).toThrow(/\[query\]/);

    // 4D: Live run exceeding snapshot cap (> 200) explicitly fails rather than silently truncating.
    await expect(
      buildContextFromRun(
        fakeProject,
        null,
        makeRun([{ entity: 1, id: "only1", components: { Transform2D: { x: 0, y: 0 } } }], 205),
      ),
    ).rejects.toThrow(/\[query\].*205/);
  });

  test("dryRunEdit enforces read-only ProjectDisk, targetGuard, and live editor unsaved state", async () => {
    const project = await setupSpatialProject("dry-run-guards");
    await configure(project, {
      viewSize: { width: 800, height: 600 },
      tables: { schema: "src/tables.ts", dir: "tables" },
    });
    await Bun.write(
      join(project, "src/tables.ts"),
      `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const weapons = defineTable("weapons", {
  columns: { id: col.id(), title: col.string() },
});
export default defineDatabase({ tables: { weapons } });
`,
    );
    await Bun.write(join(project, "tables/weapons.csv"), "id,title\nfork,Fork\n");
    await Bun.write(join(project, "assets/unused.mp3"), new Uint8Array([1, 2, 3, 4]));

    const tools = await openTestTools(project);
    try {
      // 1. Offline asset.rename of existing unused asset returns moves without touching disk.
      const renamePreview = await Effect.runPromise(
        dryRunEdit(tools.host, {
          label: "RenameUnused",
          dryRun: true,
          commands: [
            {
              name: "asset.rename",
              input: { from: "assets/unused.mp3", to: "assets/hop.mp3" },
            },
          ],
        }),
      );
      expect(renamePreview.changed).toBe(true);
      expect(renamePreview.moves).toEqual([{ from: "assets/unused.mp3", to: "assets/hop.mp3" }]);
      expect(await Bun.file(join(project, "assets/unused.mp3")).exists()).toBe(true);
      expect(await Bun.file(join(project, "assets/hop.mp3")).exists()).toBe(false);

      // 2. Offline asset.rename of missing asset fails explicitly with NOT_FOUND.
      await expect(
        Effect.runPromise(
          dryRunEdit(tools.host, {
            label: "RenameMissing",
            dryRun: true,
            commands: [
              {
                name: "asset.rename",
                input: { from: "assets/missing.mp3", to: "assets/hop.mp3" },
              },
            ],
          }),
        ),
      ).rejects.toThrow(/NOT_FOUND|there is no/);

      // 3. Offline deleting a saved table row without code reference coverage fails with NOT_ALLOWED.
      await expect(
        Effect.runPromise(
          dryRunEdit(tools.host, {
            label: "DeleteSavedRow",
            dryRun: true,
            commands: [
              {
                name: "table.row.delete",
                input: { file: "tables/weapons.csv", id: "fork" },
              },
            ],
          }),
        ),
      ).rejects.toThrow(/NOT_ALLOWED/);

      // 4. Live session with unsaved state: unsaved entity visible to dryRun, and renaming unsaved scene fails UNSAVED_FILE.
      const live = await tools.serveLive({
        port: 0,
        authoring: await loadAuthoring(tools.project),
      });
      try {
        await live.documents.run(
          "entity.create",
          { file: SCENE, entity: "unsaved_npc", components: { Transform2D: { x: 1, y: 2 } } },
          "user:editor-1",
        );

        // Dry-run editing the unsaved entity succeeds against live memory even though disk doesn't have it.
        const liveDry = await Effect.runPromise(
          dryRunEdit(tools.host, {
            label: "MoveUnsavedNpc",
            dryRun: true,
            commands: [
              {
                name: "component.set",
                input: {
                  file: SCENE,
                  entity: "unsaved_npc",
                  component: "Transform2D",
                  fields: { x: 99 },
                },
              },
            ],
          }),
        );
        expect(liveDry.changed).toBe(true);
        expect(liveDry.entities[0]?.entity).toBe("unsaved_npc");

        // Renaming a scene that has unsaved changes in live editor fails with UNSAVED_FILE matching applyEdit.
        await expect(
          Effect.runPromise(
            dryRunEdit(tools.host, {
              label: "RenameUnsavedScene",
              dryRun: true,
              commands: [
                {
                  name: "asset.rename",
                  input: { from: SCENE, to: "scenes/renamed.scene" },
                },
              ],
            }),
          ),
        ).rejects.toThrow(/UNSAVED_FILE/);
      } finally {
        await live.stop();
      }
    } finally {
      await tools.dispose();
    }
  });

  test("CLI rejects blank --idempotency-key, checkLedger refreshes LRU, and corrupted ledger fails explicitly", async () => {
    const project = await setupSpatialProject("ledger-fixes");
    const editFile = join(project, "crate.json");
    await Bun.write(
      editFile,
      JSON.stringify({
        commands: [{ name: "entity.create", input: { file: SCENE, entity: "ledger_crate" } }],
      }),
    );

    // 1. Blank CLI --idempotency-key must be rejected cleanly.
    const blankKey = await engine("apply", editFile, project, "--idempotency-key", "   ", "--json");
    expect(blankKey.code).toBe(1);
    const blankBody = JSON.parse(blankKey.stdout);
    expect(blankBody.ok).toBe(false);
    expect(await Bun.file(join(project, ".takten/idempotency.json")).exists()).toBe(false);
    const sceneAfterBlank = await Bun.file(join(project, SCENE)).json();
    expect(Object.keys(sceneAfterBlank.entities)).not.toContain("ledger_crate");

    // 2. Apply with k1 -> fill ledger to 256 -> replay k1 -> add 256th+1 -> k1 stays in ledger (LRU, not FIFO).
    const first = await engine(
      "apply",
      editFile,
      project,
      "--idempotency-key",
      "key-hot",
      "--json",
    );
    expect(first.code).toBe(0);

    const ledgerPath = join(project, ".takten/idempotency.json");
    const initialLedger = (await Bun.file(ledgerPath).json()) as {
      entries: Array<{
        key: string;
        fingerprint: string;
        changed: string[];
        unsaved: string[];
        moved: [];
      }>;
    };
    const hotEntry = initialLedger.entries[0]!;
    const fillers = Array.from({ length: 255 }, (_, i) => ({
      key: `filler-${i}`,
      fingerprint: `fp-${i}`,
      changed: [],
      unsaved: [],
      moved: [],
    }));
    await Bun.write(ledgerPath, JSON.stringify({ entries: [hotEntry, ...fillers] }));

    const tools = await openTestTools(project);
    try {
      const cmdPayload = {
        label: "Edit",
        idempotencyKey: "key-hot",
        commands: [{ name: "entity.create", input: { file: SCENE, entity: "ledger_crate" } }],
      };
      // Dry-run replay must NOT reorder LRU on disk.
      await Effect.runPromise(dryRunEdit(tools.host, cmdPayload));
      const afterDry = (await Bun.file(ledgerPath).json()) as typeof initialLedger;
      expect(afterDry.entries[0]?.key).toBe("key-hot");

      // True replay refreshes LRU so key-hot moves to the MRU end.
      const replay = await Effect.runPromise(applyEdit(tools.host, cmdPayload));
      expect(replay.replay).toBe(true);
      const afterReplay = (await Bun.file(ledgerPath).json()) as typeof initialLedger;
      expect(afterReplay.entries.at(-1)?.key).toBe("key-hot");
      expect(afterReplay.entries[0]?.key).toBe("filler-0");

      // Adding one more unique key evicts filler-0 and retains key-hot.
      const second = await Effect.runPromise(
        applyEdit(tools.host, {
          label: "Edit",
          idempotencyKey: "key-new",
          commands: [{ name: "entity.create", input: { file: SCENE, entity: "ledger_crate_2" } }],
        }),
      );
      expect(second.changed).toContain(SCENE);
      await expect(
        Effect.runPromise(
          applyEdit(tools.host, {
            label: "Edit",
            idempotencyKey: "key-hot",
            commands: [
              { name: "entity.create", input: { file: SCENE, entity: "conflicting_crate" } },
            ],
          }),
        ),
      ).rejects.toThrow(/CONFLICT/);

      // 3. Corrupted .takten/idempotency.json must fail explicitly instead of silently wiping history.
      await Bun.write(ledgerPath, "{corrupted-json");
      await expect(Effect.runPromise(applyEdit(tools.host, cmdPayload))).rejects.toThrow(
        /INVALID_IDEMPOTENCY_LEDGER|corrupted/i,
      );
      expect(await Bun.file(ledgerPath).text()).toBe("{corrupted-json");
    } finally {
      await tools.dispose();
    }
  });

  test("concurrent applyEdit calls serialize via dedicated idempotency.lock without deadlocking live sessions and reject symlinked ledgers", async () => {
    const project = await setupSpatialProject("ledger-concurrency-live");
    const tools = await openTestTools(project);
    const { registry } = await loadAuthoring(tools.project);
    const live = await tools.serveLive({ port: 0, authoring: { registry } });
    try {
      // Concurrent identical idempotencyKey against a live editor session must execute exactly once.
      const dupPayload = {
        label: "Edit",
        idempotencyKey: "concurrent-same-key",
        commands: [
          { name: "entity.create", input: { file: SCENE, entity: "concurrent_crate_once" } },
        ],
      };
      const [first, second] = await Promise.all([
        Effect.runPromise(applyEdit(tools.host, dupPayload)),
        Effect.runPromise(applyEdit(tools.host, dupPayload)),
      ]);
      const replays = [first, second].filter((r) => r.replay === true);
      const executed = [first, second].filter((r) => r.replay !== true);
      expect(replays).toHaveLength(1);
      expect(executed).toHaveLength(1);
      expect(executed[0]!.changed).toContain(SCENE);

      // Concurrent distinct idempotencyKeys must not lose either entry in `.takten/idempotency.json`.
      const [resA, resB] = await Promise.all([
        Effect.runPromise(
          applyEdit(tools.host, {
            label: "Edit",
            idempotencyKey: "concurrent-key-a",
            commands: [{ name: "entity.create", input: { file: SCENE, entity: "crate_a" } }],
          }),
        ),
        Effect.runPromise(
          applyEdit(tools.host, {
            label: "Edit",
            idempotencyKey: "concurrent-key-b",
            commands: [{ name: "entity.create", input: { file: SCENE, entity: "crate_b" } }],
          }),
        ),
      ]);
      expect(resA.replay).toBeUndefined();
      expect(resB.replay).toBeUndefined();
      const ledger = (await Bun.file(join(project, ".takten/idempotency.json")).json()) as {
        entries: Array<{ key: string }>;
      };
      const keys = ledger.entries.map((e) => e.key);
      expect(keys).toContain("concurrent-same-key");
      expect(keys).toContain("concurrent-key-a");
      expect(keys).toContain("concurrent-key-b");
      const engineFiles = await readdir(join(project, ".takten"));
      expect(engineFiles.filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally {
      await live.stop();
      await tools.dispose();
    }

    // Symlinked `.takten/idempotency.json` must be rejected without modifying the outside target.
    const outside = await mkdtemp(join(tmpdir(), "engine-cli-ledger-outside-"));
    try {
      const victim = join(outside, "victim.txt");
      await Bun.write(victim, "DO NOT OVERWRITE");
      const symlinkProject = await setupSpatialProject("ledger-symlink-reject");
      await mkdir(join(symlinkProject, ".takten"), { recursive: true });
      await symlink(victim, join(symlinkProject, ".takten/idempotency.json"));
      const symTools = await openTestTools(symlinkProject);
      try {
        await expect(
          Effect.runPromise(
            applyEdit(symTools.host, {
              label: "Edit",
              idempotencyKey: "sym-key",
              commands: [{ name: "entity.create", input: { file: SCENE, entity: "sym_crate" } }],
            }),
          ),
        ).rejects.toThrow(/unsafe ledger|symbolic link|INVALID_IDEMPOTENCY_LEDGER/i);
        expect(await Bun.file(victim).text()).toBe("DO NOT OVERWRITE");
      } finally {
        await symTools.dispose();
      }
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("non-TTY --json flag parsing, shell-quoted next_actions, query pagination preservation, and edit.dryRun JSON error output", async () => {
    // 1. Boolean flag lexical rules consistent with effect/cli Flag.Boolean.
    expect(wantsJsonOutput(["apply", "edit.json", "--dry-run=false"], false)).toBe(false);
    expect(wantsJsonOutput(["apply", "--dry-run", "false", "edit.json"], false)).toBe(false);
    expect(wantsJsonOutput(["apply", "edit.json", "--dry-run", "--no-dry-run"], false)).toBe(false);
    expect(wantsJsonOutput(["apply", "edit.json", "--dry-run=true"], false)).toBe(true);

    // 2. nextActionsForProblems extracts <edit> & <dir> positionals regardless of flag ordering and POSIX-quotes spaces.
    const applyActions = nextActionsForProblems(
      ["apply", "--json", "my edit.json", "my proj"],
      [{ severity: "error", code: "apply", message: "boom" }],
    );
    expect(applyActions.map((a) => a.command)).toContain(
      "takten apply 'my edit.json' 'my proj' --dry-run --json",
    );

    // 3. query pagination next_actions preserves all active filter/projection options with POSIX quoting.
    const spacedProject = await setupSpatialProject("spatial page project");
    const page1 = await engine(
      "query",
      "scene.bounds",
      spacedProject,
      "--scene",
      SCENE,
      "--layer",
      "actors",
      "--ids",
      "hero,coin_near,far_enemy",
      "--fields",
      "id,x,bounds.width",
      "--limit",
      "1",
      "--json",
    );
    expect(page1.code).toBe(0);
    const page1Body = JSON.parse(page1.stdout);
    const nextCmd = page1Body.next_actions[0]?.command as string;
    expect(nextCmd).toContain("--scene ");
    expect(nextCmd).toContain("--limit 1");
    expect(nextCmd).toContain("--ids ");
    expect(nextCmd).toContain("--layer actors");
    expect(nextCmd).toContain("--fields ");
    expect(nextCmd).toContain("--cursor 1");
    expect(nextCmd).toContain(`'${spacedProject}'`);

    // 4. edit.json with {"dryRun": true} (no CLI --dry-run/--json) emits pure JSON on failure in non-TTY.
    const failingDryEdit = join(spacedProject, "failing-dry.json");
    await Bun.write(
      failingDryEdit,
      JSON.stringify({
        dryRun: true,
        commands: [
          {
            name: "component.set",
            input: {
              file: SCENE,
              entity: "nonexistent",
              component: "Transform2D",
              fields: { x: 1 },
            },
          },
        ],
      }),
    );
    const failedDry = await engine("apply", failingDryEdit, spacedProject);
    expect(failedDry.code).toBe(1);
    expect(failedDry.stderr).not.toContain("ENTITY_NOT_FOUND");
    const failedDryBody = JSON.parse(failedDry.stdout);
    expect(failedDryBody.ok).toBe(false);
    expect(failedDryBody.problems.length).toBeGreaterThan(0);
    expect(failedDryBody.next_actions.length).toBeGreaterThan(0);

    // 5. Stdin placeholder "-" is preserved as <edit> positional alongside <dir> in next_actions.
    const stdinActions = nextActionsForProblems(
      ["apply", "-", "myproj", "--json"],
      [{ severity: "error", code: "apply", message: "boom" }],
    );
    expect(stdinActions.map((a) => a.command)).toContain(
      "takten apply '-' myproj --dry-run --json",
    );
    expect(stdinActions.map((a) => a.command)).toContain("takten query scene.bounds myproj --json");
    expect(stdinActions.map((a) => a.command)).not.toContain(
      "takten apply myproj --dry-run --json",
    );

    // Non-TTY `takten apply --dry-run - <dir>` and `takten apply - <dir> --json` end-to-end with piped stdin.
    const stdinPayload = JSON.stringify({
      commands: [
        {
          name: "component.set",
          input: { file: SCENE, entity: "nonexistent", component: "Transform2D", fields: { x: 1 } },
        },
      ],
    });
    const runWithStdin = async (...cliArgs: string[]) => {
      const child = Bun.spawn([join(import.meta.dir, "../src/main.ts"), ...cliArgs], {
        cwd: spacedProject,
        stdin: new Blob([stdinPayload]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, code };
    };
    const stdinDryFail = await runWithStdin("apply", "--dry-run", "-", spacedProject);
    expect(stdinDryFail.code).toBe(1);
    const stdinDryBody = JSON.parse(stdinDryFail.stdout);
    expect(stdinDryBody.ok).toBe(false);
    expect(stdinDryBody.next_actions.map((a: { command: string }) => a.command)).toContain(
      `takten query scene.bounds '${spacedProject}' --json`,
    );

    const stdinApplyFail = await runWithStdin("apply", "-", spacedProject, "--json");
    expect(stdinApplyFail.code).toBe(1);
    const stdinApplyBody = JSON.parse(stdinApplyFail.stdout);
    expect(stdinApplyBody.next_actions.map((a: { command: string }) => a.command)).toContain(
      `takten apply '-' '${spacedProject}' --dry-run --json`,
    );

    // 6. `takten check` and `takten build` quote projectDir with spaces in next_actions.
    const checkSpaced = await engine("check", spacedProject, "--json");
    expect(checkSpaced.code).toBe(0);
    const checkSpacedBody = JSON.parse(checkSpaced.stdout);
    expect(checkSpacedBody.next_actions.map((a: { command: string }) => a.command)).toContain(
      `takten run '${spacedProject}' --steps 60 --json`,
    );
    expect(checkSpacedBody.next_actions.map((a: { command: string }) => a.command)).toContain(
      `takten build '${spacedProject}' --target web --json`,
    );

    const buildSpaced = await engine("build", spacedProject, "--target", "web", "--json");
    expect(buildSpaced.code).toBe(0);
    const buildSpacedBody = JSON.parse(buildSpaced.stdout);
    expect(buildSpacedBody.next_actions.map((a: { command: string }) => a.command)).toContain(
      `takten check '${spacedProject}' --json`,
    );
  });
});
