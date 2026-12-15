import { TestEditor } from "../editor";
import { below, expect, PLAY, t, type Person, type Task } from "../person";

const PROBE_SYSTEM = "probe.spike";

/** Appended to the template project's `src/main.ts`: logs at steps 20, 40, 80 and busy-waits 20 ms every 100 steps. */
const PROBE_PLUGIN = `
import { gameLogger } from "@takten/log";

const probeLog = gameLogger("probe");

const probePlugin: Plugin = {
  name: "probe",
  build(b) {
    b.system("update", "${PROBE_SYSTEM}", (app) => () => {
      const step = app.stepIndex + 1;
      if (step === 20) probeLog.info("early mark");
      if (step === 40) probeLog.info("mid mark");
      if (step === 80) probeLog.info("later mark");
      if (step % 100 === 0) {
        probeLog.info("slow mark " + step);
        const until = performance.now() + 20;
        while (performance.now() < until) {
          // Fixed 20 ms busy wait every 100 steps for profiler verification.
        }
      }
    });
  },
};
`;

/** Finds the tallest drawn bar on the performance canvas and returns its page coordinates. */
function findTallestBar(): { readonly x: number; readonly y: number } {
  const wrap = document.querySelector<HTMLElement>("[data-frames-chart]");
  const canvas = wrap?.querySelector<HTMLCanvasElement>("canvas");
  if (!wrap || !canvas) throw new Error("no performance chart canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("no 2D context");
  const { width, height } = canvas;
  const { data } = ctx.getImageData(0, 0, width, height);
  // Find the column whose topmost opaque non-guide pixel sits closest to y = 0.
  let bestCol = -1;
  let bestRow = height;
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height - 2; y++) {
      const alpha = data[(y * width + x) * 4 + 3] ?? 0;
      if (alpha > 180) {
        // Ignore the 1 px dashed guide line: a real bar continues solidly downwards.
        const belowAlpha = data[((y + 3) * width + x) * 4 + 3] ?? 0;
        if (belowAlpha > 180) {
          if (y < bestRow) {
            bestRow = y;
            bestCol = x;
          }
          break;
        }
      }
    }
  }
  if (bestCol < 0) throw new Error("no bar drawn on the performance canvas");
  const rect = canvas.getBoundingClientRect();
  return {
    x: rect.left + ((bestCol + 0.5) / width) * rect.width,
    y: rect.top + ((bestRow + 4) / height) * rect.height,
  };
}

/** Parses `step / end steps` from the top play bar. */
async function readStep(
  page: TestEditor["page"],
): Promise<{ readonly step: number; readonly end: number }> {
  const text = await page.evaluate(
    () =>
      [...document.querySelectorAll<HTMLElement>("header span")]
        .map((el) => el.innerText.trim())
        .find((s) => /^\d+\s*\/\s*\d+\s*steps$/.test(s)) ?? "",
  );
  const match = /^(\d+)\s*\/\s*(\d+)\s*steps$/.exec(text);
  if (!match) throw new Error(`no step counter in header (saw "${text}")`);
  return { step: Number(match[1]), end: Number(match[2]) };
}

