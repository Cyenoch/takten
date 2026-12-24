/** Real browser, temporary spatial project. Run with bun scripts/voxel.ts. */
import { strict as assert } from "node:assert";
import { evaluateVoxel, readVoxel } from "@takten/voxel";
import { TestEditor } from "./editor";
import { personAt, t } from "./person";

const editor = await TestEditor.open("spatial");
const { page, click, key, textOf, fill, input, valueOf } = personAt(editor);
const button = (name: string) => ({ role: "button", name });
const model = editor.file("assets/models/model.voxel");
const workspace = "[data-voxel-workspace]";
const canvas = { css: '[data-voxel-canvas][data-editable="true"]' };
const read = async () => readVoxel(await Bun.file(model).json(), model);

async function until(label: string, ready: () => Promise<boolean>) {
  const end = Date.now() + 15000;
  while (!(await ready())) {
    if (Date.now() > end) throw new Error(label + "\n" + (await textOf(workspace)));
    await Bun.sleep(50);
  }
}

try {
  await editor.start();
  await click({ role: "tab", name: t.assets.title });
  if (await page.count(button("3D"))) await click(button("3D"));
  const target = await page.waitFor({ css: "[data-canvas] [role=application]" });
  const head = await page.waitFor({ css: '[role=treeitem][title="assets/head.voxel"]' });
  await page.drag(head, { x: target.x + 65, y: target.y + 50 });
  await until("Place model", async () =>
    (await textOf('[data-region="right"]')).includes("head.voxel"),
  );
  await key("Meta+s");
  const scene = () => Bun.file(editor.file("scenes/clearing.scene")).text();
  await until("Save placement", async () => (await scene()).includes('"head.voxel"'));
  assert.equal((await scene()).match(/"head\.voxel"/g)?.length, 1);

  await click(button("New"));
  await click(button(t.voxel.title));
  await click(button(t.voxel.create));
  const spot = await page.waitFor(canvas);
  for (const event of ["Escape", "blur", "lostpointercapture"]) {
    await page.evaluate((cancel) => {
      const surface = document.querySelector<HTMLCanvasElement>("[data-voxel-canvas]")!;
      surface.addEventListener("pointermove", function interrupt(move) {
        if (!move.buttons || !surface.hasPointerCapture(move.pointerId)) return;
        surface.removeEventListener("pointermove", interrupt);
        surface.dataset.interrupted = cancel;
        if (cancel === "Escape")
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        else if (cancel === "blur") window.dispatchEvent(new Event("blur"));
        else surface.releasePointerCapture(move.pointerId);
      });
    }, event);
    await page.drag({ x: spot.x - 55, y: spot.y - 40 }, { x: spot.x + 50, y: spot.y - 40 });
    assert.equal(
      await page.evaluate(
        () => document.querySelector<HTMLElement>("[data-voxel-canvas]")?.dataset.interrupted,
      ),
      event,
    );
  }
  const slice = { role: "checkbox", name: t.voxel.slice, within: workspace };
  const mirror = { role: "button", name: "Y", within: workspace + " aside" };
  await click(slice);
  await click(mirror);
  await click(button(t.voxel.foreground));
  await page.evaluate(() => {
    const surface = document.querySelector<HTMLElement>("[data-voxel-canvas]")!;
    surface.addEventListener(
      "pointerup",
      () => {
        surface.dataset.beforeRelease = surface.parentElement!.innerText;
      },
      { capture: true, once: true },
    );
  });
  await page.drag({ x: spot.x - 55, y: spot.y }, { x: spot.x + 50, y: spot.y });
  const feedback = await page.evaluate(
    () => document.querySelector<HTMLElement>("[data-voxel-canvas]")!.dataset.beforeRelease!,
  );
  assert.ok(feedback.includes(t.voxel.slice) && feedback.includes(t.voxel.mirror + " Y"), feedback);
  assert.match(feedback, /\+[1-9]/);
  await click({ role: "button", name: t.voxel.add, within: workspace });
  await click(mirror);
  await click(slice);
  await key("Meta+s");
  await until(
    "Save first stroke",
    async () => (await Bun.file(model).exists()) && (await read()).parts.body!.ops.length === 1,
  );
  const saved = await read();
  assert.ok(evaluateVoxel(saved).cells.filter(Boolean).length > 1);
  await key("Meta+z");
  await key("Meta+s");
  await until("Undo the whole stroke", async () => (await read()).parts.body!.ops.length === 0);
  await key("Meta+Shift+z");
  await page.waitFor({ css: '[data-voxel-workspace][aria-busy="false"]' });
  await click(button(t.voxel.delivery));
  await page.waitFor({ css: workspace + " img" });
  await click(button(t.voxel.export));
  await until("Download GLB", async () => (await textOf(workspace)).includes(".glb"));
  const file = (await textOf(workspace)).match(/\.takten\/exports\/models\/[\w-]+\.glb/)?.[0];
  assert.ok(file);
  assert.equal(await Bun.file(editor.file(file)).slice(0, 4).text(), "glTF");
  await key("Meta+s");
  await until("Save redo", async () => (await read()).parts.body!.ops.length === 1);
  assert.deepEqual(await read(), saved);

  await click(button(t.voxel.foreground));
  const hex = t.voxel.color + " hex";
  const color = () => valueOf(hex);
  const previewDisabled = () =>
    page.evaluate((label) => {
      const buttons = document.querySelectorAll<HTMLButtonElement>("[data-voxel-workspace] button");
      return Array.from(buttons).find((button) => button.innerText === label)?.disabled;
    }, t.voxel.review);
  const original = saved.palette.gold!;
  await fill(input(hex), "#FA1A4E");
  await click(button(t.voxel.review));
  await click(button(t.voxel.help));
  await page.waitFor({ role: "dialog", name: t.voxel.help });
  await page.press("Escape");
  await until("Return focus to canvas help", () =>
    page.evaluate(
      (label) => document.activeElement?.getAttribute("aria-label") === label,
      t.voxel.help,
    ),
  );
  await click(button(t.voxel.apply));
  await until(
    "Apply gold",
    async () => (await color()) === "#FA1A4E" && (await previewDisabled()) === true,
  );
  await key("Meta+z");
  await until("Undo gold", async () => (await color()) === original);
  await fill(input(hex), "#FA1A4E");
  assert.equal(await previewDisabled(), false);
  await click(spot, { held: ["Shift"] });
  assert.equal(await color(), original);
  assert.equal(await previewDisabled(), true);

  await editor.command("head.voxel");
  const center = await page.waitFor(canvas);
  await page.click({ css: `[aria-label="${t.voxel.view}"]`, within: workspace });
  await page.waitFor({ role: "option", name: t.voxel.front });
  // A pointer can arrive before the first animation frame in the new view.
  await page.evaluate((front) => {
    const options = document.querySelectorAll<HTMLElement>('[role="option"]');
    Array.from(options)
      .find((option) => option.innerText.trim() === front)!
      .click();
    const surface = document.querySelector<HTMLCanvasElement>("[data-voxel-canvas]")!;
    const rect = surface.getBoundingClientRect();
    surface.dispatchEvent(
      new PointerEvent("pointermove", {
        clientX: rect.left + rect.width / 2 + 4,
        clientY: rect.top + rect.height / 2 + 4,
      }),
    );
  }, t.voxel.front);
  await until("Pick the front face", async () =>
    (await textOf(workspace)).includes("6, 4, 5 · +Z"),
  );
  await page.click({ role: "button", name: t.voxel.cut, within: workspace });
  const occupied = async () => {
    const head = readVoxel(await Bun.file(editor.file("assets/head.voxel")).json());
    return evaluateVoxel(head).cells.filter(Boolean).length;
  };
  const before = await occupied();
  // Subsequent clicks pick the newly exposed cell. Undo and save must follow all three strokes.
  for (let stroke = 0; stroke < 3; stroke++) await page.click(center);
  await page.press("Meta+z");
  await page.press("Meta+s");
  await until("Save two cuts", async () => (await occupied()) === before - 2);
  await page.press("Meta+Shift+z");
  await page.press("Meta+s");
  await until("Redo only the third cut", async () => (await occupied()) === before - 3);
  await click(button(t.voxel.foreground));
  await page.resize(960, 700);
  const overflow = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>("[data-voxel-workspace] *"))
      .filter(
        (element) =>
          element.clientWidth > 1 &&
          element.scrollWidth > element.clientWidth + 2 &&
          getComputedStyle(element).overflowX === "visible",
      )
      .map((element) => element.innerText),
  );
  assert.deepEqual(overflow, []);
} finally {
  await editor.stop();
  page[Symbol.dispose]();
}
