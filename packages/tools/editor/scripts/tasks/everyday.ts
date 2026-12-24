import { below, expect, inspector, PLAY, t, type Person, type Task } from "../person";

/** Fifteen things that everybody does every day. */
export function tasks(person: Person): readonly Task[] {
  const { editor, page, spent, click, key, type, hold, input, fill, valueOf, textOf } = person;

  /** How many cells of the walls are not empty on disk. */
  async function paintedTiles(): Promise<number> {
    await Bun.sleep(500);
    await page.press("Meta+s");
    await page.waitUntilGone({ css: "header span, header div", name: /^Unsaved/ });
    const { layers } = await Bun.file(editor.file("assets/cellar.tilemap.json")).json();
    const rows = Object.values<string[]>(layers[1].chunks).flat();
    // Like `2*. 3*1:0,0 1:2,0`.
    return rows
      .flatMap((row) => row.split(" "))
      .filter((run) => run !== "" && !run.endsWith("."))
      .reduce((sum, run) => sum + Number(/^(\d+)\*/.exec(run)?.[1] ?? 1), 0);
  }

  return [
    {
      title: "move a barrel to x 600 and take it back",
      run: async () => {
        await click(editor.row("barrel-1"));
        const before = await valueOf("Position X");
        await fill(input("Position X"), "600");
        expect("x", await valueOf("Position X"), "600");
        await editor.focusCanvas();
        await key("Meta+z");
        expect("x after undo", await valueOf("Position X"), before);
      },
    },
    {
      title: "make the light of the hero larger and warmer",
      run: async () => {
        await click(editor.row("hero"));
        await click(input("Search properties…"));
        await type("Light");
        await fill(input("Range"), "600");
        await fill(input("Color hex"), "#ffb060");
        expect("range", await valueOf("Range"), "600");
        expect("colour", await valueOf("Color hex"), "#ffb060");
      },
    },
    {
      title: "add a lamp with blue light",
      run: async () => {
        await click({ role: "button", name: /^(New|Add)/ });
        await type("lamp");
        await key("Enter");
        await click({ role: "checkbox", name: "Enabled" });
        await fill(input("Color hex"), "#3060ff");
        expect("colour", await valueOf("Color hex"), "#3060ff");
      },
    },
    {
      title: "find and repair a missing picture in the other room",
      run: async () => {
        const file = Bun.file(editor.file("scenes/glasshouse.scene"));
        const scene = await file.json();
        const [part] = Object.values<Record<string, object>>(scene.entities["fern-1"].overrides);
        if (!part) throw new Error("fern-1 has no overrides");
        part["Sprite"] = { ...part["Sprite"], texture: "gone.png" };
        await file.write(`${JSON.stringify(scene, null, 2)}\n`);
        await Bun.sleep(1500);
        await click({ css: '[data-opens="problems"]' });
        await click({ role: "button", name: /gone\.png/, within: below });
        await Bun.sleep(800);
        await click({ css: "button, [role=combobox]", name: /^Texture/, within: inspector });
        await type("fern");
        await key("Enter");
        await Bun.sleep(800);
        const problems = await textOf(below);
        if (problems.includes("gone.png")) throw new Error(`still there: ${problems}`);
      },
    },
    {
      title: "play, walk, look at the position, stop",
      run: async () => {
        await click(editor.row("hero"));
        const before = await valueOf("Position X");
        await key(PLAY);
        await Bun.sleep(2500);
        await hold("d", 700);
        const now = await valueOf("Position X");
        if (Number(now) <= Number(before)) throw new Error(`x was ${before} and is ${now}`);
        await key(PLAY);
        await Bun.sleep(500);
        expect("x after the run", await valueOf("Position X"), before);
      },
    },
    {
      title: "set two barrels to 0.8 of their size",
      run: async () => {
        await click(editor.row("barrel-1"));
        await click(editor.row("barrel-2"), { held: ["Shift"] });
        await fill(input("Scale X"), "0.8");
        await click(editor.row("barrel-2"));
        expect("scale", `${await valueOf("Scale X")} ${await valueOf("Scale Y")}`, "0.8 0.8");
      },
    },
    {
      title: "paint a wall and run into it",
      run: async () => {
        await editor.scrollEntities("bottom");
        await click(editor.row("walls"));
        const tiles = await page.evaluate(
          (css) => document.querySelector(css)?.getBoundingClientRect().toJSON(),
          `${below} img`,
        );
        await click({ x: tiles.x + 16, y: tiles.y + 48 });
        spent.drags++;
        await page.drag({ x: 500, y: 500 }, { x: 500, y: 620 });
        const drawn = await paintedTiles();
        // Faster than the service answers.
        for (let i = 0; i < 8; i++) {
          spent.clicks++;
          await page.click({ x: 560 + 50 * i, y: 500 });
        }
        expect("tiles painted with fast clicks", `${(await paintedTiles()) - drawn}`, "8");
        for (let i = 0; i < 8; i++) await page.press("Meta+z");
        expect("tiles after undo", `${await paintedTiles()}`, `${drawn}`);
        await key(PLAY);
        await Bun.sleep(2500);
        await hold("d", 2500);
        await editor.scrollEntities("top");
        await page.click(editor.row("hero"));
        await Bun.sleep(300);
        const x = await valueOf("Position X");
        // The next wall that was there before is at 884.
        if (Number(x) > 800) throw new Error(`nothing stopped the hero before x ${x}`);
        await key(PLAY);
        await Bun.sleep(500);
      },
    },
    {
      title: "embers from yellow to red, seen in the room",
      run: async () => {
        await click(editor.row("lamp-1"));
        await key("ArrowRight");
        await click(editor.row("embers"));
        await click({ role: "button", name: /^Open embers/, within: inspector });
        await Bun.sleep(1000);
        await click({ css: '[aria-label^="Time 0, Color"]' });
        await fill({ ...input("Color hex"), nth: -1 }, "#ffe040");
        await click({ css: '[aria-label^="Time 1, Color"]' });
        await fill({ ...input("Color hex"), nth: -1 }, "#ff2010");
        const stops = await page.evaluate(() =>
          [...document.querySelectorAll('[aria-label^="Time "][aria-label*="Color"]')]
            .map((stop) => stop.getAttribute("aria-label"))
            .join(),
        );
        if (!/#ffe040.*#ff2010/.test(stops)) throw new Error(`the colours are ${stops}`);
        await key("Meta+k");
        await type("scenes/cellar");
        await key("Enter");
        await Bun.sleep(1000);
        const selected = await textOf("[role=treeitem][aria-selected=true]");
        expect("the selection", selected, "embers");
      },
    },
    {
      title: "a layout of one's own, and back",
      run: async () => {
        const sideOf = () =>
          page.evaluate(
            () =>
              document
                .querySelector('[aria-label="Inspector: Panel Menu"]')
                ?.closest<HTMLElement>("[data-region]")?.dataset["region"] ?? "",
          );
        const pick = async (layout: string) => {
          await click({ role: "button", name: /^Layout/ });
          await click({ css: "[role^=menuitem]", name: layout });
        };
        await click({ role: "button", name: "Inspector: Panel Menu" });
        await click({ css: "[role^=menuitem]", name: "Move Left" });
        await pick("Save as New Layout");
        await type("mine");
        await key("Enter");
        await pick("Default");
        expect("the side in the default layout", await sideOf(), "right");
        await pick("mine");
        expect("the side in the own layout", await sideOf(), "left");
        await pick("Default");
      },
    },
    {
      title: "take back an older step",
      after: "make the light of the hero larger and warmer",
      run: async () => {
        const step = { css: "li", name: /Range/, within: below };
        await click({ css: '[data-opens="history"], [role=tab]', name: "History" });
        await click(step, { button: "right" });
        await click({ role: "menuitem", name: /Undo This Step/ });
        await editor.scrollEntities("top");
        await page.click(editor.row("hero"));
        const range = await valueOf("Range");
        if (range === "600") throw new Error("the step is still there");
      },
    },
    {
      title: "find, move and take back with the keyboard",
      run: async () => {
        await key("Meta+k");
        await type("barrel-3");
        await key("Enter");
        await key("Meta+k");
        await type("Inspector");
        await key("Enter");
        await type("Position");
        const focused = () =>
          page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
        for (let i = 0; (await focused()) !== "Position X"; i++) {
          if (i === 12) throw new Error("the field is too far away");
          await key("Tab");
        }
        const before = await valueOf("Position X");
        await key("Meta+a");
        await type("600");
        await key("Enter");
        expect("x", await valueOf("Position X"), "600");
        await key("Escape");
        await key("Meta+z");
        expect("x after undo", await valueOf("Position X"), before);
      },
    },
    {
      title: "try three values for the health of the moths while playing, and keep the last",
      run: async () => {
        await click(editor.row("moth-1"));
        await key(PLAY);
        await Bun.sleep(2500);
        await click(input("Search properties…"));
        await type("vital");
        for (const value of ["9", "4", "6"]) {
          await fill(input("hp"), value);
          await fill(input("max"), value);
          expect("hp in the game", await valueOf("hp"), value);
        }
        await key(PLAY);
        await page.waitFor({ css: "[role=dialog]" });
        await click({
          css: "[role=dialog] button, [role=dialog] [role=combobox]",
          name: /Write to/,
        });
        await click({ role: "option", name: /Prefab/ });
        await click({ role: "button", name: /^Keep/ });
        await page.waitUntilGone({ css: "[role=dialog]" });
        await Bun.sleep(500);
        await editor.command("moth-3");
        expect(
          "hp and max of another moth",
          `${await valueOf("hp")} ${await valueOf("max")}`,
          "6 6",
        );
      },
    },
    {
      title: "keep a part of both sides of a conflict",
      run: async () => {
        await click(editor.row("barrel-2"));
        await fill(input("Position X"), "700");
        await fill(input("Position Y"), "500");
        await fill(input("Bounciness"), "0.5");
        const file = Bun.file(editor.file("scenes/cellar.scene"));
        const scene = await file.json();
        Object.assign(scene.entities["barrel-2"].overrides.barrel.Transform2D, { x: 800, y: 600 });
        scene.entities["barrel-4"].overrides.barrel.Transform2D.x = 650;
        await file.write(`${JSON.stringify(scene, null, 2)}\n`);
        await Bun.sleep(1500);
        await click({ role: "button", name: "File Conflict", within: "header" });
        await click({ role: "button", name: /Position X: Use Disk/, within: below });
        await click({ role: "button", name: /Position Y: Use Editor/, within: below });
        const values = [
          await valueOf("Position X"),
          await valueOf("Position Y"),
          await valueOf("Bounciness"),
        ];
        expect("the barrel", values.join(" "), "800 500 0.5");
        await key("Meta+s");
        await Bun.sleep(800);
        const saved = (await file.json()).entities;
        const { barrel } = saved["barrel-2"].overrides;
        const other = saved["barrel-4"].overrides.barrel.Transform2D.x;
        expect(
          "what is on disk",
          [barrel.Transform2D.x, barrel.Transform2D.y, barrel.Collider2D.restitution, other].join(
            " ",
          ),
          "800 500 0.5 650",
        );
      },
    },
    {
      title: "dark and roomy",
      run: async () => {
        await click({ role: "button", name: "Appearance" });
        await click({ css: "button, [role=radio], [role^=menuitem]", name: "Dark" });
        await click({ css: "button, [role=radio], [role^=menuitem]", name: "Roomy" });
        const look = await page.evaluate(() => localStorage.getItem("takten-editor.look"));
        expect("the look", look ?? "", '{"scheme":"dark","density":"roomy"}');
      },
    },
    {
      title: "take back a change that was saved, after a reload",
      run: async () => {
        await click(editor.row("barrel-1"));
        const before = await valueOf("Position X");
        await fill(input("Position X"), "610");
        await key("Escape");
        await key("Meta+s");
        await page.reload();
        await page.waitFor({ role: "treeitem" });
        await Bun.sleep(3000);
        await key("Meta+z");
        const said = await textOf(`[aria-label="${t.app.notices}"]`);
        if (!said.includes(t.history.undoneNow(true)) || !/barrel-1.*Position X.*610/.test(said)) {
          throw new Error(`it only says "${said}"`);
        }
        await page.click(editor.row("barrel-1"));
        expect("x", await valueOf("Position X"), before);
      },
    },
  ];
}
