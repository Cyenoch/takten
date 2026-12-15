import { parseData } from "@takten/commands";
import { particleKind } from "@takten/particles/authoring";

import { TestEditor } from "../editor";
import { inspector, t, type Person, type Task } from "../person";

const STARTERS = [
  t.particles.templates.sparks,
  t.particles.templates.smoke,
  t.particles.templates.dust,
  t.particles.templates.fire,
  t.particles.templates.rain,
] as const;

/** Reads the live particle count shown in the effect preview HUD (`Particles N / M`). */
async function aliveCount(page: TestEditor["page"]): Promise<number> {
  return page.evaluate((label) => {
    const spans = [...document.querySelectorAll<HTMLElement>("span")];
    const match = spans
      .map((el) => el.innerText.replace(/\s+/g, " ").trim())
      .find((text) => new RegExp(`^${label}\\s+\\d+\\s*/\\s*\\d+$`).test(text));
    const count = match ? /\d+/.exec(match)?.[0] : undefined;
    return count === undefined ? 0 : Number(count);
  }, t.particles.alive);
}

/** Counts rendered pixels inside `[data-canvas]` matching a color predicate, via GPU screenshot. */
async function countCanvasPixels(copy: TestEditor, kind: "red" | "green"): Promise<number> {
  const shot = copy.file("live-check.png");
  await copy.page.screenshot(shot);
  const base64 = Buffer.from(await Bun.file(shot).arrayBuffer()).toString("base64");
  return copy.page.evaluate(
    async ({ url, wanted }) => {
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
      let hits = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i] ?? 0;
        const g = data[i + 1] ?? 0;
        const b = data[i + 2] ?? 0;
        if (wanted === "red" && r > 180 && g < 80 && b < 80) hits++;
        if (wanted === "green" && g > 180 && r < 80 && b < 110) hits++;
      }
      return hits;
    },
    { url: `data:image/png;base64,${base64}`, wanted: kind },
  );
}

/** Waits until the effect preview HUD reports live particles, or returns 0 on timeout. */
async function waitAlive(page: TestEditor["page"], timeoutMs = 2500): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = await aliveCount(page);
    if (count > 0) return count;
    await Bun.sleep(150);
  }
  return aliveCount(page);
}

