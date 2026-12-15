import { cpus, loadavg } from "node:os";
import { join } from "node:path";
import type { EntityId, World } from "@takten/ecs";
import type { ClipDoc } from "@takten/animation/documents";

import { TestEditor } from "../editor";
import type { Page } from "../page";
import { below, expect, inspector, PLAY, t, type Person, type Task } from "../person";

const words = t.animation;
const HERO = "prefabs/hero.prefab";
const TIMELINE = `${below} [role=application]`;

const equal = (what: string, is: unknown, wanted: unknown) =>
  expect(what, JSON.stringify(is), JSON.stringify(wanted));

const clipFile = (name: string) => `assets/${name}.clip.json`;
const times = (clip: ClipDoc, section: "tracks" | "events", id: string) =>
  Object.keys(clip[section]?.[id]?.keys ?? {})
    .map(Number)
    .sort((a, b) => a - b);

/** The time line, as somebody finds it. */
function timelineOf(lab: TestEditor) {
  const { page } = lab;
  /** Where a time is in a row, or in the ruler. */
  const spot = (row: string | null, seconds: number) =>
    page.evaluate(
      async ({ css, id, at }) => {
        const timeline = document.querySelector<HTMLElement>(css);
        const ruler = timeline?.querySelector("[data-ruler]");
        const scroller = timeline?.querySelector("[data-keys]")?.parentElement?.parentElement;
        if (!timeline || !ruler || !scroller) throw new Error("no time line");
        const find = () => timeline.querySelector(`[data-row="${CSS.escape(id ?? "")}"]`);
        // Only the rows that can be seen are there.
        scroller.scrollTop = find() ? scroller.scrollTop : 0;
        while (id !== null && !find()) {
          const before = scroller.scrollTop;
          scroller.scrollTop += 100;
          await new Promise((done) => setTimeout(done, 60));
          if (scroller.scrollTop === before && !find()) throw new Error(`no row ${id}`);
        }
        const element = id === null ? ruler : (find() as Element);
        element.scrollIntoView({ block: "nearest" });
        await new Promise((done) => setTimeout(done, 60));
        const { y, height } = element.getBoundingClientRect();
        const { start, scale } = timeline.dataset;
        const x = 12 + (at - Number(start)) * Number(scale);
        return { x: ruler.getBoundingClientRect().x + x, y: y + height / 2 };
      },
      { css: TIMELINE, id: row, at: seconds },
    );
  return {
    spot,
    async open(clip: string, file = "prefabs/hero", root = "hero"): Promise<void> {
      await lab.command(file);
      await Bun.sleep(800);
      await page.click(lab.row(root));
      await page.click({ role: "tab", name: words.title });
      await page.click({ role: "button", name: clip, within: below });
      await page.waitFor({ css: TIMELINE });
      await Bun.sleep(600);
    },
    /** Puts the keyboard there. */
    focus: () =>
      page.evaluate((css) => document.querySelector<HTMLElement>(css)?.focus(), TIMELINE),
    /** Seconds of the playhead. */
    async now(): Promise<number> {
      const text = await page.evaluate(
        (css) => document.querySelector<HTMLElement>(css)?.innerText ?? "",
        TIMELINE,
      );
      return Number(/([\d.]+) s · /.exec(text)?.[1]);
    },
    async seek(seconds: number): Promise<void> {
      await page.click(await spot(null, seconds));
      await Bun.sleep(300);
    },
    /** From one place to another with a key held, or until Escape. */
    async dragHolding(
      from: { readonly x: number; readonly y: number },
      to: { readonly x: number; readonly y: number },
      how: { readonly metaKey?: boolean; readonly escape?: boolean },
    ): Promise<void> {
      await page.evaluate(
        async ({ a, b, metaKey, escape }) => {
          const target = document.elementFromPoint(a.x, a.y);
          if (!target) throw new Error("nothing there");
          const send = (type: string, at: typeof a, buttons: number) =>
            target.dispatchEvent(
              new PointerEvent(type, {
                bubbles: true,
                cancelable: true,
                pointerId: 1,
                button: type === "pointermove" ? -1 : 0,
                buttons,
                clientX: at.x,
                clientY: at.y,
                metaKey,
              }),
            );
          const wait = () => new Promise((done) => setTimeout(done, 50));
          send("pointerdown", a, 1);
          await wait();
          for (let i = 1; i <= 5; i++) {
            send(
              "pointermove",
              { x: a.x + ((b.x - a.x) * i) / 5, y: a.y + ((b.y - a.y) * i) / 5 },
              1,
            );
            await wait();
          }
          const key = { key: "Escape", bubbles: true, cancelable: true };
          if (escape) document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", key));
          send("pointerup", b, 0);
        },
        { a: from, b: to, metaKey: how.metaKey ?? false, escape: how.escape ?? false },
      );
      await Bun.sleep(500);
    },
  };
}

