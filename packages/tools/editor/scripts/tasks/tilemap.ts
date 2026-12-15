import { TestEditor } from "../editor";
import { below, expect, t, type Person, type Task } from "../person";

/** Reads the entity ids shown in the tilemap panel's layer list, in screen order. */
async function layerListOrder(page: TestEditor["page"]): Promise<string[]> {
  return page.evaluate(
    (container) =>
      [...document.querySelectorAll<HTMLElement>(`${container} [data-layer-entity]`)].map(
        (el) => el.dataset["layerEntity"] ?? "",
      ),
    below,
  );
}

/** Samples the center pixel and red/green pixel counts inside `[data-canvas]` via GPU screenshot. */
async function readCanvasColors(copy: TestEditor): Promise<{
  readonly red: number;
  readonly green: number;
  readonly center: readonly [number, number, number];
}> {
  const shot = copy.file("tilemap-order-check.png");
  await copy.page.screenshot(shot);
  const base64 = Buffer.from(await Bun.file(shot).arrayBuffer()).toString("base64");
  return copy.page.evaluate(async (url) => {
    const box = document.querySelector<HTMLElement>("[data-canvas]")?.getBoundingClientRect();
    if (!box) throw new Error("no viewport container");
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(box.width);
    canvas.height = Math.round(box.height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("no 2D context");
    ctx.drawImage(
      img,
      Math.round(box.left),
      Math.round(box.top),
      canvas.width,
      canvas.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let red = 0;
    let green = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      if (r > 140 && g < 70 && b < 70) red++;
      if (g > 140 && r < 70 && b < 80) green++;
    }
    const cx = Math.floor(canvas.width / 2);
    const cy = Math.floor(canvas.height / 2);
    const at = (cy * canvas.width + cx) * 4;
    const center = [data[at] ?? 0, data[at + 1] ?? 0, data[at + 2] ?? 0] as const;
    return { red, green, center };
  }, `data:image/png;base64,${base64}`);
}

async function saveAll(page: TestEditor["page"]): Promise<void> {
  await page.press("Meta+s");
  await Bun.sleep(900);
}

/** Tasks for sorting and deleting tile map layers. */
export function tasks(_person: Person): readonly Task[] {
  return [
    {
      title: "sort tile layers from menu and keyboard, keep other maps intact, undo byte for byte",
      run: async () => {
        const copy = await TestEditor.open("lampwright");
        try {
          const cellarMapFile = copy.file("assets/cellar.tilemap.json");
          const otherMapFile = copy.file("assets/glasshouse.tilemap.json");
          const cellarSceneFile = copy.file("scenes/cellar.scene");
          const otherSceneFile = copy.file("scenes/glasshouse.scene");

          const beforeCellarMap = await Bun.file(cellarMapFile).text();
          const beforeOtherMap = await Bun.file(otherMapFile).text();
          const beforeCellarScene = await Bun.file(cellarSceneFile).text();
          const beforeOtherScene = await Bun.file(otherSceneFile).text();

          await copy.start();
          const { page } = copy;

          await copy.scrollEntities("bottom");
          await page.click(copy.row("walls"));
          await page.waitFor({ css: `${below} [data-layer-entity="floor"]` });
          expect("initial layer list", (await layerListOrder(page)).join(","), "floor,walls");

          // Move floor down via the layer menu.
          await page.click({
            role: "button",
            name: t.tilemap.layerMenu("floor"),
            within: below,
          });
          await page.click({ role: "menuitem", name: new RegExp(`^${t.tilemap.moveDown}`) });
          await Bun.sleep(500);
          expect("after menu move", (await layerListOrder(page)).join(","), "walls,floor");

          await saveAll(page);
          const movedMap = await Bun.file(cellarMapFile).json();
          expect(
            "saved map layer order",
            movedMap.layers.map((l: { name: string }) => l.name).join(","),
            "walls,floor",
          );
          const movedScene = await Bun.file(cellarSceneFile).json();
          expect("floor index after move", String(movedScene.entities.floor.TileLayer.index), "1");
          expect(
            "walls index after move",
            String(movedScene.entities.walls.TileLayer.index ?? 0),
            "0",
          );
          expect(
            "floor zIndex after move",
            String(movedScene.entities.floor.TileLayer.zIndex ?? 0),
            "5",
          );
          expect(
            "walls zIndex after move",
            String(movedScene.entities.walls.TileLayer.zIndex ?? 0),
            "0",
          );
          expect("other map untouched", await Bun.file(otherMapFile).text(), beforeOtherMap);
          expect("other scene untouched", await Bun.file(otherSceneFile).text(), beforeOtherScene);

          // Move floor back up using keyboard Alt+ArrowUp on the layer row.
          await page.click({ css: `${below} [data-layer-entity="floor"] button` });
          await page.press("Alt+ArrowUp");
          await Bun.sleep(500);
          expect(
            "after keyboard Alt+ArrowUp",
            (await layerListOrder(page)).join(","),
            "floor,walls",
          );

          // Drag floor below walls in the layer list.
          const [floorBox, wallsBox] = await page.evaluate(
            (container) => [
              document
                .querySelector(`${container} [data-layer-entity="floor"]`)
                ?.getBoundingClientRect()
                .toJSON(),
              document
                .querySelector(`${container} [data-layer-entity="walls"]`)
                ?.getBoundingClientRect()
                .toJSON(),
            ],
            below,
          );
          if (!floorBox || !wallsBox) throw new Error("missing layer row boxes for drag");
          await page.drag(
            { x: floorBox.x + 24, y: floorBox.y + floorBox.height / 2 },
            { x: wallsBox.x + 24, y: wallsBox.y + wallsBox.height - 2 },
          );
          await Bun.sleep(500);
          expect("after drag reorder", (await layerListOrder(page)).join(","), "walls,floor");

          // Undo all three steps and verify byte-for-byte equality.
          for (let i = 0; i < 3; i++) {
            await page.press("Meta+z");
            await Bun.sleep(400);
          }
          await saveAll(page);
          expect("cellar map after undo", await Bun.file(cellarMapFile).text(), beforeCellarMap);
          expect(
            "cellar scene after undo",
            await Bun.file(cellarSceneFile).text(),
            beforeCellarScene,
          );
        } finally {
          await copy.stop();
          copy.page[Symbol.dispose]();
        }
      },
    },
    {
      title: "delete a tile layer across scene and prefab, refuse blockers, undo byte for byte",
      run: async () => {
        const copy = await TestEditor.open("lampwright");
        try {
          // Add a 3rd layer "decor" shown by 2 scene entities (decor-a, decor-b) and 1 prefab entity (decor-p),
          // plus a 4th layer "guarded" whose entity has a child entity to test child blocking.
          const mapFile = copy.file("assets/cellar.tilemap.json");
          const sceneFile = copy.file("scenes/cellar.scene");
          const prefabFile = copy.file("prefabs/decor-prop.prefab");

          const map = await Bun.file(mapFile).json();
          map.layers.push(
            { name: "decor", tileset: "cellar.tileset.json" },
            { name: "guarded", tileset: "cellar.tileset.json" },
          );
          await Bun.write(mapFile, `${JSON.stringify(map, null, 2)}\n`);

          const scene = await Bun.file(sceneFile).json();
          scene.entities["decor-a"] = {
            TileLayer: { index: 2, layer: "ground", map: "cellar.tilemap.json" },
            Transform2D: {},
          };
          scene.entities["decor-b"] = {
            TileLayer: { index: 2, layer: "ground", map: "cellar.tilemap.json" },
            Transform2D: {},
          };
          scene.entities["guarded-layer"] = {
            TileLayer: { index: 3, layer: "ground", map: "cellar.tilemap.json" },
            Transform2D: {},
          };
          scene.entities["guarded-child"] = {
            parent: "guarded-layer",
            Transform2D: {},
          };
          await Bun.write(sceneFile, `${JSON.stringify(scene, null, 2)}\n`);

          const prefab = {
            root: "prop",
            entities: {
              prop: { Transform2D: {} },
              "decor-p": {
                parent: "prop",
                TileLayer: { index: 2, layer: "ground", map: "cellar.tilemap.json" },
                Transform2D: {},
              },
            },
          };
          await Bun.write(prefabFile, `${JSON.stringify(prefab, null, 2)}\n`);

          await copy.start();
          const { page } = copy;
          // Save once so files are in canonical serialized form before snapshotting.
          await saveAll(page);
          const beforeMap = await Bun.file(mapFile).text();
          const beforeScene = await Bun.file(sceneFile).text();
          const beforePrefab = await Bun.file(prefabFile).text();

          await copy.scrollEntities("bottom");
          await page.click(copy.row("walls"));
          await page.waitFor({ css: `${below} [data-layer-entity="walls"]` });

          // 1. Entity with another component (walls has TileNavigation) -> blocked and named.
          await page.click({ role: "button", name: t.tilemap.layerMenu("walls"), within: below });
          await page.click({ role: "menuitem", name: t.tilemap.deleteLayer });
          await page.waitFor({ css: "[role=dialog]" });
          const wallsDialog = await page.evaluate(
            () => document.querySelector<HTMLElement>("[role=dialog]")?.innerText ?? "",
          );
          if (!wallsDialog.includes("walls")) {
            throw new Error(`blocker dialog did not name walls: ${wallsDialog}`);
          }
          const hasWallsDelete = await page.count({
            role: "button",
            name: t.tilemap.confirmDelete,
            within: "[role=dialog]",
          });
          expect("delete button on component-blocked dialog", String(hasWallsDelete), "0");
          await page.click({ role: "button", name: t.app.close, within: "[role=dialog]" });
          await page.waitUntilGone({ css: "[role=dialog]" });

          // 2. Entity with a child (guarded-layer has guarded-child) -> blocked and named.
          await page.click({
            role: "button",
            name: t.tilemap.layerMenu("guarded-layer"),
            within: below,
          });
          await page.click({ role: "menuitem", name: t.tilemap.deleteLayer });
          await page.waitFor({ css: "[role=dialog]" });
          const childDialog = await page.evaluate(
            () => document.querySelector<HTMLElement>("[role=dialog]")?.innerText ?? "",
          );
          if (!childDialog.includes("guarded-layer") || !childDialog.includes("guarded-child")) {
            throw new Error(`blocker dialog did not name guarded-layer/child: ${childDialog}`);
          }
          await page.click({ role: "button", name: t.app.close, within: "[role=dialog]" });
          await page.waitUntilGone({ css: "[role=dialog]" });

          // Nothing changed after refused deletions.
          await saveAll(page);
          expect("map unchanged after blocked deletes", await Bun.file(mapFile).text(), beforeMap);
          expect(
            "scene unchanged after blocked deletes",
            await Bun.file(sceneFile).text(),
            beforeScene,
          );

          // 3. Delete "decor" -> lists decor-a, decor-b and decor-p, deletes all, one undo restores byte for byte.
          await page.click({ role: "button", name: t.tilemap.layerMenu("decor-a"), within: below });
          await page.click({ role: "menuitem", name: t.tilemap.deleteLayer });
          await page.waitFor({ css: "[role=dialog]" });
          const confirmText = await page.evaluate(
            () => document.querySelector<HTMLElement>("[role=dialog]")?.innerText ?? "",
          );
          for (const name of ["decor-a", "decor-b", "decor-p"]) {
            if (!confirmText.includes(name)) {
              throw new Error(`confirm dialog missing "${name}": ${confirmText}`);
            }
          }
          await page.click({
            role: "button",
            name: t.tilemap.confirmDelete,
            within: "[role=dialog]",
          });
          await page.waitUntilGone({ css: "[role=dialog]" });
          await Bun.sleep(500);
          await saveAll(page);

          const afterMap = await Bun.file(mapFile).json();
          expect(
            "map layers after delete",
            afterMap.layers.map((l: { name: string }) => l.name).join(","),
            "floor,walls,guarded",
          );
          const afterScene = await Bun.file(sceneFile).json();
          if ("decor-a" in afterScene.entities || "decor-b" in afterScene.entities) {
            throw new Error("decor scene entities still present after delete");
          }
          expect(
            "guarded-layer shifted to index 2",
            String(afterScene.entities["guarded-layer"].TileLayer.index),
            "2",
          );
          const afterPrefab = await Bun.file(prefabFile).json();
          if ("decor-p" in afterPrefab.entities) {
            throw new Error("decor-p still in prefab after delete");
          }

          // One undo brings everything back byte for byte.
          await page.press("Meta+z");
          await Bun.sleep(600);
          await saveAll(page);
          expect("map after undo", await Bun.file(mapFile).text(), beforeMap);
          expect("scene after undo", await Bun.file(sceneFile).text(), beforeScene);
          expect("prefab after undo", await Bun.file(prefabFile).text(), beforePrefab);
        } finally {
          await copy.stop();
          copy.page[Symbol.dispose]();
        }
      },
    },
    {
      title:
        "sorting flips overlapping canvas pixels and restores on undo; generated maps offer no sort or delete in mapmaker",
      run: async () => {
        const copy = await TestEditor.open("mapmaker");
        try {
          const mapFile = copy.file("assets/crypt.tilemap.json");
          const sceneFile = copy.file("scenes/crypt.scene");
          const genMapFile = copy.file("assets/endless.tilemap.json");
          const mainFile = copy.file("src/main.ts");

          // Register a tiny generator in the temp copy's main.ts so the generated map renders cleanly.
          const mainSource = await Bun.file(mainFile).text();
          const withGenerator = mainSource.replace(
            "tilemapPlugin({ files: platform })",
            "tilemapPlugin({ files: platform, generators: { demo: { version: 1, options: () => ({}), create: () => () => undefined } } })",
          );
          if (withGenerator === mainSource) {
            throw new Error("could not add demo generator to temp mapmaker src/main.ts");
          }
          await Bun.write(mainFile, withGenerator);

          // Two overlapping solid-colour layers (red at index 0, green at index 1) over 32x24 cells.
          const filledRows = Array.from({ length: 24 }, () => "32*1:1,0");
          const cryptMap = {
            layers: [
              {
                chunks: { "0,0": filledRows },
                name: "red",
                tileset: "crypt.tileset.json",
                tint: "#ff2020",
              },
              {
                chunks: { "0,0": filledRows },
                name: "green",
                tileset: "crypt.tileset.json",
                tint: "#20ff40",
              },
            ],
          };
          await Bun.write(mapFile, `${JSON.stringify(cryptMap, null, 2)}\n`);

          const generatedMap = {
            generator: "demo",
            seed: 1,
            options: {},
            layers: [
              { name: "gen-floor", tileset: "crypt.tileset.json" },
              { name: "gen-walls", tileset: "crypt.tileset.json" },
            ],
          };
          await Bun.write(genMapFile, `${JSON.stringify(generatedMap, null, 2)}\n`);

          // Both overlapping layers start with equal zIndex (0): "top" (index 1) covers "bottom" (index 0).
          const scene = {
            entities: {
              camera: {
                Camera2D: { clearColor: "#17131f", viewHeight: 1700 },
                Transform2D: { x: 1024, y: 768 },
              },
              bottom: {
                TileLayer: { map: "crypt.tilemap.json", index: 0 },
                Transform2D: {},
              },
              top: {
                TileLayer: { map: "crypt.tilemap.json", index: 1 },
                Transform2D: {},
              },
              "gen-a": {
                TileLayer: { map: "endless.tilemap.json", index: 0 },
                Transform2D: {},
              },
              "gen-b": {
                TileLayer: { map: "endless.tilemap.json", index: 1 },
                Transform2D: {},
              },
            },
          };
          await Bun.write(sceneFile, `${JSON.stringify(scene, null, 2)}\n`);

          await copy.start();
          const { page } = copy;
          await copy.command("scenes/crypt");
          await Bun.sleep(600);
          // Save once so files are in canonical form before snapshotting.
          await saveAll(page);
          const beforeMap = await Bun.file(mapFile).text();
          const beforeScene = await Bun.file(sceneFile).text();

          await page.click(copy.row("top"));
          await page.waitFor({ css: `${below} [data-layer-entity="bottom"]` });
          await copy.zoom("Fit");
          await Bun.sleep(400);

          expect(
            "mapmaker layer list",
            (await layerListOrder(page)).join(","),
            "bottom,top,gen-a,gen-b",
          );

          // Generated map rows must not offer dragging, layer menus, context menus, or keyboard sort/delete.
          const genChecks = await page.evaluate((container) => {
            return ["gen-a", "gen-b"].map((id) => {
              const row = document.querySelector<HTMLElement>(
                `${container} [data-layer-entity="${id}"]`,
              );
              return {
                id,
                draggable: row?.getAttribute("draggable"),
                buttons: row?.querySelectorAll("button").length ?? 0,
              };
            });
          }, below);
          for (const check of genChecks) {
            expect(`${check.id} draggable`, String(check.draggable), "false");
            // Only the row select button exists, no menu trigger button.
            expect(`${check.id} button count`, String(check.buttons), "1");
          }
          await page.click(
            { css: `${below} [data-layer-entity="gen-a"] button` },
            { button: "right" },
          );
          await Bun.sleep(250);
          expect(
            "no context menu on generated layer",
            String(await page.count({ role: "menu" })),
            "0",
          );
          await page.click({ css: `${below} [data-layer-entity="gen-a"] button` });
          await page.press("Alt+ArrowDown");
          await page.press("Delete");
          await Bun.sleep(300);
          expect(
            "no delete dialog on generated layer",
            String(await page.count({ css: "[role=dialog]" })),
            "0",
          );
          expect(
            "generated layer list unchanged",
            (await layerListOrder(page)).join(","),
            "bottom,top,gen-a,gen-b",
          );

          // Re-select "top" so both normal layers are visible at full alpha (dim is off).
          await page.click({ css: `${below} [data-layer-entity="top"] button` });
          await Bun.sleep(400);

          // Before move: green ("top", index 1) covers red ("bottom", index 0).
          const beforePx = await readCanvasColors(copy);
          console.log(
            `  pixels before move: center=rgb(${beforePx.center.join(",")}) green=${beforePx.green} red=${beforePx.red}`,
          );
          if (beforePx.green < 5000 || beforePx.red > beforePx.green / 5) {
            throw new Error(
              `expected green to cover red before move, got green=${beforePx.green} red=${beforePx.red} center=${beforePx.center.join(",")}`,
            );
          }

          // Move "bottom" (red) below "top" (green) in the list -> red becomes index 1 and covers green.
          await page.click({ role: "button", name: t.tilemap.layerMenu("bottom"), within: below });
          await page.click({ role: "menuitem", name: new RegExp(`^${t.tilemap.moveDown}`) });
          await Bun.sleep(600);
          expect(
            "layer list after move in mapmaker",
            (await layerListOrder(page)).join(","),
            "top,bottom,gen-a,gen-b",
          );

          const afterPx = await readCanvasColors(copy);
          console.log(
            `  pixels after move:  center=rgb(${afterPx.center.join(",")}) green=${afterPx.green} red=${afterPx.red}`,
          );
          if (afterPx.red < 5000 || afterPx.green > afterPx.red / 5) {
            throw new Error(
              `expected red to cover green after move, got red=${afterPx.red} green=${afterPx.green} center=${afterPx.center.join(",")}`,
            );
          }

          // Undo -> green covers red again and files match before byte for byte.
          await page.press("Meta+z");
          await Bun.sleep(600);
          const undoPx = await readCanvasColors(copy);
          console.log(
            `  pixels after undo:  center=rgb(${undoPx.center.join(",")}) green=${undoPx.green} red=${undoPx.red}`,
          );
          if (undoPx.green < 5000 || undoPx.red > undoPx.green / 5) {
            throw new Error(
              `expected green to cover red after undo, got green=${undoPx.green} red=${undoPx.red} center=${undoPx.center.join(",")}`,
            );
          }
          await saveAll(page);
          expect("mapmaker map after undo", await Bun.file(mapFile).text(), beforeMap);
          expect("mapmaker scene after undo", await Bun.file(sceneFile).text(), beforeScene);
        } finally {
          await copy.stop();
          copy.page[Symbol.dispose]();
        }
      },
    },
  ];
}