/** Polls canvas pixels until `check` passes, or returns the last value on timeout. */
async function waitPixels(
  copy: TestEditor,
  kind: "red" | "green",
  check: (count: number) => boolean,
  timeoutMs = 4000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let last = 0;
  while (Date.now() < deadline) {
    last = await countCanvasPixels(copy, kind);
    if (check(last)) return last;
    await Bun.sleep(250);
  }
  return last;
}
/** Tasks for particle starter templates and live shared curve/gradient updates. */
export function tasks(person: Person): readonly Task[] {
  const { editor, page, click, key, type } = person;

  return [
    {
      title: "create every starter particle effect from palette and field, play and validate",
      run: async () => {
        // Create all 5 starters from the command palette and verify each plays.
        for (const title of STARTERS) {
          await editor.command(t.files.create(t.particles.title, title));
          await page.waitFor({ role: "img", name: t.particles.preview });
          const alive = await waitAlive(page);
          if (alive <= 0)
            throw new Error(`palette starter "${title}" had ${alive} alive particles`);
        }

        // Return to scene, select an emitter, and create starters from its effect field.
        await editor.command("scenes/cellar");
        await Bun.sleep(1000);
        await click(editor.row("lamp-1"));
        await key("ArrowRight");
        await click(editor.row("embers"));
        for (const title of [t.particles.templates.fire, t.particles.templates.rain]) {
          await click({
            css: "button, [role=combobox]",
            name: /^Particle effect/,
            within: inspector,
          });
          await type(`${t.files.new}: ${title}`);
          await key("Enter");
          await Bun.sleep(400);
          await click({ role: "button", name: /^Open particles\/effect/, within: inspector });
          await page.waitFor({ role: "img", name: t.particles.preview });
          const alive = await waitAlive(page);
          if (alive <= 0) throw new Error(`field starter "${title}" had ${alive} alive particles`);
          await editor.command("scenes/cellar");
          await Bun.sleep(800);
        }

        // Save and validate every created effect file against `particleKind`.
        await page.press("Meta+s");
        await Bun.sleep(900);
        const files = [
          ...new Bun.Glob("*.particle.json").scanSync(editor.file("assets/particles")),
        ];
        if (files.length < STARTERS.length + 2) {
          throw new Error(
            `expected at least ${STARTERS.length + 2} effect files, got ${files.length}`,
          );
        }
        for (const name of files) {
          const full = editor.file(`assets/particles/${name}`);
          const text = await Bun.file(full).text();
          parseData(particleKind, text, `assets/particles/${name}`);
        }
      },
    },
    {
      title: "changed shared curve and gradient update the open scene preview at once",
      run: async () => {
        const copy = await TestEditor.open("lampwright");
        try {
          const curveFile = copy.file("assets/live-scale.curve.json");
          const gradientFile = copy.file("assets/live-tint.gradient.json");
          const effectFile = copy.file("assets/live-shared.particle.json");
          const sceneFile = copy.file("scenes/cellar.scene");

          await Bun.write(
            curveFile,
            JSON.stringify([
              { t: 0, v: 1 },
              { t: 1, v: 1 },
            ]),
          );
          await Bun.write(gradientFile, JSON.stringify([{ t: 0, color: "#ff1010" }]));
          await Bun.write(
            effectFile,
            JSON.stringify({
              max: 24,
              lifetime: 1.5,
              rate: 20,
              prewarm: 1,
              speed: 0,
              scale: { min: 160, curve: "live-scale.curve.json" },
              color: "live-tint.gradient.json",
            }),
          );
          const scene = await Bun.file(sceneFile).json();
          scene.entities["live-fx"] = {
            ParticleEmitter: { effect: "live-shared.particle.json", layer: "fx" },
            Transform2D: { x: 1200, y: 760 },
          };
          await Bun.write(sceneFile, `${JSON.stringify(scene, null, 2)}\n`);

          await copy.start();
          const { page } = copy;
          await copy.scrollEntities("bottom");
          await page.click(copy.row("live-fx"));
          await copy.zoom("Fit");

          const redBefore = await waitPixels(copy, "red", (n) => n >= 400);
          const greenBefore = await countCanvasPixels(copy, "green");
          if (redBefore < 400) {
            throw new Error(`expected visible red particles in open scene, saw ${redBefore} px`);
          }
          if (greenBefore > redBefore / 2) {
            throw new Error(`unexpected green pixels before gradient change: ${greenBefore}`);
          }

          // Update the shared gradient on disk without reopening the scene.
          await Bun.write(gradientFile, JSON.stringify([{ t: 0, color: "#10ff30" }]));
          const greenAfterGrad = await waitPixels(copy, "green", (n) => n >= 400);
          const redAfterGrad = await countCanvasPixels(copy, "red");
          if (greenAfterGrad < 400 || redAfterGrad > greenAfterGrad / 2) {
            throw new Error(
              `gradient change not seen in open scene (green=${greenAfterGrad}, red=${redAfterGrad})`,
            );
          }

          // Update the shared curve on disk to 2.5x scale without reopening the scene.
          await Bun.write(
            curveFile,
            JSON.stringify([
              { t: 0, v: 2.5 },
              { t: 1, v: 2.5 },
            ]),
          );
          const greenAfterCurve = await waitPixels(copy, "green", (n) => n > greenAfterGrad * 2.5);
          if (greenAfterCurve <= greenAfterGrad * 2.5) {
            throw new Error(
              `curve scale change not seen in open scene (before=${greenAfterGrad}, after=${greenAfterCurve})`,
            );
          }
        } finally {
          await copy.stop();
          copy.page[Symbol.dispose]();
        }
      },
    },
  ];
}