const saveAll = async (page: Page) => {
  await page.press("Meta+s");
  await page.waitUntilGone({ css: "button", name: new RegExp(`^${t.app.unsaved}`) });
  await Bun.sleep(400);
};

/** The time line of the hero's clips, and what the game does with them. */
export function tasks(person: Person): readonly Task[] {
  const { editor, page, spent, click, key, input, fill, valueOf } = person;
  const line = timelineOf(editor);
  const read = async (name: string): Promise<ClipDoc> =>
    Bun.file(editor.file(clipFile(name))).json();
  const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    spent.drags++;
    await page.drag(from, to);
    await Bun.sleep(500);
  };
  const TURNS = "pole:Transform2D.rotation";

  return [
    {
      title: "turn the lantern at 0.15 s, move keys with a box, choose an easing, and play",
      run: async () => {
        const prefab = await Bun.file(editor.file(HERO)).text();
        await line.open("hero-strike");
        await drag(await line.spot(null, 0), await line.spot(null, 0.151));
        equal("the playhead", await line.now(), 0.15);

        await click(editor.row("pole"));
        expect("the pole in the pose", await valueOf("Rotation"), "131.42");
        await fill(input("Rotation"), "90");
        await saveAll(page);
        equal("keys", times(await read("hero-strike"), "tracks", TURNS), [0, 0.1, 0.15, 0.2, 0.32]);
        expect("the prefab", await Bun.file(editor.file(HERO)).text(), prefab);

        // By hand on the canvas, at another time.
        await line.seek(0.25);
        const x = await valueOf("Position X");
        const pole = await page.waitFor({ css: "[data-canvas] [role=application]" });
        await drag({ x: pole.x + 130, y: pole.y + 45 }, { x: pole.x + 170, y: pole.y + 45 });
        if ((await valueOf("Position X")) === x) throw new Error("the pole did not move");
        await saveAll(page);
        const moved = times(await read("hero-strike"), "tracks", "pole:Transform2D.x");
        equal("keys", moved, [0, 0.07, 0.25, 0.32]);
        expect("the prefab", await Bun.file(editor.file(HERO)).text(), prefab);

        // Three keys to the right, by two steps.
        const row = `tracks/${TURNS}`;
        const from = await line.spot(row, 0.1);
        const to = await line.spot(row, 0.2);
        await drag({ x: from.x - 16, y: from.y - 8 }, { x: to.x + 12, y: to.y + 8 });
        await page.waitFor({ role: "textbox", name: words.from, within: below });
        await drag(await line.spot(row, 0.15), await line.spot(row, 0.15 + 2 / 60));
        await click({
          css: "button, [role=combobox]",
          name: new RegExp(`^${words.ease}`),
          within: below,
        });
        await click({ role: "option", name: t.easing("backOut") });
        await saveAll(page);
        const clip = await read("hero-strike");
        equal("moved keys", times(clip, "tracks", TURNS), [0, 0.133333, 0.183333, 0.233333, 0.32]);
        const key2 = clip.tracks?.[TURNS]?.keys["0.183333"] as { ease?: string };
        expect("the easing", String(key2.ease), "backOut");

        // It goes round by itself, until the space bar is pressed again.
        await line.focus();
        await key(" ");
        const seen: number[] = [];
        for (let i = 0; i < 30; i++) {
          seen.push(await line.now());
          await Bun.sleep(40);
        }
        const isRound = seen.some((now, i) => now < (seen[i - 1] ?? 0));
        if (new Set(seen).size < 6 || !isRound) throw new Error(`it played ${seen.join(" ")}`);
        await key(" ");
        const stopped = await line.now();
        await Bun.sleep(200);
        equal("the stopped playhead", await line.now(), stopped);

        // The space bar belongs to what somebody types.
        await click({ css: `input[placeholder="${t.entities.search}"]` });
        await key(" ");
        equal("the playhead while somebody types", await line.now(), stopped);
        await page.press("Backspace");
      },
    },
    {
      title: "drag the event of the strike to another step, and strike",
      run: async () => {
        /** Runs the game, strikes once, and returns the step of the clip in which the lantern begins to hit. */
        const strike = async (): Promise<number> => {
          await editor.command("scenes/cellar");
          await Bun.sleep(800);
          await page.click(editor.row("hero"));
          await editor.focusCanvas();
          await key(PLAY);
          await page.waitFor({ role: "button", name: t.play.pause });
          await Bun.sleep(1200);
          await key("Enter");
          await Bun.sleep(700);
          await key(" ");
          await click({ role: "button", name: t.play.pause });
          const phase = () =>
            page.evaluate(() => {
              const field = document.querySelector<HTMLInputElement>('input[aria-label="strike"]');
              return Number(field?.value);
            });
          const until = async (keys: string, isThere: (phase: number) => boolean) => {
            for (let i = 0; i < 120; i++) {
              if (isThere(await phase())) return;
              await page.press(keys);
              await Bun.sleep(60);
            }
            throw new Error(`the strike is still in phase ${await phase()}`);
          };
          // Back to before it, and then step by step.
          await page.evaluate(() =>
            document.querySelector<HTMLElement>("input[type=range]")?.focus(),
          );
          await until("ArrowLeft", (now) => now !== 0);
          await until("ArrowLeft", (now) => now === 0);
          await until("F10", (now) => now === 2);
          // 0 in the step that shows the start of the clip, as in the time line.
          const shown = Number(await valueOf("Steps in this state"));
          await page.press(PLAY);
          await page.waitFor({ role: "button", name: /\d+%/, within: "[data-canvas]" });
          await Bun.sleep(400);
          return shown;
        };
        equal("the step of the event at 0.05 s", await strike(), 3);

        await line.open("hero-strike");
        const row = "events/hits";
        // The time line has no steps between steps without ⌘.
        spent.drags++;
        await line.dragHolding(await line.spot(row, 0.05), await line.spot(row, 0.06), {
          metaKey: true,
        });
        expect("the time of the event", await valueOf(words.time), "0.06");
        // 3.6 steps, so the later one.
        equal("the step of the event at 0.06 s", await strike(), 4);
      },
    },
    {
      title: "make a sequence of pictures of a sheet",
      run: async () => {
        await line.open("hero-idle");
        await click(editor.row("body"));
        await click({ role: "tab", name: t.assets.title });
        const sheet = await page.waitFor({
          css: "[role=treeitem], [role=option]",
          name: /cellar\.png/,
        });
        const at = await line.spot("part/body", 0.25);
        await drag(sheet, at);
        await fill(input(t.sheet.columns), "8");
        await fill(input(t.sheet.rows), "4");
        await fill(input(words.rate), "24");
        await saveAll(page);
        const { tracks, length } = await read("hero-idle");
        const keys = Object.entries(tracks?.["body:Sprite.texture"]?.keys ?? {})
          .map(([time, value]) => [Number(time), value] as const)
          .sort(([a], [b]) => a - b);
        equal("pictures", keys.length, 32);
        equal(
          "the second and the last",
          [keys[1], keys[31]],
          [
            [0.291667, "cellar.png#xywh=96,0,96,96"],
            [1.541667, "cellar.png#xywh=672,288,96,96"],
          ],
        );
        equal("the length", length, 1.6);
        await click({ role: "tab", name: t.entities.title });
      },
    },
    {
      title: "change a clip in twelve ways, open it again, and undo every one of them",
      run: async () => {
        const files = [clipFile("hero-strike"), HERO];
        const bytes = () => Promise.all(files.map((file) => Bun.file(editor.file(file)).text()));
        const before = await bytes();
        const hasChanges = () =>
          page.count({ css: "button", name: new RegExp(`^${t.app.unsaved}`) });
        await line.open("hero-strike");
        const rotation = "tracks/body:Transform2D.rotation";

        // Nothing is left of what ends with Escape.
        const side = () => page.waitFor({ css: "[data-side='1']" });
        const end = () => page.waitFor({ css: "[data-end]" });
        const escape = async (from: { x: number; y: number }, by = 60) =>
          line.dragHolding(from, { x: from.x + by, y: from.y }, { escape: true });
        await line.seek(0.1);
        await escape(await line.spot(null, 0.1));
        equal("the playhead after Escape", await line.now(), 0.1);
        await escape(await line.spot(rotation, 0.2));
        await page.click(await line.spot("part/body", 0.2));
        await page.press("Meta+a");
        await escape(await side());
        await escape(await end());
        equal("changes after Escape", await hasChanges(), 0);

        let steps = 0;
        const change = async (run: () => Promise<unknown>) => {
          await run();
          await Bun.sleep(500);
          steps++;
        };
        await page.press("Escape");
        await change(async () =>
          drag(await line.spot(rotation, 0.2), await line.spot(rotation, 0.25)),
        );
        await page.press("Meta+a");
        await change(async () => {
          const from = await side();
          await drag(from, { x: from.x + 90, y: from.y });
        });
        await change(async () => {
          const from = await end();
          await drag(from, { x: from.x + 40, y: from.y });
        });
        await page.click(await line.spot(rotation, 0));
        await change(() => page.press("Delete"));
        await page.press("Meta+a");
        await page.press("Meta+c");
        await line.seek(0.05);
        await line.focus();
        await change(() => page.press("Meta+v"));
        await change(() => page.press("Alt+ArrowLeft"));
        await page.click(await line.spot(rotation, 0.3));
        await change(() => page.press("k"));
        // On every track of the part at once.
        await change(async () => {
          const at = await line.spot("part/body", 0.1 + 1 / 60);
          await page.evaluate(({ x, y }) => {
            const how = { bubbles: true, clientX: x, clientY: y };
            document.elementFromPoint(x, y)?.dispatchEvent(new MouseEvent("dblclick", how));
          }, at);
        });
        await change(async () => {
          await page.click({ role: "button", name: words.addTrack });
          await page.type("strike.wav");
          await page.press("Enter");
        });
        await change(async () => {
          await page.click({
            css: "[role=combobox]",
            name: words.loop,
            within: below,
          });
          await page.click({ role: "option", name: words.loops.pingPong });
        });
        await page.click(editor.row("body"));
        await change(() => fill(input("Rotation"), "33"));
        await page.click(editor.row("shadow"));
        await change(() =>
          page.click({ css: "button", name: words.firstKey, within: inspector, nth: 1 }),
        );

        await saveAll(page);
        const saved = await bytes();
        if (saved.some((text, i) => text === before[i])) throw new Error("a file did not change");
        expect("loop", String((await read("hero-strike")).loop), "pingPong");
        await editor.load();
        await line.open("hero-strike");
        equal("the clip that is opened again", await bytes(), saved);

        for (let i = 0; i < steps; i++) {
          await page.press("Meta+z");
          await Bun.sleep(200);
        }
        await saveAll(page);
        (await bytes()).forEach((text, i) => expect(files[i] as string, text, before[i] as string));
      },
    },
    {
      title: "change keys of an imported clip, and what the import wrote stays",
      run: async () => {
        const lab = await TestEditor.open("lampwright");
        try {
          const path = lab.file(clipFile("hero-idle"));
          const drawn = { keys: { 0: "hero-body.png", 0.4: "flame.png" } };
          const turns = { keys: { 0: 0, 0.4: 0.1 } };
          const read = async (): Promise<ClipDoc> => Bun.file(path).json();
          const clip = {
            imported: { length: 1, tracks: { "body:Sprite.texture": "0123456789abcdef" } },
            length: 1,
            tracks: { "body:Sprite.texture": drawn, "body:Transform2D.rotation": turns },
          };
          await Bun.write(path, JSON.stringify(clip));
          await lab.start();
          const own = timelineOf(lab);
          await own.open("hero-idle");
          await lab.page.waitFor({ css: `[aria-label="${words.imported}"]`, within: below });
          // Both tracks, of which one is locked.
          await own.focus();
          await lab.page.press("Meta+a");
          await Bun.sleep(300);
          await lab.page.fill({ role: "textbox", name: words.value, within: below }, "20");
          await Bun.sleep(400);
          await own.focus();
          await lab.page.press("Alt+ArrowRight");
          await Bun.sleep(500);
          // The inspector shows beforehand that it can't be changed.
          await lab.page.click(lab.row("body"));
          await lab.page.waitFor({ css: 'output[aria-label="Texture"]', within: inspector });
          await saveAll(lab.page);
          const { tracks, length } = await read();
          equal("the imported track", tracks?.["body:Sprite.texture"], drawn);
          equal("the other one", tracks?.["body:Transform2D.rotation"]?.keys, {
            0.016667: 0.34906585,
            0.416667: 0.34906585,
          });
          equal("the length", length, 1);
          const { entities } = await Bun.file(lab.file(HERO)).json();
          expect("the prefab", entities.body.Sprite.texture, "hero-body.png");
        } finally {
          await lab.stop();
          lab.page[Symbol.dispose]();
        }
      },
    },
    {
      title:
        "an axis that an import wrote can't be changed, the other one can, also of a linked pair",
      run: async () => {
        const lab = await TestEditor.open("lampwright");
        try {
          const xs = { keys: { 0: 3, 0.4: 9 } };
          const heights = { keys: { 0: 1, 0.4: 1.5 } };
          const hash = "0123456789abcdef";
          const clip = {
            imported: {
              length: 1,
              tracks: { "body:Transform2D.x": hash, "body:Transform2D.scaleY": hash },
            },
            length: 1,
            tracks: { "body:Transform2D.x": xs, "body:Transform2D.scaleY": heights },
          };
          await Bun.write(lab.file(clipFile("hero-idle")), JSON.stringify(clip));
          const before = (await Bun.file(lab.file(HERO)).json()).entities.body.Transform2D;
          await lab.start();
          const { page } = lab;
          await timelineOf(lab).open("hero-idle");
          await page.click(lab.row("body"));
          await page.waitFor({ css: 'output[aria-label="Position X"]', within: inspector });
          const why = `[role=img][aria-label="${t.components.lockedAxis("Position X", words.importedField)}"]`;
          await page.waitFor({ css: why, within: inspector });
          await page.fill({ role: "textbox", name: "Position Y", within: inspector }, "5");
          // Linked, it would change the height too.
          await page.fill({ role: "textbox", name: "Scale X", within: inspector }, "2");
          await Bun.sleep(400);
          // Neither the move tool nor a drag on the canvas moves it.
          await lab.command("body");
          await Bun.sleep(500);
          const middle = await page.evaluate(() => {
            const rect = document.querySelector("[data-canvas]")?.getBoundingClientRect();
            if (!rect) throw new Error("no canvas");
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
          });
          for (const tool of ["w", "q"]) {
            await lab.focusCanvas();
            await page.press(tool);
            await page.drag(middle, { x: middle.x + 60, y: middle.y + 30 });
          }
          await Bun.sleep(400);
          const notices = await page.evaluate(
            (css) => document.querySelector<HTMLElement>(css)?.innerText ?? "",
            `[aria-label="${t.app.notices}"]`,
          );
          if (notices.includes(words.importedField)) throw new Error(`told: ${notices}`);
          await saveAll(page);
          const { tracks } = (await Bun.file(lab.file(clipFile("hero-idle"))).json()) as ClipDoc;
          equal("the imported track", tracks?.["body:Transform2D.x"], xs);
          equal("the imported height", tracks?.["body:Transform2D.scaleY"], heights);
          const after = (await Bun.file(lab.file(HERO)).json()).entities.body.Transform2D;
          equal("the prefab", after, { scaleX: 2, ...before, y: 5 });
        } finally {
          await lab.stop();
          lab.page[Symbol.dispose]();
        }
      },
    },
    {
      title: "leave the pose, and the world is like a fresh one",
      run: async () => {
        const lab = await openWithProbe();
        try {
          await lab.start();
          const own = timelineOf(lab);
          await lab.command("prefabs/hero");
          await Bun.sleep(1000);
          const fresh = await worldOf(lab.page);
          await own.open("hero-strike");
          await own.seek(0.15);
          const posed = await worldOf(lab.page);
          if (posed.hash === fresh.hash) throw new Error("the pose does not show");
          // Another clip, and back.
          await lab.page.click({ role: "button", name: "hero-fallen", within: below });
          await Bun.sleep(400);
          await own.seek(0.2);
          await lab.page.click({ role: "button", name: "hero-strike", within: below });
          await Bun.sleep(400);
          await own.seek(0.1);
          // A key changes the clip, but not the world without it.
          await lab.page.click(lab.row("pole"));
          // A number that is shown shorter is not written when the focus leaves it.
          const steps = await stepsOf(lab.page);
          await lab.page.click({ css: 'input[aria-label="Position Y"]', within: inspector });
          await lab.page.press("Tab");
          await Bun.sleep(300);
          equal("the steps after a focus", await stepsOf(lab.page), steps);
          await lab.page.fill({ role: "textbox", name: "Rotation" }, "10");
          await Bun.sleep(400);
          await own.focus();
          await lab.page.press(" ");
          await Bun.sleep(700);
          await lab.page.click({ role: "button", name: "hero-strike", within: below });
          await Bun.sleep(500);
          equal("the world after the clip was closed", await worldOf(lab.page), fresh);
          // And the same by going to another entity or panel.
          await own.open("hero-dash");
          await own.seek(0.1);
          await lab.page.click({ role: "tab", name: t.history.title });
          await Bun.sleep(500);
          equal("the world behind another panel", await worldOf(lab.page), fresh);
          // In a scene, where another entity can be selected that has no clips.
          await lab.command("scenes/cellar");
          await Bun.sleep(1000);
          const scene = await worldOf(lab.page);
          await own.open("hero-strike", "scenes/cellar");
          await own.seek(0.15);
          if ((await worldOf(lab.page)).hash === scene.hash)
            throw new Error("no pose in the scene");
          await lab.page.click(lab.row("barrel-1"));
          await Bun.sleep(500);
          equal("the world with another entity selected", await worldOf(lab.page), scene);
          await lab.command("prefabs/hero");
          await Bun.sleep(800);
          await lab.load();
          equal("the world of a page that is opened again", await worldOf(lab.page), fresh);
        } finally {
          await lab.stop();
          lab.page[Symbol.dispose]();
        }
      },
    },
    {
      title:
        "a clip with an unknown sprite sequence opens, shows the issue, and still plays and edits",
      run: async () => {
        const lab = await TestEditor.open("lampwright");
        try {
          const path = lab.file(clipFile("hero-idle"));
          const clip: ClipDoc = {
            length: 0.5,
            tracks: { "body:Transform2D.rotation": { keys: { 0: 0, 0.5: 1 } } },
            sprites: { body: { part: "body", keys: { 0: { sequence: "hero-run", fps: 12 } } } },
          };
          await Bun.write(path, JSON.stringify(clip));
          await lab.start();
          const { page } = lab;
          const own = timelineOf(lab);
          const expected = t.problems.reasons.noSequence("hero-run");
          await own.open("hero-idle");
          const notices = await page.evaluate(
            (css) => document.querySelector<HTMLElement>(css)?.innerText ?? "",
            `[aria-label="${t.app.notices}"]`,
          );
          if (notices.includes(t.error.INTERNAL)) throw new Error(`internal error: ${notices}`);
          // Shown next to the track in the timeline.
          await page.waitFor({ css: `[role=img][aria-label="${expected}"]`, within: below });
          // The rest of the clip still plays and edits.
          await own.seek(0.25);
          await page.click(lab.row("body"));
          expect(
            "the body rotates from the valid track",
            await page.evaluate(
              () =>
                document.querySelector<HTMLInputElement>('input[aria-label="Rotation"]')?.value ??
                "",
            ),
            "28.65",
          );
          await page.fill({ role: "textbox", name: "Rotation", within: inspector }, "45");
          await saveAll(page);
          equal(
            "keys after edit",
            times(await Bun.file(path).json(), "tracks", "body:Transform2D.rotation"),
            [0, 0.25, 0.5],
          );
          // Shown in Problems.
          await page.click({ role: "tab", name: new RegExp(`^${t.problems.title}`) });
          await page.waitFor({ css: "button", name: new RegExp(expected), within: below });
        } finally {
          await lab.stop();
          lab.page[Symbol.dispose]();
        }
      },
    },
    {
      title:
        "drag 200 of 2000 keys, the playhead of 100 tracks and that of the hero without a slow frame",
      run: async () => {
        // Its canvas would be drawn at the same time.
        await page.goto("about:blank");
        const lab = await openWithProbe();
        try {
          await writeCrowd(lab);
          await lab.start();
          const own = timelineOf(lab);
          await own.open("crowd", "prefabs/crowd", "crowd");
          const load = () => loadavg()[0]?.toFixed(0);
          const machine = `${cpus()[0]?.model}, ${cpus().length} cores`;
          const measure = async (what: "keys" | "playhead", name: string = what, most = 16) => {
            const { work, frame, count, moments } = await measureDrag(lab.page, what);
            const numbers = `${work.toFixed(1)} ms of work, ${frame.toFixed(1)} ms between frames`;
            console.log(`  ${name}: p95 of ${count} frames ${numbers}; ${machine}, load ${load()}`);
            if (moments < 10) throw new Error(`${name}: only ${moments} different moments`);
            if (work > most) throw new Error(`${name}: a frame takes ${work.toFixed(1)} ms at p95`);
          };
          await measure("keys");
          await measure("playhead");
          // The hero, with the fields of a part in the inspector that change at every moment.
          await own.open("hero-strike");
          await lab.page.click(lab.row("body"));
          await Bun.sleep(500);
          await measure("playhead", "playhead of the hero");
        } finally {
          await lab.stop();
          lab.page[Symbol.dispose]();
          await editor.load();
        }
      },
    },
  ];
}