/** Tasks for the performance panel, display menu, and console step jump. */
export function tasks(person: Person): readonly Task[] {
  const { page, click, key, textOf } = person;

  return [
    {
      title: "switch on colliders in the display menu and open performance while playing",
      run: async () => {
        await key(PLAY);
        await page.waitFor({ role: "button", name: t.play.pause });
        await Bun.sleep(1500);

        // Open the display menu over the running game and enable the collider layer.
        await click({ role: "button", name: t.play.display, within: "[data-canvas]" });
        const colliders = { role: "checkbox", name: t.play.layers["physics"] };
        await click(colliders);
        const checked = await page.evaluate(
          (label) =>
            document
              .querySelector(`[role=checkbox][aria-label="${label}"]`)
              ?.getAttribute("aria-checked"),
          t.play.layers["physics"] ?? "Physics",
        );
        expect("colliders checkbox", checked ?? "", "true");
        await key("Escape");

        // Open the performance panel and check bars, summary totals and systems table.
        await click({
          css: '[data-opens="performance"], [role=tab]',
          name: t.performance.title,
        });
        await page.waitFor({ css: "[data-frames-chart]" });
        await Bun.sleep(400);
        const summary = await textOf(below);
        for (const label of [
          t.performance.frame,
          t.performance.cpu,
          t.performance.draws,
          t.performance.textureMemory,
          t.performance.entities,
        ]) {
          if (!summary.includes(label)) throw new Error(`missing "${label}" in ${summary}`);
        }
        const rows = await page.evaluate(
          () => document.querySelectorAll('[data-region="bottom"] tbody tr').length,
        );
        if (rows < 3) throw new Error(`expected system rows, saw ${rows}`);

        await key(PLAY);
        await page.waitFor({ role: "button", name: /\d+%/, within: "[data-canvas]" });
      },
    },
    {
      title: "click a 20 ms spike bar and jump from console log steps",
      run: async () => {
        const probe = await TestEditor.open("perf-spike");
        try {
          probe.create();
          const templateMain = await Bun.file(probe.file("src/main.ts")).text();
          const patchedMain = templateMain
            .replace(
              "maxEntities: 1024,",
              "maxEntities: 1024, deterministic: true, rollback: true,",
            )
            .replace(".use(playerPlugin);", ".use(playerPlugin).use(probePlugin);")
            .concat(PROBE_PLUGIN);
          await Bun.write(probe.file("src/main.ts"), patchedMain);
          await probe.start();
          const { page: p } = probe;

          // Run with the performance panel closed so background recording is verified too.
          await p.press(PLAY);
          await p.waitFor({ role: "button", name: t.play.pause });
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            const { end } = await readStep(p);
            if (end >= 130) break;
            await Bun.sleep(200);
          }

          // Open performance panel, hover the chart to hold the bars steady, and click the tallest spike bar.
          await p.click({
            css: '[data-opens="performance"], [role=tab]',
            name: t.performance.title,
          });
          const chart = await p.waitFor({ css: "[data-frames-chart]" });
          await Bun.sleep(400);
          await p.move(chart);
          await Bun.sleep(50);
          const bar = await p.evaluate(findTallestBar);
          await p.click(bar);
          await Bun.sleep(400);

          const headerStatus = await p.evaluate(
            () =>
              document.querySelector<HTMLElement>("header [role=status]")?.innerText.trim() ?? "",
          );
          // Pause status is in header; check the pause state explicitly.
          const paused = await p.evaluate(() =>
            [...document.querySelectorAll<HTMLElement>("header [role=status]")]
              .map((el) => el.innerText.trim())
              .some((s) => s === "Paused"),
          );
          if (!paused)
            throw new Error(`game did not pause after clicking bar (status "${headerStatus}")`);

          const atSpike = await readStep(p);
          const selectedStep = await p.evaluate(
            () =>
              document.querySelector<HTMLElement>("[data-frames-chart]")?.dataset["selectedStep"] ??
              "",
          );
          expect("header matches selected bar step", String(atSpike.step), selectedStep);
          // A frame may run several steps (e.g. 200 & 201) and jumps to its last step.
          const summaryText = await p.evaluate(
            () => document.querySelector<HTMLElement>('[data-region="bottom"]')?.innerText ?? "",
          );
          const stepsInFrame = Number(/\((\d+)\s*steps\)/.exec(summaryText)?.[1] ?? "1");
          const coversSpike = Array.from({ length: stepsInFrame }, (_, i) => atSpike.step - i).some(
            (s) => s > 0 && s % 100 === 0,
          );
          if (!coversSpike) {
            throw new Error(
              `expected frame covering a multiple of 100, stopped at step ${atSpike.step} (${stepsInFrame} steps)`,
            );
          }
          const firstRow = await p.evaluate(() => {
            const row = document.querySelector<HTMLTableRowElement>(
              '[data-region="bottom"] tbody tr',
            );
            return row
              ? [...row.cells].map((cell) => cell.innerText.replace(/\s+/g, " ").trim())
              : [];
          });
          if (!firstRow[0]?.includes(PROBE_SYSTEM)) {
            throw new Error(`expected "${PROBE_SYSTEM}" first, saw ${JSON.stringify(firstRow)}`);
          }
          const spikeMs = Number.parseFloat(firstRow[1] ?? "0");
          const usualMs = Number.parseFloat(firstRow[2] ?? "0");
          if (!(spikeMs >= 18) || !(usualMs < spikeMs / 2)) {
            throw new Error(`unexpected timings for ${PROBE_SYSTEM}: ${JSON.stringify(firstRow)}`);
          }

          // Keyboard navigation on the chart moves one frame back and forth.
          await p.press("ArrowLeft");
          await Bun.sleep(250);
          const prev = await readStep(p);
          if (prev.step >= atSpike.step) {
            throw new Error(`ArrowLeft did not move earlier (${prev.step} vs ${atSpike.step})`);
          }
          await p.press("ArrowRight");
          await Bun.sleep(250);
          expect(
            "ArrowRight back to spike",
            String((await readStep(p)).step),
            String(atSpike.step),
          );

          // Switch to console: jump from log entries to their steps.
          await p.click({
            css: '[data-opens="console"], [role=tab]',
            name: new RegExp(`^${t.console.title}`),
          });
          const slow = { role: "button", name: t.console.jumpToStep(100), within: below };
          await p.waitFor(slow);
          await p.click(slow);
          await Bun.sleep(300);
          expect("step after clicking log 100", String((await readStep(p)).step), "100");
          await p.click({
            css: '[data-opens="performance"], [role=tab]',
            name: t.performance.title,
          });
          await p.waitFor({ css: "[data-frames-chart]" });
          await Bun.sleep(300);
          const slowest = await p.evaluate(
            () =>
              document.querySelector<HTMLElement>('[data-region="bottom"] tbody tr')?.innerText ??
              "",
          );
          if (!slowest.includes(PROBE_SYSTEM)) {
            throw new Error(`log 100 leads to another frame, with "${slowest}" first`);
          }
          await p.click({
            css: '[data-opens="console"], [role=tab]',
            name: new RegExp(`^${t.console.title}`),
          });
          await p.waitFor({ role: "button", name: t.console.jumpToStep(80), within: below });
          await p.click({ role: "button", name: t.console.jumpToStep(80), within: below });
          await Bun.sleep(300);
          expect("step after clicking log 80", String((await readStep(p)).step), "80");

          // Jump back to step 40 and resume past step 80 so the old step 80 entry is replaced.
          await p.click({ role: "button", name: t.console.jumpToStep(40), within: below });
          await Bun.sleep(300);
          expect("step after clicking log 40", String((await readStep(p)).step), "40");

          await p.press("F9");
          // Wait past SHOW_EVERY so the header drops the old recording's end before polling.
          await Bun.sleep(300);
          const resumeEnd = Date.now() + 10_000;
          while (Date.now() < resumeEnd) {
            const { end } = await readStep(p);
            if (end >= 110) break;
            await Bun.sleep(200);
          }
          await p.press("F9");
          await Bun.sleep(400);

          // Check console entries:
          // - step 20 (before rewind at 40) is still clickable;
          // - the first "later mark" (old branch step 80) is plain text, NOT clickable;
          // - the second "later mark" (new branch step 80) IS clickable.
          const laterEntries = await p.evaluate(() =>
            [...document.querySelectorAll<HTMLElement>('[data-region="bottom"] li')]
              .filter((li) => li.innerText.includes("later mark"))
              .map((li) => ({
                hasButton: li.querySelector('button[aria-label="Jump to step 80"]') !== null,
                text: li.innerText.replace(/\s+/g, " ").trim(),
              })),
          );
          if (laterEntries.length < 2) {
            throw new Error(
              `expected old and new "later mark" logs, saw ${JSON.stringify(laterEntries)}`,
            );
          }
          if (laterEntries[0]?.hasButton) {
            throw new Error(
              `replaced log entry is still clickable: ${JSON.stringify(laterEntries[0])}`,
            );
          }
          if (!laterEntries.at(-1)?.hasButton) {
            throw new Error(
              `new log entry is not clickable: ${JSON.stringify(laterEntries.at(-1))}`,
            );
          }

          // Step 20 (before the rewind point 40) still jumps cleanly.
          await p.click({ role: "button", name: t.console.jumpToStep(20), within: below });
          await Bun.sleep(300);
          expect("step after clicking preserved log 20", String((await readStep(p)).step), "20");

          await p.press(PLAY);
          await p.waitFor({ role: "button", name: /\d+%/, within: "[data-canvas]" });
        } finally {
          await probe.stop();
          probe.page[Symbol.dispose]();
        }
      },
    },
  ];
}
