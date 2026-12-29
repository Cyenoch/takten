/** Exercise the actual 3D viewport and its project session. Run with bun scripts/terrain.ts. */
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { TestEditor } from "./editor";

const editor = await TestEditor.open("spatial");
const { page } = editor;
const output = process.argv[2];
const screenshot = async (name: string) => {
  if (output) await page.screenshot(join(output, "terrain-" + name + ".png"));
};
const button = (name: string) => ({ role: "button", name });
const source = "terrain/ridge.terrain.json";
const path = editor.file("assets/" + source);
const side = 64;
const heights = Array.from({ length: (side + 1) ** 2 }, (_, i) => {
  const x = Math.floor(i / (side + 1)) - 32;
  const z = (i % (side + 1)) - 32;
  return 0.35 * Math.sin(x / 10) + 0.15 * Math.cos(z / 8);
});
const original = { rows: side, columns: side, width: 16, depth: 16, heights };
const read = async () => (await Bun.file(path).json()) as typeof original & { colors?: number[] };

async function saved(check: (grid: Awaited<ReturnType<typeof read>>) => boolean) {
  await page.press("Meta+s");
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const grid = await read();
    if (check(grid)) return grid;
    await Bun.sleep(50);
  }
  throw new Error("Terrain file did not reach the expected revision");
}

