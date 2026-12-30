import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname } from "node:path";
import { bakeCurve2d, mat2d, sampleCurve2d, type Vec2 } from "@takten/math";
import type { PathDef } from "@takten/path";

import { TestEditor } from "../editor";
import { expect, inspector, PLAY, t, type Person, type Task } from "../person";

const CELLAR = "scenes/cellar.scene";

/** Opens a temporary copy of the workbench fixture augmented with `@takten/path` (authoring, pathKind and pathPlugin). */
async function openPathProject(): Promise<TestEditor> {
  const lab = await TestEditor.open("workbench");
  for (const name of ["path", "shapes"]) {
    const link = lab.file(`node_modules/@takten/${name}`);
    mkdirSync(dirname(link), { recursive: true });
    if (!existsSync(link)) symlinkSync(`../../../../packages/features/${name}`, link);
  }

  const authPath = lab.file("src/authoring.ts");
  const auth = await Bun.file(authPath).text();
  await Bun.write(
    authPath,
    auth
      .replace(
        'import { authoring as particles, particleKind } from "@takten/particles/authoring";',
        'import { authoring as particles, particleKind } from "@takten/particles/authoring";\nimport { authoring as path, pathKind } from "@takten/path/authoring";',
      )
      .replace("  particles,\n", "  particles,\n  path,\n")
      .replace("  particleKind,\n", "  particleKind,\n  pathKind,\n"),
  );

  const renderer = lab.file("src/renderer.ts");
  await Bun.write(
    renderer,
    (await Bun.file(renderer).text())
      .replace("import { pixiParticles,", "import { pixiShapes, pixiParticles,")
      .replace("app.use(pixiTilemap())", "app.use(pixiShapes()).use(pixiTilemap())"),
  );

  const mainPath = lab.file("src/main.ts");
  const main = await Bun.file(mainPath).text();
  await Bun.write(
    mainPath,
    main
      .replace(
        'import { particlesPlugin } from "@takten/particles";',
        'import { particlesPlugin } from "@takten/particles";\nimport { pathPlugin, pathTerrainPlugin } from "@takten/path";\nimport { shapesPlugin } from "@takten/shapes";',
      )
      .replace(
        "    .use(assetsPlugin)\n",
        "    .use(assetsPlugin)\n    .use(pathPlugin({ files: platform }))\n    .use(shapesPlugin())\n",
      )
      .replace(
        "    .use(tilemapPhysics2dPlugin)",
        "    .use(pathTerrainPlugin)\n    .use(tilemapPhysics2dPlugin)",
      ),
  );
  return lab;
}

