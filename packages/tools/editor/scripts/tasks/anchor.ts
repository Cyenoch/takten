import { TestEditor } from "../editor";
import { expect, inspector, PLAY, t, type Person, type Task } from "../person";

const CELLAR = "scenes/cellar.scene";

/** Center of the canvas viewport in page pixels. */
async function canvasCenter(
  page: TestEditor["page"],
): Promise<{ readonly x: number; readonly y: number }> {
  return page.evaluate(() => {
    const rect = document.querySelector("[data-canvas]")?.getBoundingClientRect();
    if (!rect) throw new Error("no canvas");
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
}

/** Tasks for the nine-place anchor control and the Sprite anchor canvas tool. */
export function tasks(person: Person): readonly Task[] {
  const { editor, page, spent, click, key, valueOf } = person;

  return [
    {
      title: "dragging from the exact middle of a selected sprite still moves it",
      run: async () => {
        await editor.command("barrel-1");
        await editor.zoom("100%");
        const beforeX = Number(await valueOf("Position X"));
        const beforeY = Number(await valueOf("Position Y"));
        const beforeAX = await valueOf("Anchor X");
        const beforeAY = await valueOf("Anchor Y");

        // Barrel is framed in the middle of the canvas; drag directly from its exact image middle.
        const mid = await canvasCenter(page);
        spent.drags++;
        await page.drag(mid, { x: mid.x + 48, y: mid.y + 32 });
        await Bun.sleep(400);

        const afterX = Number(await valueOf("Position X"));
        const afterY = Number(await valueOf("Position Y"));
        if (Math.abs(afterX - (beforeX + 48)) > 2 || Math.abs(afterY - (beforeY + 32)) > 2) {
          throw new Error(
            `expected barrel-1 to move by (+48, +32) from (${beforeX}, ${beforeY}), got (${afterX}, ${afterY})`,
          );
        }
        expect("anchor X unchanged", await valueOf("Anchor X"), beforeAX);
        expect("anchor Y unchanged", await valueOf("Anchor Y"), beforeAY);

        await key("Meta+z");
        expect("x restored", await valueOf("Position X"), String(beforeX));
        expect("y restored", await valueOf("Position Y"), String(beforeY));
      },
    },
    {
      title: "nine-place control sets two sprites as one undo step and works in a running game",
      run: async () => {
        await click(editor.row("barrel-1"));
        await click(editor.row("barrel-2"), { held: ["Shift"] });

        // Set both sprites to bottom-centre via the nine-place control.
        await click({ role: "button", name: t.anchor.presets, within: inspector });
        await click({ role: "button", name: "Bottom Center" });
        expect("anchor X both", await valueOf("Anchor X"), "0.5");
        expect("anchor Y both", await valueOf("Anchor Y"), "1");

        // Check both individually.
        await click(editor.row("barrel-2"));
        expect("barrel-2 anchor Y", await valueOf("Anchor Y"), "1");
        await click(editor.row("barrel-1"));
        expect("barrel-1 anchor Y", await valueOf("Anchor Y"), "1");

        // Single undo reverts both sprites back to prefab default 0.86.
        await key("Meta+z");
        expect("barrel-1 after 1 undo", await valueOf("Anchor Y"), "0.86");
        await click(editor.row("barrel-2"));
        expect("barrel-2 after 1 undo", await valueOf("Anchor Y"), "0.86");

        // Also works while the game is running.
        await click(editor.row("barrel-1"));
        await editor.focusCanvas();
        await key(PLAY);
        await page.waitFor({ role: "button", name: t.play.pause });
        await Bun.sleep(1000);
        await click({ role: "button", name: t.anchor.presets, within: inspector });
        await click({ role: "button", name: "Top Left" });
        expect("running anchor X", await valueOf("Anchor X"), "0");
        expect("running anchor Y", await valueOf("Anchor Y"), "0");

        // Stop and discard running edits.
        await key(PLAY);
        await page.waitFor({ css: "[role=dialog]" });
        await click({ role: "button", name: t.play.discard.stop });
        await page.waitFor({ role: "button", name: /\d+%/, within: "[data-canvas]" });
      },
    },
    {
      title:
        "anchor workflow: nine-place, anchor tool drag with snapping, undo byte for byte, and Text2D has nine-place only",
      run: async () => {
        const originalBytes = await Bun.file(editor.file(CELLAR)).bytes();

        await editor.command("barrel-1");
        await editor.zoom("100%");
        const beforeX = await valueOf("Position X");
        const beforeY = await valueOf("Position Y");
        const beforeRadius = await valueOf("Radius");

        // 1. Nine-place bottom-centre puts feet on the origin.
        await click({ role: "button", name: t.anchor.presets, within: inspector });
        await click({ role: "button", name: "Bottom Center" });
        expect("bottom-centre X", await valueOf("Anchor X"), "0.5");
        expect("bottom-centre Y", await valueOf("Anchor Y"), "1");

        // 2. Switch to the anchor tool and drag the image while keeping origin, position and collider fixed.
        await click({ role: "button", name: t.anchor.title, within: "[data-canvas]" });
        const mid = await canvasCenter(page);
        spent.drags++;
        // Drag image right by ~11 px and down by ~12 px: anchorX decreases, anchorY decreases.
        await page.drag(mid, { x: mid.x + 11, y: mid.y + 12 });
        await Bun.sleep(400);

        const draggedAX = Number(await valueOf("Anchor X"));
        const draggedAY = Number(await valueOf("Anchor Y"));
        if (!(draggedAX < 0.5) || !(draggedAY < 1)) {
          throw new Error(
            `expected anchor to decrease after dragging image down-right, got (${draggedAX}, ${draggedAY})`,
          );
        }
        expect("position X unchanged", await valueOf("Position X"), beforeX);
        expect("position Y unchanged", await valueOf("Position Y"), beforeY);
        expect("collider radius unchanged", await valueOf("Radius"), beforeRadius);

        // Save, then undo both steps (tool drag + nine-place) and save: file must match byte for byte.
        await key("Meta+s");
        await Bun.sleep(600);
        await key("Meta+z");
        await key("Meta+z");
        await Bun.sleep(400);
        await key("Meta+s");
        await Bun.sleep(600);
        const restoredBytes = await Bun.file(editor.file(CELLAR)).bytes();
        if (Buffer.compare(originalBytes, restoredBytes) !== 0) {
          throw new Error("cellar.scene differed after undoing all anchor edits");
        }

        // Exit anchor tool with Escape back to select tool.
        await editor.focusCanvas();
        await key("Escape");

        // Verify Text2D has the nine-place control and does NOT offer the anchor viewport tool.
        const textLab = await TestEditor.open("lampwright");
        try {
          const authFile = textLab.file("src/authoring.ts");
          const authSrc = await Bun.file(authFile).text();
          const patchedAuth = authSrc
            .replace(
              'import { authoring as sprite } from "@takten/sprite/authoring";',
              'import { authoring as sprite } from "@takten/sprite/authoring";\nimport { authoring as text } from "@takten/text/authoring";',
            )
            .replace("  sprite,\n", "  sprite,\n  text,\n");
          await Bun.write(authFile, patchedAuth);
          const sceneFile = textLab.file(CELLAR);
          const scene = await Bun.file(sceneFile).json();
          scene.entities["sign-label"] = {
            Transform2D: { x: 400, y: 400 },
            Text2D: { text: "Hello", anchorX: 0.5, anchorY: 0.5 },
          };
          await Bun.write(sceneFile, `${JSON.stringify(scene, null, 2)}\n`);
          await textLab.start();
          await textLab.command("sign-label");
          const hasGrid = await textLab.page.count({
            role: "button",
            name: t.anchor.presets,
            within: inspector,
          });
          if (hasGrid < 1) throw new Error("Text2D is missing the nine-place anchor control");
          const hasTool = await textLab.page.count({
            role: "button",
            name: t.anchor.title,
            within: "[data-canvas]",
          });
          if (hasTool !== 0)
            throw new Error("Text2D should not show the Sprite anchor viewport tool");
          await textLab.page.click({ role: "button", name: t.anchor.presets, within: inspector });
          await textLab.page.click({ role: "button", name: "Bottom Center" });
          await Bun.sleep(300);
          const textAY = await textLab.page.evaluate(
            () =>
              document.querySelector<HTMLInputElement>('input[aria-label="Anchor Y"]')?.value ?? "",
          );
          expect("Text2D anchor Y", textAY, "1");
        } finally {
          await textLab.stop();
          textLab.page[Symbol.dispose]();
        }
      },
    },
  ];
}