try {
  await Bun.write(path, JSON.stringify(original));
  const authoring = editor.file("src/authoring.ts");
  await Bun.write(
    authoring,
    (await Bun.file(authoring).text()) +
      `
import { terrainKind } from "@takten/graphics3d/authoring";
export const dataKinds = [terrainKind];
`,
  );
  await Bun.write(
    editor.file("scenes/clearing.scene"),
    JSON.stringify({
      entities: {
        valley: {
          domain: "presentation",
          Transform3D: { x: 1, z: -2, qy: 0.258819, qw: 0.9659258, scaleX: 1.25, scaleZ: 0.9 },
        },
        ridge: {
          parent: "valley",
          domain: "presentation",
          Transform3D: { x: -0.5, y: 1 },
          Terrain3D: { source, x: 4, z: 4, endX: 60, endZ: 60 },
          VisibilityRange3D: { far: 80 },
          Surface3D: { color: "#84a06a", roughness: 0.9 },
        },
      },
    }),
  );
  await editor.start();
  const center = await page.waitFor({ css: "[data-canvas] [role=application]" });
  await page.click(center);
  await page.click(button("Terrain brush"));
  await page.click(button("Square brush"));
  await page.fill({ css: "input", name: "Radius" }, "1.5");
  await page.fill({ css: "input", name: "Strength" }, "0.75");
  await editor.focusCanvas();
  for (let i = 0; i < 8; i++) await page.press("Meta+-");
  await page.waitFor(button("Square brush"));
  await page.click(center);
  await screenshot("culled");
  assert.equal(await page.count({ css: 'button[aria-label="Undo"][aria-disabled="true"]' }), 1);
  for (let i = 0; i < 8; i++) await page.press("Meta+=");
  await page.waitFor(button("Square brush"));
  await page.move(center);
  await screenshot("hover");
  const start = { x: center.x - 56, y: center.y };
  const end = { x: center.x + 56, y: center.y };
  for (const reason of ["Escape", "blur", "lostpointercapture", "pending"]) {
    await page.evaluate(() => {
      const viewport = document.querySelector<HTMLElement>("[data-canvas] [role=application]")!;
      viewport.addEventListener(
        "gotpointercapture",
        (event) => {
          viewport.dataset.pen = String(event.pointerId);
        },
        { once: true },
      );
    });
    await page.drag(start, end, async () => {
      await page.evaluate(
        (reason, end) => {
          const viewport = document.querySelector<HTMLElement>("[data-canvas] [role=application]")!;
          const pointer = Number(viewport.dataset.pen);
          delete viewport.dataset.pen;
          if (!viewport.hasPointerCapture(pointer))
            throw new Error("Brush did not capture the pointer");
          // Cancel in the same task as release, before the session can reply with a revision.
          if (reason === "pending") {
            viewport.dispatchEvent(
              new PointerEvent("pointerup", {
                pointerId: pointer,
                isPrimary: true,
                clientX: end.x,
                clientY: end.y,
                bubbles: true,
              }),
            );
            if (viewport.hasPointerCapture(pointer))
              throw new Error("Brush did not release the pointer");
          }
          if (reason === "blur" || reason === "pending") viewport.blur();
          if (reason === "lostpointercapture") viewport.releasePointerCapture(pointer);
        },
        reason,
        end,
      );
      if (reason === "Escape") await page.press("Escape");
    });
    await page.waitFor(button("Square brush"));
    assert.equal(await page.count({ css: 'button[aria-label="Undo"][aria-disabled="true"]' }), 1);
    assert.equal(await page.count({ css: "[data-notice-root]" }), 0);
  }
  await page.drag(start, end, async () => {
    assert.deepEqual(await read(), original);
    const strength = await page.evaluate(
      () => document.querySelector<HTMLInputElement>('input[aria-label="Strength"]')?.value,
    );
    assert.equal(strength, "0.75");
    await screenshot("sculpting");
  });
  const raised = await saved((grid) => grid.heights.some((v, i) => v > heights[i]!));
  assert.ok(raised.heights.filter((v, i) => v > heights[i]!).length > 20);
  await page.press("Meta+z");
  assert.deepEqual(await saved((grid) => grid.heights.every((v, i) => v === heights[i])), original);
  await page.press("Meta+Shift+z");
  assert.deepEqual(await saved((grid) => grid.heights.some((v, i) => v > heights[i]!)), raised);
  for (const mode of ["Lower", "Level", "Smooth"]) {
    await page.click(button(mode));
    await page.drag(start, end);
    const edited = await saved((grid) => grid.heights.some((v, i) => v !== raised.heights[i]));
    if (mode === "Lower") assert.ok(edited.heights.every((v, i) => v <= raised.heights[i]!));
    await page.press("Meta+z");
    assert.deepEqual(
      await saved((grid) => grid.heights.every((v, i) => v === raised.heights[i])),
      raised,
    );
  }
  await page.click(button("Perspective"));
  await page.click(button("Round brush"));
  await page.click(button("Paint"));
  await page.fill({ css: "input", name: "Terrain tint hex" }, "#247ed5");
  await page.drag(start, end, async () => {
    assert.deepEqual(await read(), raised);
    await screenshot("painting");
  });
  const painted = await saved((grid) => grid.colors !== undefined);
  assert.deepEqual(painted.heights, raised.heights);
  assert.ok(painted.colors?.some((rgb) => (rgb & 255) > rgb >> 16));
  await page.move(center);
  await screenshot("paint");
  await editor.stop();
  await editor.start({ scheme: "dark", density: "roomy" });
  assert.deepEqual(await read(), painted);
  await page.click(center);
  await page.waitFor(button("Terrain brush"));
  await screenshot("reopened");
  await page.resize(960, 700);
  await page.goto(
    await page.evaluate(() => {
      const url = new URL(location.href);
      url.searchParams.set("lang", "zh-CN");
      return url.href;
    }),
  );
  await page.waitFor({ css: "[data-canvas] canvas" });
  await page.click(button("地形笔刷"));
  await page.click(button("涂色"));
  await page.waitFor({ css: "input", name: "地形颜色 hex" });
  const overflow = await page.evaluate(() => {
    const canvas = document.querySelector("[data-canvas]")!;
    const bounds = canvas.getBoundingClientRect();
    return [...canvas.querySelectorAll<HTMLElement>("[role=toolbar] *")]
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        if (el.clientWidth <= 1 || !el.checkVisibility()) return false;
        return (
          rect.left < bounds.left ||
          rect.right > bounds.right ||
          rect.bottom > bounds.bottom ||
          (el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflowX === "visible")
        );
      })
      .map((el) => el.innerText);
  });
  assert.deepEqual(overflow, []);
  await screenshot("compact-zh");
} catch (error) {
  await screenshot("failure");
  throw error;
} finally {
  await editor.stop();
  page[Symbol.dispose]();
}