/** Lampwright in a copy of the checkout whose page lets a task read the world. */
async function openWithProbe(): Promise<TestEditor> {
  const lab = await TestEditor.open("lampwright");
  const path = join(lab.root, "packages/tools/editor/src/plugins/animation/index.ts");
  const code = await Bun.file(path).text();
  const made = "const editing = new ClipEditing(editor);";
  if (!code.includes(made)) throw new Error(`no "${made}" in ${path}`);
  await Bun.write(path, code.replace(made, `${made}\n    Object.assign(globalThis, { editing });`));
  return lab;
}

interface TrackKey {
  readonly section: "tracks";
  readonly id: string;
  readonly time: number;
}

/** What tasks use of `ClipEditing`. */
type Probe = typeof globalThis & {
  readonly editing: {
    readonly doc: ClipDoc | null;
    readonly state: {
      readonly state: { readonly keys: readonly unknown[]; readonly time: number };
    };
    readonly editor: {
      readonly connection: { readonly state: { readonly history: readonly unknown[] } };
      readonly document: {
        readonly kind: string;
        readonly resolved?: { readonly entities: ReadonlyMap<string, unknown> };
      };
      readonly view: {
        readonly state: {
          readonly current: {
            readonly app: { readonly world: Pick<World, "inspect" | "stateHash"> };
            entity(id: string): EntityId | undefined;
          } | null;
        };
      };
    };
    select(keys: readonly TrackKey[]): void;
  };
};