async function canvasMiddle(
  page: TestEditor["page"],
): Promise<{ readonly x: number; readonly y: number }> {
  return page.evaluate(() => {
    const rect = document.querySelector("[data-canvas]")?.getBoundingClientRect();
    if (!rect) throw new Error("no canvas");
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
}

async function fieldValue(page: TestEditor["page"], label: string): Promise<string> {
  await page.waitFor({ css: "input, output", name: label });
  return page.evaluate((name) => {
    const el = document.querySelector<HTMLInputElement | HTMLOutputElement>(
      `:is(input, output)[aria-label="${name}"]`,
    );
    return el?.value ?? "";
  }, label);
}

/** Tasks for drawing and editing paths, turned/scaled parents, splitting, shared paths and full undo. */
export function tasks(person: Person): readonly Task[] {
  const { spent } = person;

  return [
    {
      title:
        "full path journey: create, 4 clicks + double click, curve handle, 90-step stop, play, drag, play, undo byte for byte",
      run: async () => {
        const lab = await openPathProject();
        try {
          const originalSceneBytes = await Bun.file(lab.file(CELLAR)).bytes();
          await lab.start();
          const { page } = lab;
          await lab.command("scenes/cellar");
          await Bun.sleep(800);
          await lab.zoom("100%");

          // 1. Add an entity with PathFollow via palette ("New: Follower").
          await lab.command("New: Follower");
          await Bun.sleep(400);
          // Give it a Sprite so we see the platform on the canvas too.
          await page.click({ role: "button", name: t.components.add, within: inspector });
          await page.type("Sprite");
          await page.press("Enter");
          await Bun.sleep(300);

          // 2. Press "New" at the "Path" field of PathFollow.
          await page.click({ css: "button, [role=combobox]", name: /^Path:/, within: inspector });
          await page.click({ role: "option", name: `${t.files.new}: ${t.files.empty}` });
          await Bun.sleep(500);

          // 3. Four clicks on the canvas draw a path, double click (second click on last point) ends it.
          const mid = await canvasMiddle(page);
          const pts = [
            { x: mid.x - 120, y: mid.y - 40 },
            { x: mid.x, y: mid.y - 40 },
            { x: mid.x + 120, y: mid.y + 40 },
            { x: mid.x + 220, y: mid.y + 40 },
          ] as const;
          for (const pt of pts) {
            spent.clicks++;
            await page.click(pt);
            await Bun.sleep(150);
          }
          // Double-click last point to finish.
          spent.clicks++;
          await page.click(pts[3]);
          await Bun.sleep(500);

          // 4. Pull out a curve handle on point 2 (index 1) so the middle bends (unsaved path!).
          // The out-handle stub of point 1 sits ~24 px along segment 1->2 from pts[1].
          const segDx = pts[2].x - pts[1].x;
          const segDy = pts[2].y - pts[1].y;
          const segLen = Math.hypot(segDx, segDy);
          const stub = {
            x: pts[1].x + (segDx / segLen) * 24,
            y: pts[1].y + (segDy / segLen) * 24,
          };
          const handleTarget = { x: pts[1].x + 60, y: pts[1].y - 50 };
          spent.drags++;
          await page.drag(stub, handleTarget);
          await Bun.sleep(400);

          // Also verify Shift-dragging the handle keeps both sides symmetrical (CDP mouse drag omits shiftKey).
          await page.evaluate(
            ({ from, to }) => {
              const canvas = document.querySelector<HTMLElement>(
                "[data-canvas] [role=application]",
              );
              if (!canvas) throw new Error("no canvas application");
              const send = (type: string, x: number, y: number, buttons: number) =>
                canvas.dispatchEvent(
                  new PointerEvent(type, {
                    bubbles: true,
                    cancelable: true,
                    pointerId: 1,
                    button: 0,
                    buttons,
                    clientX: x,
                    clientY: y,
                    shiftKey: true,
                  }),
                );
              send("pointerdown", from.x, from.y, 1);
              send("pointermove", to.x, to.y, 1);
              send("pointerup", to.x, to.y, 0);
            },
            { from: handleTarget, to: { x: pts[1].x + 50, y: pts[1].y - 40 } },
          );
          await Bun.sleep(400);

          // 5. Click point 2 and give it a stop of 90 steps in the value tag.
          spent.clicks++;
          await page.click(pts[1]);
          await Bun.sleep(300);
          await page.fill({ role: "textbox", name: t.paths.wait }, "90");
          await Bun.sleep(400);

          // 6. Play with the UNSAVED path (verifying Paths.replacePath hands it to the running game).
          await lab.focusCanvas();
          await page.press(PLAY);
          await page.waitFor({ role: "button", name: t.play.pause });
          await Bun.sleep(1600);
          const playedDist = Number(await fieldValue(page, "Distance along the path"));
          if (!(playedDist > 5)) {
            throw new Error(`expected follower to move during play, distance was ${playedDist}`);
          }

          // 7. Stop, drag point 3, play again with the updated unsaved path, then stop and save to verify disk contents.
          await page.press(PLAY);
          await page.waitFor({ role: "button", name: /\d+%/, within: "[data-canvas]" });
          await Bun.sleep(500);
          spent.drags++;
          await page.drag(pts[2], { x: pts[2].x, y: pts[2].y - 50 });
          await Bun.sleep(400);

          await lab.focusCanvas();
          await page.press(PLAY);
          await page.waitFor({ role: "button", name: t.play.pause });
          await Bun.sleep(1000);
          const playedAgain = Number(await fieldValue(page, "Distance along the path"));
          if (!(playedAgain > 5)) {
            throw new Error(
              `expected follower to move after dragging point, distance was ${playedAgain}`,
            );
          }
          await page.press(PLAY);
          await page.waitFor({ role: "button", name: /\d+%/, within: "[data-canvas]" });
          await Bun.sleep(500);

          await page.press("Meta+s");
          await Bun.sleep(1200);
          const pathFile = lab.file("assets/paths/path.path.json");
          const saved = (await Bun.file(pathFile).json()) as PathDef;
          if (saved.points.length !== 4) {
            throw new Error(`expected 4 drawn points, got ${saved.points.length}`);
          }
          const p1Sym = saved.points[1]!;
          if (!p1Sym.in || !p1Sym.out) {
            throw new Error(
              `expected symmetric in/out handles on point 2, got ${JSON.stringify(p1Sym)}`,
            );
          }
          if (
            Math.abs(p1Sym.in.x + p1Sym.out.x) > 1e-3 ||
            Math.abs(p1Sym.in.y + p1Sym.out.y) > 1e-3
          ) {
            throw new Error(
              `handles not symmetrical: in=${JSON.stringify(p1Sym.in)} out=${JSON.stringify(p1Sym.out)}`,
            );
          }
          const stop = saved.markers?.find(({ at }) => at === 1);
          if (!stop || stop.wait !== 90) {
            throw new Error(
              `expected 90-step stop at point 2, got ${JSON.stringify(saved.markers)}`,
            );
          }
          // Point 3 started 80 px below point 2 and was dragged 50 px up -> ~30 px below point 2.
          const dy23 = saved.points[2]!.y - saved.points[1]!.y;
          if (Math.abs(dy23 - 30) > 3) {
            throw new Error(
              `expected point 3 to be ~30 px below point 2 after drag, got dy=${dy23}`,
            );
          }

          // 8. Undo every step back to the original scene byte for byte and confirm created path is gone.
          // Steps: create entity (1), add Sprite (2), new path+assign (3), draw 4 pts (4), pull handle (5), Shift-sym handle (6), stop 90 (7), drag point 3 (8).
          for (let i = 0; i < 9; i++) {
            await page.press("Meta+z");
            await Bun.sleep(200);
          }
          await page.press("Meta+s");
          await Bun.sleep(1000);
          const restoredBytes = await Bun.file(lab.file(CELLAR)).bytes();
          if (Buffer.compare(originalSceneBytes, restoredBytes) !== 0) {
            throw new Error("cellar.scene differed after undoing the full path workflow");
          }
          if (existsSync(pathFile)) {
            throw new Error("assets/paths/path.path.json still exists after full undo and save");
          }
        } finally {
          await lab.stop();
          lab.page[Symbol.dispose]();
        }
      },
    },
    ...(
      [
        { turned: 30, scaleX: 2, scaleY: 1.5 },
        { turned: 0, scaleX: 4, scaleY: 4 },
      ] as const
    ).map(({ turned, scaleX, scaleY }) => ({
      title: `parent turned by ${turned} degrees, scale ${scaleX} x ${scaleY}: a path point stays under the pointer, and a click on the fainter dot adds one`,
      run: async () => {
        const lab = await openPathProject();
        try {
          const railFile = lab.file("assets/paths/rig.path.json");
          const initial: PathDef = {
            points: [
              { x: 0, y: 0 },
              { x: 80, y: 0 },
              { x: 80, y: 60 },
            ],
          };
          await Bun.write(railFile, `${JSON.stringify(initial, null, 2)}\n`);
          const scenePath = lab.file(CELLAR);
          const scene = await Bun.file(scenePath).json();
          const rotation = (turned * Math.PI) / 180;
          const parentX = 1200;
          const parentY = 700;
          scene.entities["path-rig"] = {
            Transform2D: { x: parentX, y: parentY, rotation, scaleX, scaleY },
          };
          scene.entities["path-rider"] = {
            parent: "path-rig",
            Transform2D: { x: 0, y: 0 },
            PathFollow: { path: "paths/rig.path.json", speed: 80, loop: "loop" },
          };
          await Bun.write(scenePath, `${JSON.stringify(scene, null, 2)}\n`);

          await lab.start();
          const { page } = lab;
          await lab.command("path-rider");
          await lab.focusCanvas();
          await page.press("f");
          await Bun.sleep(500);
          await lab.zoom("100%");
          await Bun.sleep(400);

          const parentM = mat2d.fromTRS(
            mat2d.identity(),
            parentX,
            parentY,
            rotation,
            scaleX,
            scaleY,
          );
          const worldPt = (p: { x: number; y: number }) =>
            mat2d.transformPoint({ x: 0, y: 0 }, parentM, p.x, p.y);
          const wPts = initial.points.map(worldPt);
          const minX = Math.min(...wPts.map((p) => p.x));
          const maxX = Math.max(...wPts.map((p) => p.x));
          const minY = Math.min(...wPts.map((p) => p.y));
          const maxY = Math.max(...wPts.map((p) => p.y));
          // `frameSelection` centers the bounding box of the path outline on the canvas.
          const boxCenter = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
          const mid = await canvasMiddle(page);
          const toScreen = (w: { x: number; y: number }) => ({
            x: mid.x + (w.x - boxCenter.x),
            y: mid.y + (w.y - boxCenter.y),
          });

          const startWorld = wPts[1]!;
          const deltaWorld = { x: 75, y: 45 };
          const targetWorld = { x: startWorld.x + deltaWorld.x, y: startWorld.y + deltaWorld.y };
          spent.drags++;
          await page.drag(toScreen(startWorld), toScreen(targetWorld));
          await Bun.sleep(500);
          await page.press("Meta+s");
          await Bun.sleep(800);

          const updated = (await Bun.file(railFile).json()) as PathDef;
          const actualWorld = worldPt(updated.points[1]!);
          const errorPx = Math.hypot(actualWorld.x - targetWorld.x, actualWorld.y - targetWorld.y);
          console.log(
            `  target=(${targetWorld.x.toFixed(2)}, ${targetWorld.y.toFixed(2)}), actual=(${actualWorld.x.toFixed(2)}, ${actualWorld.y.toFixed(2)}), error=${errorPx.toFixed(3)} px`,
          );
          if (errorPx > 1) {
            const zoomText = await page.evaluate(
              () =>
                document.querySelector<HTMLElement>('[data-canvas] button[aria-label*="Zoom"]')
                  ?.innerText ?? "",
            );
            throw new Error(
              `dragged point drifted ${errorPx.toFixed(3)} px away from pointer (zoom=${zoomText}, mid=${JSON.stringify(mid)}, start=${JSON.stringify(toScreen(startWorld))}, points=${JSON.stringify(updated.points)})`,
            );
          }

          // The dot in the middle of the first edge: the values of the point are over the other one.
          const [from, to] = updated.points.map(worldPt) as [Vec2, Vec2];
          const dot = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
          spent.clicks++;
          await page.click(toScreen(dot));
          await Bun.sleep(500);
          await page.press("Meta+s");
          await Bun.sleep(800);
          const { points } = (await Bun.file(railFile).json()) as PathDef;
          const added = points[1] && worldPt(points[1]);
          const beside = added ? Math.hypot(added.x - dot.x, added.y - dot.y) : Infinity;
          if (points.length !== 4 || beside > 0.01) {
            throw new Error(`a click on the dot made ${JSON.stringify(points)}, ${beside} px away`);
          }
        } finally {
          await lab.stop();
          lab.page[Symbol.dispose]();
        }
      },
    })),
    {
      title: "a new path from the palette says which file it is, and is in the resources",
      run: async () => {
        const lab = await openPathProject();
        try {
          await lab.start();
          const { page } = lab;
          await lab.command(t.files.create(t.paths.title, t.files.empty));
          await page.waitFor({ css: "[role=dialog]", name: t.files.created(t.paths.title) });
          const text = await page.evaluate(() => document.body.innerText);
          if (!text.includes("assets/paths/path.path.json")) throw new Error("no file is named");
          await page.press("Meta+s");
          await Bun.sleep(800);
          if (!existsSync(lab.file("assets/paths/path.path.json"))) throw new Error("no file");
          await page.click({ role: "tab", name: t.assets.title });
          await page.fill({ role: "textbox", name: t.assets.search }, "path.path");
          await page.waitFor({
            css: ':is([role=option],[role=treeitem])[title="assets/paths/path.path.json"]',
          });
        } finally {
          await lab.stop();
          lab.page[Symbol.dispose]();
        }
      },
    },
    {
      title: "adding a point keeps the curve shape, and shared paths update together until copied",
      run: async () => {
        const lab = await openPathProject();
        try {
          const sharedFile = lab.file("assets/paths/shared.path.json");
          const initial: PathDef = {
            points: [
              { x: 0, y: 0, out: { x: 60, y: -50 } },
              { x: 180, y: 0, in: { x: -50, y: -60 }, out: { x: 50, y: 60 } },
              { x: 320, y: 80, in: { x: -40, y: 0 } },
            ],
          };
          await Bun.write(sharedFile, `${JSON.stringify(initial, null, 2)}\n`);
          const scenePath = lab.file(CELLAR);
          const scene = await Bun.file(scenePath).json();
          scene.entities["mover-a"] = {
            Transform2D: { x: 0, y: 0 },
            PathFollow: { path: "paths/shared.path.json", speed: 60 },
          };
          scene.entities["mover-b"] = {
            Transform2D: { x: 0, y: 0 },
            PathFollow: { path: "paths/shared.path.json", speed: 60 },
          };
          await Bun.write(scenePath, `${JSON.stringify(scene, null, 2)}\n`);

          await lab.start();
          const { page } = lab;
          await lab.command("mover-a");
          await lab.zoom("100%");
          await Bun.sleep(500);

          // Click point 1 (index 0) to open its tag.
          const curveBefore = bakeCurve2d(initial.points, false);
          const pts = curveBefore.polyline;
          let minX = Infinity;
          let maxX = -Infinity;
          let minY = Infinity;
          let maxY = -Infinity;
          for (let i = 0; i < pts.length; i += 2) {
            minX = Math.min(minX, pts[i]!);
            maxX = Math.max(maxX, pts[i]!);
            minY = Math.min(minY, pts[i + 1]!);
            maxY = Math.max(maxY, pts[i + 1]!);
          }
          const center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
          const mid = await canvasMiddle(page);
          const screenOf = (p: { x: number; y: number }) => ({
            x: mid.x + (p.x - center.x),
            y: mid.y + (p.y - center.y),
          });

          spent.clicks++;
          await page.click(screenOf(initial.points[0]!));
          await Bun.sleep(400);

          // Verify shared count notice "Used by 2 entities" is shown.
          const tagText = await page.evaluate(
            () => document.querySelector("[data-canvas]")?.textContent ?? "",
          );
          if (!tagText.includes(t.paths.usedBy(2))) {
            throw new Error(`expected "${t.paths.usedBy(2)}" in path tag, saw "${tagText}"`);
          }

          // Acceptance 3: add a point on segment 0->1 without changing the shape.
          spent.clicks++;
          await page.click({ role: "button", name: t.paths.insertAfter });
          await Bun.sleep(400);
          await page.press("Meta+s");
          await Bun.sleep(500);

          const splitDef = (await Bun.file(sharedFile).json()) as PathDef;
          if (splitDef.points.length !== 4) {
            throw new Error(`expected 4 points after split, got ${splitDef.points.length}`);
          }
          const curveAfter = bakeCurve2d(splitDef.points, false);
          const sA = { x: 0, y: 0, tangentX: 0, tangentY: 0 };
          const sB = { x: 0, y: 0, tangentX: 0, tangentY: 0 };
          let maxDiff = 0;
          for (let i = 0; i <= 200; i++) {
            const d = (curveBefore.length * i) / 200;
            sampleCurve2d(curveBefore, d, sA);
            sampleCurve2d(curveAfter, d, sB);
            maxDiff = Math.max(maxDiff, Math.hypot(sA.x - sB.x, sA.y - sB.y));
          }
          console.log(
            `  split curve max position difference (200 samples): ${maxDiff.toExponential(3)} px`,
          );
          if (maxDiff > 1e-2) {
            throw new Error(`curve changed by ${maxDiff} px after inserting point`);
          }

          // Acceptance 4a: Both entities still reference the shared path, so both got the 4-point path.
          const sceneBeforeCopy = await Bun.file(scenePath).json();
          expect(
            "mover-a path",
            sceneBeforeCopy.entities["mover-a"].PathFollow.path,
            "paths/shared.path.json",
          );
          expect(
            "mover-b path",
            sceneBeforeCopy.entities["mover-b"].PathFollow.path,
            "paths/shared.path.json",
          );

          // Acceptance 4b: Click "Make Unique Copy", then edit mover-a's point 1 -> only mover-a's copy changes.
          spent.clicks++;
          await page.click({ role: "button", name: t.paths.copyForThis });
          await Bun.sleep(400);
          await page.fill({ role: "textbox", name: `${t.paths.point(1)} X` }, "42");
          await Bun.sleep(400);
          await page.press("Meta+s");
          await Bun.sleep(600);

          const sceneAfterCopy = await Bun.file(scenePath).json();
          const copyAsset = sceneAfterCopy.entities["mover-a"].PathFollow.path as string;
          if (copyAsset === "paths/shared.path.json") {
            throw new Error("mover-a still points to shared.path.json after copying");
          }
          expect(
            "mover-b still on shared",
            sceneAfterCopy.entities["mover-b"].PathFollow.path,
            "paths/shared.path.json",
          );

          const sharedAfter = (await Bun.file(sharedFile).json()) as PathDef;
          const copyAfter = (await Bun.file(lab.file(`assets/${copyAsset}`)).json()) as PathDef;
          expect("shared point 1 X unchanged", String(sharedAfter.points[0]!.x), "0");
          expect("copy point 1 X changed", String(copyAfter.points[0]!.x), "42");
        } finally {
          await lab.stop();
          lab.page[Symbol.dispose]();
        }
      },
    },
    {
      title:
        "create terrain, change profile, reject an invalid base and undo a local point drag after saving",
      run: async () => {
        const lab = await openPathProject();
        try {
          await lab.start();
          const { page } = lab;
          const pathFile = Bun.file(lab.file("assets/paths/path.path.json"));
          const save = async () => {
            await page.waitFor({ role: "button", name: /unsaved file/ });
            await page.press("Meta+s");
            await page.waitUntilGone({ role: "button", name: /unsaved file/ });
            return (await pathFile.json()) as PathDef;
          };
          await lab.command("New: Path Terrain");
          await page.click({ css: "button, [role=combobox]", name: /^Path:/, within: inspector });
          await page.click({ role: "option", name: `${t.files.new}: ${t.paths.hill}` });
          await page.click({ role: "button", name: t.paths.profile });
          await page.fill({ role: "textbox", name: t.paths.baseY }, "0");
          await page.waitFor({
            css: "[role=dialog]",
            name: /Change would make the document invalid/,
          });
          await page.click({ role: "combobox", name: t.paths.kind });
          await page.click({ role: "option", name: t.paths.road });
          await page.fill({ role: "textbox", name: t.paths.endWidth }, "42");
          await page.press("Escape");
          await lab.focusCanvas();
          const road = await save();
          if (road.terrain?.kind !== "road" || road.terrain.endWidth !== 42)
            throw new Error("Missing road width");
          await page.press("Meta+z");
          const uniform = await save();
          if (uniform.terrain?.kind !== "road" || uniform.terrain.endWidth !== undefined)
            throw new Error("Width undo failed");
          await page.press("Meta+z");
          const hill = await save();
          if (hill.terrain?.kind !== "hill" || hill.terrain.baseY <= 24)
            throw new Error("Invalid base replaced the hill");
          await lab.load();
          await page.click(lab.row("terrain"));
          await lab.focusCanvas();
          await page.press("f");
          await lab.zoom("100%");
          const mid = await canvasMiddle(page);
          const peak = hill.points[2]!;
          const y = mid.y + (peak.y - hill.terrain.baseY) / 2;
          await page.drag({ x: mid.x, y }, { x: mid.x + 16, y: y - 32 });
          spent.drags++;
          const moved = await save();
          expect(
            "local point after translated drag",
            JSON.stringify([moved.points[2]?.x, moved.points[2]?.y]),
            JSON.stringify([peak.x + 16, peak.y - 32]),
          );
          await lab.focusCanvas();
          await page.press("Meta+z");
          const restored = await save();
          expect("undo restores the hill", JSON.stringify(restored), JSON.stringify(hill));
        } finally {
          await lab.stop();
          lab.page[Symbol.dispose]();
        }
      },
    },
    {
      title:
        "an empty terrain draft cancels cleanly and a textured hill plays alongside a motion path",
      run: async () => {
        const lab = await openPathProject();
        const { page } = lab;
        try {
          const scene = await Bun.file(lab.file(CELLAR)).json();
          scene.entities["spline-ridge"] = {
            Transform2D: { x: 680, y: 1180 },
            PathTerrain2D: { layer: "fx", fillTexture: "blocks.png", edgeTexture: "stripe.png" },
          };
          scene.entities["spline-rider"] = {
            Transform2D: {},
            PathFollow: { path: "paths/move.path.json", speed: 30 },
          };
          await Bun.write(lab.file(CELLAR), JSON.stringify(scene));
          await Bun.write(
            lab.file("assets/paths/move.path.json"),
            JSON.stringify({
              points: [
                { x: 0, y: 0 },
                { x: 180, y: 0 },
              ],
            }),
          );
          for (const [name, light, dark] of [
            ["blocks.png", "#22cc99", "#11886d"],
            ["stripe.png", "#ffeeaa", "#ff5566"],
          ] as const) {
            const png = await page.evaluate(
              (light, dark) => {
                const canvas = document.createElement("canvas");
                canvas.width = canvas.height = 32;
                const ctx = canvas.getContext("2d")!;
                ctx.fillStyle = light;
                ctx.fillRect(0, 0, 32, 32);
                ctx.fillStyle = dark;
                ctx.fillRect(0, 0, 16, 16);
                ctx.fillRect(16, 16, 16, 16);
                return canvas.toDataURL().split(",")[1]!;
              },
              light,
              dark,
            );
            await Bun.write(lab.file(`assets/${name}`), Buffer.from(png, "base64"));
          }
          await lab.start();
          await lab.command("spline-ridge");
          await lab.focusCanvas();
          await page.press("Shift+p");
          await page.waitFor({ css: 'button[aria-pressed="true"]', name: t.paths.drawTerrain });
          const mid = await canvasMiddle(page);
          spent.clicks += 5;
          spent.keys += 3;
          await page.click(mid);
          await page.click({ x: mid.x + 80, y: mid.y - 40 });
          await page.waitFor({ role: "button", name: t.paths.finish });
          await page.press("Escape");
          await page.click({
            css: "button, [role=combobox]",
            name: "Path: None",
            within: inspector,
          });
          const hill = { role: "option", name: `${t.files.new}: ${t.paths.hill}` };
          await page.waitFor(hill);
          for (const name of [`${t.files.new}: ${t.files.empty}`, "move.path.json"]) {
            if (await page.count({ role: "option", name }))
              throw new Error(`Terrain offered ${name}`);
          }
          if (await page.count({ role: "button", name: /unsaved file/ }))
            throw new Error("Escape wrote a path");
          await page.click(hill);
          await page.waitFor({ role: "button", name: t.paths.profile });
          await lab.focusCanvas();
          await page.press(PLAY);
          await page.waitFor({ role: "button", name: t.play.pause });
          await page.click(lab.row("spline-rider"));
          const distance = Number(await fieldValue(page, "Distance along the path"));
          if (!(distance > 0)) throw new Error("The motion path did not advance");
          const shot = lab.file("terrain-play.png");
          await page.screenshot(shot);
          const pixels = await page.evaluate(
            async (url) => {
              const img = new Image();
              img.src = url;
              await img.decode();
              const bounds = document.querySelector("[data-canvas]")!.getBoundingClientRect();
              const canvas = document.createElement("canvas");
              canvas.width = img.width;
              canvas.height = img.height;
              const ctx = canvas.getContext("2d")!;
              ctx.drawImage(img, 0, 0);
              const { data } = ctx.getImageData(
                bounds.left,
                bounds.top,
                bounds.width,
                bounds.height,
              );
              let mint = 0,
                teal = 0;
              for (let i = 0; i < data.length; i += 4) {
                const r = data[i]!,
                  g = data[i + 1]!,
                  b = data[i + 2]!;
                if (r < 80 && g > 180 && b > 120 && g > b + 20) mint++;
                if (r < 60 && g >= 100 && g < 165 && b > 70 && g > b + 10) teal++;
              }
              return { mint, teal };
            },
            `data:image/png;base64,${Buffer.from(await Bun.file(shot).bytes()).toString("base64")}`,
          );
          if (pixels.mint < 500 || pixels.teal < 500)
            throw new Error(`Missing checkerboard in Play: ${JSON.stringify(pixels)}`);
          console.log(
            `  Play: ${pixels.mint} mint and ${pixels.teal} teal pixels, follower at ${distance} px`,
          );
        } finally {
          await lab.stop();
          lab.page[Symbol.dispose]();
        }
      },
    },
  ];
}
