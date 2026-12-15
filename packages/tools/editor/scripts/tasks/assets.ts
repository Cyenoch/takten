import { copyFileSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { parseJsonc } from "@takten/tools-host";

import { formatOwnedFile, ownedActionLabel } from "../../src/client/messages/assets";
import { expect, inspector, PLAY, t, type Person, type Task } from "../person";

const LIST = `[role=listbox][aria-label="${t.assets.list}"]`;
const DETAILS = "[data-region] section[aria-label]";
const CELLAR = "scenes/cellar.scene";
/** Pictures of any project, and sizes that they have in games. */
const PICTURES = ["barrel", "cellar", "fern", "gate", "glasshouse", "hero-body", "ring", "spark"];

/** A map of Tiled with one tile of `image`. */
const tiledMap = (image: string) => ({
  type: "map",
  orientation: "orthogonal",
  width: 1,
  height: 1,
  tilewidth: 16,
  tileheight: 16,
  tilesets: [
    { firstgid: 1, name: "t", image, tilewidth: 16, tileheight: 16, columns: 1, tilecount: 1 },
  ],
  layers: [{ type: "tilelayer", name: "ground", width: 1, height: 1, data: [1] }],
});

/** Finding, placing, renaming, deleting and adding files. */
export function tasks(person: Person): readonly Task[] {
  const { editor, page, spent, click, key, type, input, textOf } = person;

  const item = (file: string) => ({ css: `${LIST} [role=option][title="${file}"]` });
  const button = (name: string) => ({ role: "button", name, within: DETAILS });
  const notices = () => textOf(`[aria-label="${t.app.notices}"]`);

  async function find(name: string): Promise<void> {
    await click({ role: "tab", name: t.assets.title });
    await click(input(t.assets.search));
    await page.press("Meta+a");
    await type(name);
  }
  async function dragTo(file: string, to: { readonly x: number; readonly y: number }) {
    spent.drags++;
    await page.drag(await page.waitFor(item(file)), to);
    await Bun.sleep(1000);
  }
  async function until(what: string, isSo: () => boolean | Promise<boolean>): Promise<void> {
    const end = Date.now() + 10_000;
    while (!(await isSo())) {
      if (Date.now() > end) throw new Error(`${what}, ten seconds later still not`);
      await Bun.sleep(100);
    }
  }
  const isThere = (file: string) => existsSync(editor.file(file));
  const sceneOf = (file: string) => Bun.file(editor.file(file)).text();
  /** What the scene names on disk, which takes a save. */
  async function saved(file = CELLAR): Promise<string> {
    await page.press("Meta+s");
    await Bun.sleep(900);
    return sceneOf(file);
  }
  /** Like a drag from the Finder, which a page cannot begin. */
  async function dropFiles(css: string, names: readonly string[]): Promise<void> {
    spent.drags++;
    const bytes = Buffer.from(
      await Bun.file(editor.file("assets/barrel.png")).arrayBuffer(),
    ).toString("base64");
    await page.evaluate(
      (selector, files, content) => {
        const target = document.querySelector(selector);
        if (!target) throw new Error(`no ${selector}`);
        const dataTransfer = new DataTransfer();
        const data = Uint8Array.from(atob(content), (letter) => letter.charCodeAt(0));
        for (const name of files) {
          dataTransfer.items.add(new File([data], name, { type: "image/png" }));
        }
        const { x, y, width, height } = target.getBoundingClientRect();
        const at = { clientX: x + width / 2, clientY: y + height / 2 };
        for (const event of ["dragenter", "dragover", "drop"]) {
          const init = { bubbles: true, cancelable: true, dataTransfer, ...at };
          target.dispatchEvent(new DragEvent(event, init));
        }
      },
      css,
      names,
      bytes,
    );
  }

  return [
    {
      title: "find the barrel and drag it into the room",
      run: async () => {
        await find("barrel");
        await dragTo("assets/barrel.png", { x: 700, y: 420 });
        const named = await textOf("[role=treeitem][aria-selected=true]");
        await page.click({ role: "tab", name: t.entities.title });
        await Bun.sleep(400);
        expect(
          "what is selected",
          named || (await textOf("[role=treeitem][aria-selected=true]")),
          "barrel",
        );
        if (!(await saved()).includes('"barrel.png"'))
          throw new Error("the scene does not name it");
      },
    },
    {
      title: "drag a sound into the room, and another one to its field",
      run: async () => {
        await find("gate");
        await dragTo("assets/gate.wav", { x: 640, y: 420 });
        await find("dash");
        const field = { css: "button, [role=combobox]", name: /gate/, within: inspector };
        await dragTo("assets/dash.wav", await page.waitFor(field));
        const scene = await saved();
        if (!scene.includes('"dash.wav"') || scene.includes('"gate.wav"')) {
          throw new Error("the scene does not name the second sound");
        }
      },
    },
    {
      title: "rename a picture that a prefab and code name",
      run: async () => {
        await find("lamp-cold");
        await click(item("assets/lamp-cold.png"));
        await key("F2");
        await type("lamp-off");
        await key("Enter");
        await until("the file has the new name", () => isThere("assets/lamp-off.png"));
        if (isThere("assets/lamp-cold.png")) throw new Error("the old file is still there");
        const prefab = await saved("prefabs/lamp.prefab");
        if (!prefab.includes('"lamp-off.png"') || prefab.includes("lamp-cold")) {
          throw new Error("the prefab still has the old name");
        }
        await page.waitFor({ role: "button", name: /^src\/rooms\.ts:\d+$/, within: DETAILS });
        const details = await textOf(DETAILS);
        if (!details.includes(t.assets.oldName("assets/lamp-cold.png"))) {
          throw new Error(`the lines of code are not called old: ${details}`);
        }
        await key("Meta+z");
        await until("undo brings the old name", () => isThere("assets/lamp-cold.png"));
        expect(
          "the prefab after undo",
          `${(await sceneOf("prefabs/lamp.prefab")).includes('"lamp-cold.png"')}`,
          "true",
        );
      },
    },
    {
      title: "try to delete a picture that is used, and go to where",
      run: async () => {
        await find("shadow");
        await click(item("assets/shadow.png"));
        const places = { css: "button", name: /^prefabs\/\w+ · /, within: DETAILS };
        await page.waitFor(places);
        expect("places", `${await page.count(places)}`, "3");
        await key("Delete");
        if (!isThere("assets/shadow.png")) throw new Error("it is gone");
        const all = [/^prefabs\/snuffer/, /^prefabs\/moth/, /^prefabs\/hero/];
        for (const name of all) {
          await find("shadow");
          await click(item("assets/shadow.png"));
          await click({ ...places, name });
          await page.waitFor({ css: "button, [role=combobox]", name: /shadow/, within: inspector });
          const marked = await textOf(`${inspector} [data-found]`);
          if (!marked.includes("shadow.png")) throw new Error(`${name} leads to "${marked}"`);
        }
      },
    },
    {
      title: "delete a picture that nothing uses, and take that back",
      run: async () => {
        const file = editor.file("assets/old-barrel.png");
        copyFileSync(editor.file("assets/barrel.png"), file);
        const before = Bun.hash(await Bun.file(file).arrayBuffer());
        await Bun.sleep(1500);
        await find("old-barrel");
        await click(item("assets/old-barrel.png"));
        await key("Delete");
        await until("the file is gone", () => !existsSync(file));
        const said = t.assets.deleted("old-barrel.png");
        await until("a notice says so", async () => (await notices()).includes(said));
        await key("Meta+z");
        await until("the file is back", () => existsSync(file));
        const after = Bun.hash(await Bun.file(file).arrayBuffer());
        expect("its content", `${after}`, `${before}`);
        await page.waitFor(item("assets/old-barrel.png"));
      },
    },
    {
      title: "find, place, rename and delete with the keyboard alone",
      run: async () => {
        copyFileSync(editor.file("assets/fern.png"), editor.file("assets/bush.png"));
        await Bun.sleep(1500);
        const focused = () =>
          page.evaluate(() => (document.activeElement as HTMLElement).innerText);
        await key("Meta+k");
        await type(t.assets.title);
        await key("Enter");
        await page.press("Meta+a");
        await type("bush");
        await key("ArrowDown");
        await key("F2");
        await type("shrub");
        await key("Enter");
        await until("it has the new name", () => isThere("assets/shrub.png"));
        for (let i = 0; (await focused()) !== t.assets.place; i++) {
          if (i === 6) throw new Error("the button is too far away");
          await key("Tab");
        }
        await key("Enter");
        await Bun.sleep(1000);
        if (!(await saved()).includes('"shrub.png"')) throw new Error("the scene does not name it");
        await key("Meta+z");
        if ((await saved()).includes('"shrub.png"')) throw new Error("the scene still names it");
        await key("Meta+k");
        await type(t.assets.title);
        await key("Enter");
        await page.press("Meta+a");
        await type("shrub");
        await key("ArrowDown");
        await key("Delete");
        await until("the file is gone", () => !isThere("assets/shrub.png"));
        expect("clicks", `${spent.clicks}`, "0");
      },
    },
    {
      title: "drop three pictures from outside on the room, take all back and do it again",
      run: async () => {
        const names = ["torch.png", "火把.png", "barrel.png"];
        const files = ["assets/torch.png", "assets/火把.png", "assets/barrel-2.png"];
        const before = Bun.hash(await Bun.file(editor.file("assets/barrel.png")).arrayBuffer());
        const references = (scene: string) =>
          files.filter((file) => scene.includes(`"${file.slice("assets/".length)}"`)).length;

        await dropFiles("[data-canvas] [role=application]", names);
        await until("the files are there", () => files.every(isThere));
        await Bun.sleep(1500);
        expect("sprites", `${references(await saved())}`, "3");
        const now = Bun.hash(await Bun.file(editor.file("assets/barrel.png")).arrayBuffer());
        expect("the file that had the name already", `${now}`, `${before}`);

        // The sprites are one step, the files another one.
        await key("Meta+z");
        if (!files.every(isThere)) throw new Error("the first undo took the files too");
        // Whoever quits now has the scene on disk, which needs them.
        await key("Meta+z");
        const first = t.error.UNSAVED_FILE;
        await until("a notice asks to save", async () => (await notices()).includes(first));
        if (!files.every(isThere)) throw new Error("the scene on disk names files that are gone");
        await saved();
        await key("Meta+z");
        await until("the files are gone", () => !files.some(isThere));
        expect("sprites after undo", `${references(await saved())}`, "0");

        for (let i = 0; i < 2; i++) await key("Meta+Shift+z");
        await until("the files are back", () => files.every(isThere));
        expect("sprites after redo", `${references(await saved())}`, "3");
      },
    },
    {
      title: "drop a file from outside on the list",
      run: async () => {
        await click({ role: "tab", name: t.assets.title });
        await dropFiles(LIST, ["moss.png"]);
        await until("the file is there", () => isThere("assets/moss.png"));
        await page.waitFor({ css: `${DETAILS}[aria-label="moss.png"]` });
      },
    },
    {
      title: "delete a picture that only the running game shows, stop, and take that back",
      run: async () => {
        const file = "assets/old-gate.png";
        copyFileSync(editor.file("assets/gate.png"), editor.file(file));
        await Bun.sleep(1500);
        await editor.command("barrel-1");
        await key(PLAY);
        await page.waitFor({ role: "button", name: t.play.pause });
        await find("old-gate");
        const texture = (name: RegExp) => ({
          css: "button, [role=combobox]",
          name,
          within: inspector,
        });
        await dragTo(file, await page.waitFor(texture(/barrel\.png/)));
        await page.waitFor(texture(/old-gate\.png/));
        await click(item(file));
        await key("Delete");
        await until("the file is gone", () => !isThere(file));
        const hint = t.assets.undoHintPlaying;
        await until("a notice says how to undo it", async () => (await notices()).includes(hint));

        const steps = async () => Number(/\/ (\d+) steps/.exec(await textOf("header"))?.[1]);
        const before = await steps();
        await until("the game goes on", async () => (await steps()) > before);
        // That is a step of the game, which goes back to the picture from before.
        await key("Meta+z");
        await page.waitFor(texture(/barrel\.png/));
        await key("Meta+Shift+z");
        await page.waitFor(texture(/old-gate\.png/));

        // The scene names a file that is gone: it says so, and two steps back all is as before.
        await key(PLAY);
        await click({ role: "button", name: /^Keep/ });
        await page.waitUntilGone({ css: "[role=dialog]" });
        await page.waitFor({ css: "button, [role=tab]", name: /^Problems\s*1$/ });
        await key("Meta+z");
        await page.waitFor(texture(/barrel\.png/));
        await key("Meta+z");
        await until("the file is back", () => isThere(file));
        await page.waitFor(item(file));
      },
    },
    {
      title: "undo adding files that somebody has painted over or removed on disk",
      run: async () => {
        await click({ role: "tab", name: t.assets.title });
        for (const [name, code] of [
          ["painted.png", "FILE_CHANGED"],
          ["removed.png", "NOT_FOUND"],
        ] as const) {
          const file = `assets/${name}`;
          await dropFiles(LIST, [name]);
          await until("the file is there", () => isThere(file));
          if (code === "NOT_FOUND") rmSync(editor.file(file));
          else copyFileSync(editor.file("assets/gate.png"), editor.file(file));
          await key("Meta+z");
          await until("a notice says why not", async () => {
            const text = await notices();
            return text.includes(t.error[code]) && text.includes(file);
          });
          expect(`${file} is there`, `${isThere(file)}`, `${code === "FILE_CHANGED"}`);
          await editor.command(t.action.discardUndo);
        }
        const [now, painted] = await Promise.all(
          ["assets/painted.png", "assets/gate.png"].map((file) =>
            Bun.file(editor.file(file)).arrayBuffer(),
          ),
        );
        expect("what was painted", `${Bun.hash(now!)}`, `${Bun.hash(painted!)}`);
      },
    },
    {
      title: "scroll through 1000 pictures",
      run: async () => {
        mkdirSync(editor.file("assets/many"));
        for (let n = 0; n < 1000; n++) {
          const picture = editor.file(`assets/${PICTURES[n % PICTURES.length]}.png`);
          copyFileSync(picture, editor.file(`assets/many/${n}.png`));
        }
        await Bun.sleep(3000);
        await click({ role: "tab", name: t.assets.title });
        await click({ role: "button", name: "/ assets" });
        await click({ css: `${LIST} [role=option]`, name: "many" });
        await key("Enter");
        await page.waitFor(item("assets/many/0.png"));
        const { intervals, shown } = await page.evaluate(async (css) => {
          const list = document.querySelector<HTMLElement>(css);
          const canvas = document.querySelector<HTMLElement>("[data-canvas]");
          if (!list || !canvas) throw new Error(`no ${css}, or no canvas`);
          // Without a GPU the canvas alone takes two frames, also when nobody scrolls.
          canvas.style.display = "none";
          const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
          const result = { intervals: [] as number[], shown: 0 };
          await frame();
          let last = await frame();
          for (const speed of [200, -200, 30]) {
            for (let before = -1; list.scrollTop !== before && result.intervals.length < 2000;) {
              before = list.scrollTop;
              list.scrollTop += speed;
              const now = await frame();
              result.intervals.push(now - last);
              result.shown = Math.max(result.shown, list.querySelectorAll("[role=option]").length);
              last = now;
            }
          }
          canvas.style.display = "";
          return result;
        }, LIST);
        const dropped = intervals.reduce(
          (sum, interval) => sum + Math.max(0, Math.round((interval * 60) / 1000) - 1),
          0,
        );
        console.log(
          [
            `${intervals.length} frames, ${dropped} of 60 per second dropped`,
            `longest ${Math.max(...intervals).toFixed(1)} ms`,
            `at most ${shown} of 1000 in the page`,
            `load ${loadavg()[0]?.toFixed(1)} on ${availableParallelism()} cores`,
          ].join(", "),
        );
        if (dropped > intervals.length / 100) throw new Error(`${dropped} dropped frames`);
      },
    },
    {
      title: "files that an import needs keep their name, and it says why",
      run: async () => {
        const settings = Bun.file(editor.file("takten.json"));
        const original = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
          await settings.bytes(),
        );
        const media = editor.file("node_modules/@takten/media");
        try {
          await editor.stop();
          const config = parseJsonc(original) as { plugins: { use: string; config: unknown }[] };
          config.plugins.push({ use: "@takten/media/maps", config: { from: "maps" } });
          await settings.write(JSON.stringify(config));
          if (!existsSync(media)) symlinkSync("../../../../packages/tools/media", media);
          const map = JSON.stringify(tiledMap("../assets/fern.png"));
          await Bun.write(editor.file("maps/cave.tmj"), map);
          await editor.start();
          for (const [file, info] of [
            ["assets/fern.png", { kind: "referenced-by-map", folder: "maps" }],
            [
              "assets/maps/cave.tilemap.json",
              { kind: "generated-from", source: "maps", tool: "maps" },
            ],
          ] as const) {
            const owner = formatOwnedFile(info);
            await find(file.slice(file.lastIndexOf("/") + 1));
            await click(item(file));
            await page.waitFor({ css: DETAILS, name: owner.label });
            const isOff = (name: string) =>
              page.evaluate(
                (css, text) =>
                  [...document.querySelectorAll<HTMLElement>(`${css} button`)].some(
                    (each) => each.ariaLabel === text && each.ariaDisabled === "true",
                  ),
                DETAILS,
                name,
              );
            expect(
              `${file}: rename is off`,
              `${await isOff(ownedActionLabel(t.assets.rename, owner.reason))}`,
              "true",
            );
            expect(
              `${file}: delete is off`,
              `${await isOff(ownedActionLabel(t.assets.delete, owner.reason))}`,
              "true",
            );
            await page.press("Delete");
            await until("a notice says why", async () => (await notices()).includes(owner.reason));
            if (!isThere(file)) throw new Error(`${file} is gone`);
          }
          await page.waitFor(button(t.assets.rename));
        } finally {
          await editor.stop();
          await settings.write(original);
          await editor.start();
        }
      },
    },
  ];
}