const stepsOf = (page: Page) =>
  page.evaluate(() => (globalThis as Probe).editing.editor.connection.state.history.length);

/** Every field of every entity of the document, and a hash of all that the world keeps. */
const worldOf = (page: Page) =>
  page.evaluate(() => {
    const { editor } = (globalThis as Probe).editing;
    const view = editor.view.state.current;
    const open = editor.document;
    if (!view || !open.resolved) throw new Error("nothing is open");
    const { world } = view.app;
    const plain = (_: string, value: unknown) =>
      typeof value === "bigint"
        ? String(value)
        : ArrayBuffer.isView(value)
          ? [...(value as never)]
          : value;
    const entities = [...open.resolved.entities.keys()].map((id) => {
      const entity = view.entity(id);
      return [id, entity === undefined ? null : world.inspect(entity)] as const;
    });
    return { hash: world.stateHash(), entities: JSON.stringify(entities, plain) };
  });

/** 25 parts with four tracks of 20 keys each. */
async function writeCrowd(lab: TestEditor): Promise<void> {
  const parts = Array.from({ length: 25 }, (_, i) => `part-${String(i + 1).padStart(2, "0")}`);
  const fields = ["x", "y", "rotation", "scaleX"];
  const entities = Object.fromEntries(
    parts.map((id, i) => [
      id,
      {
        parent: "crowd",
        AnimationPart: { id },
        Sprite: { layer: "actors", texture: "puff.png" },
        Transform2D: { x: (i % 5) * 40, y: Math.floor(i / 5) * 40 },
      },
    ]),
  );
  const prefab = {
    root: "crowd",
    entities: {
      crowd: { AnimationPlayer: { clip: "crowd.clip.json" }, Transform2D: {} },
      ...entities,
    },
  };
  const tracks = Object.fromEntries(
    parts.flatMap((part, i) =>
      fields.map((field, n) => {
        const keys = Array.from({ length: 20 }, (_, k) => [k / 10, ((i + n + k) % 7) / 4 + 0.5]);
        return [`${part}:Transform2D.${field}`, { keys: Object.fromEntries(keys) }];
      }),
    ),
  );
  await Bun.write(lab.file("prefabs/crowd.prefab"), JSON.stringify(prefab));
  await Bun.write(lab.file("assets/crowd.clip.json"), JSON.stringify({ length: 2, tracks }));
}

/**
 * Moves the pointer once in every frame, for four seconds. The work is everything from the begin of a frame until it is
 * painted: React, both canvases, and the world with its pose. Both numbers are the 95th percentile.
 */
async function measureDrag(page: Page, what: "keys" | "playhead") {
  return page.evaluate(
    async ({ css, kind }) => {
      const { editing } = globalThis as Probe;
      const timeline = document.querySelector<HTMLElement>(css);
      const ruler = timeline?.querySelector<HTMLElement>("[data-ruler]");
      const grid = timeline?.querySelector<HTMLElement>("[data-keys]");
      const { doc } = editing;
      if (!timeline || !ruler || !grid || !doc) throw new Error("no time line");
      const { scale } = timeline.dataset;
      const left = ruler.getBoundingClientRect().left + 12;
      const tracks = Object.keys(doc.tracks ?? {});
      // In the first of its tracks, or in the ruler.
      const row = `[data-row="tracks/${CSS.escape(tracks[0] as string)}"]`;
      const place = kind === "keys" ? timeline.querySelector(row) : ruler;
      if (!place) throw new Error("no first row");
      const box = place.getBoundingClientRect();
      const y = box.y + box.height / 2;
      // At one second, or in the middle of a shorter clip.
      const x = left + Number(scale) * Math.min(1, (doc.length ?? 2) / 2);
      if (kind === "keys") {
        // Ten tracks with all of their keys.
        editing.select(
          tracks.slice(0, 10).flatMap((id) =>
            Object.keys(doc.tracks?.[id]?.keys ?? {}).map((time) => ({
              section: "tracks" as const,
              id,
              time: Number(time),
            })),
          ),
        );
        if (editing.state.state.keys.length !== 200) throw new Error("not 200 keys");
      }
      const target = kind === "keys" ? grid : ruler;
      const send = (type: string, clientX: number, buttons: number) =>
        target.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            button: type === "pointermove" ? -1 : 0,
            buttons,
            clientX,
            clientY: y,
          }),
        );
      const { port1, port2 } = new MessageChannel();
      port1.start();
      /** Does it in the next frame. Returns the begin of that frame, and when it has been painted. */
      const inFrame = (act: () => void) =>
        new Promise<readonly [number, number]>((done) => {
          requestAnimationFrame((begun) => {
            act();
            const end = () => done([begun, performance.now()]);
            port1.addEventListener("message", end, { once: true });
            port2.postMessage(null);
          });
        });
      let [before] = await inFrame(() => send("pointerdown", x, 1));
      const work: number[] = [];
      const frames: number[] = [];
      const firstKey = () => (editing.state.state.keys[0] as TrackKey | undefined)?.time ?? 0;
      const seen = new Set<number>();
      for (let i = 0; i < 240; i++) {
        const to = x + 150 * Math.sin(i / 15) + (i % 2);
        const [begun, painted] = await inFrame(() => send("pointermove", to, 1));
        work.push(painted - begun);
        frames.push(begun - before);
        before = begun;
        seen.add(kind === "keys" ? firstKey() : editing.state.state.time);
      }
      send("pointerup", x, 0);
      const p95 = (of: number[]) =>
        of.toSorted((a, b) => a - b)[Math.floor(of.length * 0.95)] as number;
      return { work: p95(work), frame: p95(frames), count: work.length, moments: seen.size };
    },
    { css: TIMELINE, kind: what },
  );
}
