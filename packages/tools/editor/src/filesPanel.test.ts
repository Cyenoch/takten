import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openWebView } from "@takten/tools-host";

import { t } from "./client/messages";
import { openEditor } from "./run";
import { createEditorTestHost } from "./testing";

setDefaultTimeout(60_000);

let tempRoot: string;

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "takten-files-panel-e2e-"));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function makeProject(dir: string): void {
  mkdirSync(join(dir, "src/audio"), { recursive: true });
  mkdirSync(join(dir, "scenes"), { recursive: true });
  mkdirSync(join(dir, "dist"), { recursive: true });
  mkdirSync(join(dir, ".agents/skills"), { recursive: true });
  mkdirSync(join(dir, ".archived/old"), { recursive: true });
  mkdirSync(join(dir, ".claude"), { recursive: true });
  mkdirSync(join(dir, ".codex"), { recursive: true });
  mkdirSync(join(dir, ".vscode"), { recursive: true });
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });

  writeFileSync(
    join(dir, "takten.json"),
    JSON.stringify(
      { name: "FilesPanelTest", entry: "src/main.ts", startScene: "scenes/main.scene" },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(dir, "src/authoring.ts"),
    'import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\nexport const commands = [];\n',
  );
  writeFileSync(
    join(dir, "src/main.ts"),
    'import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (options: Parameters<typeof createApp>[0]) => Effect.succeed(createApp(options));\n',
  );
  writeFileSync(join(dir, "src/audio/sfx.ts"), "export const sfx = true;\n");
  writeFileSync(
    join(dir, "scenes/main.scene"),
    JSON.stringify({ entities: { hero: {} } }, null, 2) + "\n",
  );
  writeFileSync(join(dir, "dist/bundle.js"), "// dist\n");

  // Noise items that must be filtered from FilesPanel and QuickOpen.
  writeFileSync(join(dir, ".DS_Store"), "junk");
  writeFileSync(join(dir, "src/.DS_Store"), "junk");
  writeFileSync(join(dir, ".agents/skills/skill.md"), "# noise\n");
  writeFileSync(join(dir, ".archived/old/legacy.ts"), "export const legacy = 1;\n");
  writeFileSync(join(dir, ".claude/settings.json"), "{}\n");
  writeFileSync(join(dir, ".codex/config.toml"), "model = 'x'\n");
  writeFileSync(join(dir, ".vscode/settings.json"), "{}\n");
  writeFileSync(join(dir, ".github/workflows/ci.yml"), "name: ci\n");
}

describe("FilesPanel real WebView behavior", () => {
  test("hides noise, highlights visual ui.file, stops Portal menu bubbling, filters & navigates by keyboard, and uses built-in Dialogs", async () => {
    const project = join(tempRoot, "proj");
    makeProject(project);

    const env = await createEditorTestHost(project);
    const { url, token, stop } = await openEditor(env.host, 0);
    await using view = await openWebView({ width: 1280, height: 800 });

    const evalWait = async (expr: string, label: string, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await view.evaluate(expr)) return;
        await Bun.sleep(40);
      }
      throw new Error(`Timed out waiting in browser for: ${label}`);
    };

    try {
      await view.navigate(`${url}#${token}`);
      await evalWait(`document.querySelectorAll('[role="tab"]').length >= 2`, "workbench tabs");

      // Poison native prompt/confirm: FilesPanel must never call them.
      await view.evaluate(`(() => {
        window.__nativeDialogCalls = 0;
        window.prompt = () => { window.__nativeDialogCalls += 1; throw new Error("window.prompt forbidden"); };
        window.confirm = () => { window.__nativeDialogCalls += 1; throw new Error("window.confirm forbidden"); };
        return true;
      })()`);

      // 1. Open left "Files" panel in visual mode -> scenes/main.scene is highlighted (aria-selected="true") and noise is hidden.
      await evalWait(
        `(() => {
          const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === "Files");
          if (!tab) return false;
          tab.click();
          return Boolean(document.querySelector('[role="tree"][aria-label="Project files"]'));
        })()`,
        "open Files panel",
      );
      await evalWait(
        `Boolean(document.querySelector('[role="treeitem"][title="scenes/main.scene"][aria-selected="true"]'))`,
        "visual mode highlights scenes/main.scene in FilesPanel",
      );

      const visibleTitles = (await view.evaluate(
        `[...document.querySelectorAll('[role="tree"][aria-label="Project files"] [role="treeitem"]')].map((el) => el.getAttribute("title"))`,
      )) as string[];
      for (const noise of [
        ".DS_Store",
        "src/.DS_Store",
        ".agents",
        ".archived",
        ".claude",
        ".codex",
        ".vscode",
        ".github",
      ]) {
        expect(visibleTitles).not.toContain(noise);
      }

      // 2. Switch to code mode by clicking src/main.ts, then test P0-4: "Open in visual editor" on scenes/main.scene must NOT bubble back to code mode!
      await view.evaluate(`(() => {
        document.querySelector('[role="treeitem"][title="src/main.ts"]').click();
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[data-code-editor]') && document.querySelector('[role="tab"][title="src/main.ts"]'))`,
        "opened src/main.ts in code view",
      );

      const idleMenuDisplay = await view.evaluate(
        `getComputedStyle(document.querySelector('[aria-label="main.scene actions"]')).display`,
      );
      expect(idleMenuDisplay).toBe("none");

      await view.evaluate(`(() => {
        document.querySelector('[aria-label="main.scene actions"]').click();
        return true;
      })()`);
      await evalWait(
        `(() => {
          const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("Open in visual editor"));
          if (!item) return false;
          const btn = document.querySelector('[aria-label="main.scene actions"]');
          if (!btn || btn.getAttribute("aria-expanded") !== "true" || getComputedStyle(btn).display === "none") return false;
          item.click();
          return true;
        })()`,
        "click Open in visual editor menuitem",
      );
      await evalWait(
        `(() => {
          const visualTab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(t.app.viewScene)});
          return visualTab?.getAttribute("aria-selected") === "true" && !document.querySelector('[data-code-editor]');
        })()`,
        "stayed in visual mode after Open in visual editor without Portal bubbling",
      );
      expect(
        await view.evaluate(
          `Boolean(document.querySelector('[role="tab"][title="scenes/main.scene"]'))`,
        ),
      ).toBe(false);

      // 3. Clicking dir `...` menu "New file here" must NOT collapse the `src` folder, and opens built-in Create Dialog.
      expect(
        await view.evaluate(
          `document.querySelector('[role="treeitem"][title="src"]')?.getAttribute("aria-expanded")`,
        ),
      ).toBe("true");
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="src actions"]').click();
        return true;
      })()`);
      await evalWait(
        `(() => {
          const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("New file here"));
          if (!item) return false;
          item.click();
          return true;
        })()`,
        "click New file here on src",
      );
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "create file dialog opened",
      );
      expect(
        await view.evaluate(
          `document.querySelector('[role="treeitem"][title="src"]')?.getAttribute("aria-expanded")`,
        ),
      ).toBe("true");

      // Create src/dialogCreated.ts via built-in Dialog
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "src/dialogCreated.ts");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `(() => {
          const btn = document.querySelector('[role="dialog"] button[type="submit"]');
          if (!btn || btn.disabled) return false;
          btn.click();
          return true;
        })()`,
        "submit create file dialog",
      );
      await evalWait(
        `!document.querySelector('[role="dialog"]') && Boolean(document.querySelector('[role="treeitem"][title="src/dialogCreated.ts"]'))`,
        "new file appears in FilesPanel and dialog closes",
      );
      expect(existsSync(join(project, "src/dialogCreated.ts"))).toBe(true);

      // Create folder src/subDir via header button Dialog
      await view.evaluate(`(() => {
        document.querySelector('button[aria-label="New folder"]').click();
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "create folder dialog opened",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "src/subDir");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `(() => {
          const btn = document.querySelector('[role="dialog"] button[type="submit"]');
          if (!btn || btn.disabled) return false;
          btn.click();
          return true;
        })()`,
        "submit create folder dialog",
      );
      await evalWait(
        `!document.querySelector('[role="dialog"]') && Boolean(document.querySelector('[role="treeitem"][title="src/subDir"]'))`,
        "new folder appears in FilesPanel and dialog closes",
      );
      expect(existsSync(join(project, "src/subDir"))).toBe(true);

      // Rename src/dialogCreated.ts -> src/dialogRenamed.ts via built-in Dialog
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="dialogCreated.ts actions"]').click();
        return true;
      })()`);
      await evalWait(
        `(() => {
          const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("Rename"));
          if (!item) return false;
          item.click();
          return true;
        })()`,
        "click Rename on dialogCreated.ts",
      );
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "rename dialog opened",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "src/dialogRenamed.ts");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `(() => {
          const btn = document.querySelector('[role="dialog"] button[type="submit"]');
          if (!btn || btn.disabled) return false;
          btn.click();
          return true;
        })()`,
        "submit rename dialog",
      );
      await evalWait(
        `!document.querySelector('[role="dialog"]') && Boolean(document.querySelector('[role="treeitem"][title="src/dialogRenamed.ts"]')) && !document.querySelector('[role="treeitem"][title="src/dialogCreated.ts"]')`,
        "renamed file updated in FilesPanel and dialog closes",
      );
      expect(existsSync(join(project, "src/dialogCreated.ts"))).toBe(false);
      expect(existsSync(join(project, "src/dialogRenamed.ts"))).toBe(true);

      // Delete src/dialogRenamed.ts via built-in Dialog
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="dialogRenamed.ts actions"]').click();
        return true;
      })()`);
      await evalWait(
        `(() => {
          const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("Delete"));
          if (!item) return false;
          item.click();
          return true;
        })()`,
        "click Delete on dialogRenamed.ts",
      );
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Delete"))`,
        "delete confirmation dialog opened",
      );
      await view.evaluate(`(() => {
        const btn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Delete");
        btn.click();
        return true;
      })()`);
      await evalWait(
        `!document.querySelector('[role="dialog"]') && !document.querySelector('[role="treeitem"][title="src/dialogRenamed.ts"]')`,
        "deleted file removed from FilesPanel and dialog closes",
      );
      expect(existsSync(join(project, "src/dialogRenamed.ts"))).toBe(false);

      // 4. Filter search box in FilesPanel auto-expands src/audio/sfx.ts and clearing restores tree.
      await view.evaluate(`(() => {
        const input = document.getElementById("files-search");
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "sfx");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="treeitem"][title="src/audio/sfx.ts"]'))`,
        "filtered sfx.ts visible in FilesPanel",
      );
      await view.evaluate(`(() => {
        const input = document.getElementById("files-search");
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="treeitem"][title="src/main.ts"]')) && !document.querySelector('[role="treeitem"][title="src/audio/sfx.ts"]')`,
        "clearing search restores collapsed tree",
      );

      // 5. Keyboard navigation inside role="tree": Home -> ArrowDown -> ArrowRight (expand) -> ArrowDown -> Enter opens src/audio/sfx.ts!
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        tree.focus();
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `document.querySelector('[role="treeitem"][title="scenes"]')?.getAttribute("aria-selected") === "true"`,
        "Home selects first root scenes",
      );
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `document.querySelector('[role="treeitem"][title="scenes/main.scene"]')?.getAttribute("aria-selected") === "true"`,
        "ArrowDown selects scenes/main.scene",
      );
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `document.querySelector('[role="treeitem"][title="src"]')?.getAttribute("aria-selected") === "true"`,
        "ArrowDown selects src",
      );
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `document.querySelector('[role="treeitem"][title="src/audio"]')?.getAttribute("aria-selected") === "true"`,
        "ArrowDown selects first child src/audio under src",
      );
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="treeitem"][title="src/audio/sfx.ts"]'))`,
        "ArrowRight expands src/audio",
      );
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `document.querySelector('[role="treeitem"][title="src/audio/sfx.ts"]')?.getAttribute("aria-selected") === "true"`,
        "ArrowDown selects src/audio/sfx.ts",
      );
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="tab"][title="src/audio/sfx.ts"][aria-selected="true"]'))`,
        "Enter opens src/audio/sfx.ts via keyboard navigation",
      );

      // ArrowLeft from src/audio/sfx.ts jumps back to parent src/audio, and ArrowLeft again collapses src/audio.
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        tree.focus();
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `document.querySelector('[role="treeitem"][title="src/audio"]')?.getAttribute("aria-selected") === "true"`,
        "ArrowLeft from child selects parent src/audio",
      );
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `!document.querySelector('[role="treeitem"][title="src/audio/sfx.ts"]')`,
        "ArrowLeft on expanded dir collapses src/audio",
      );

      // 6. Mod+P QuickOpen also excludes .DS_Store, .archived, .agents, .claude, .codex, .vscode, .github.
      const isMac = process.platform === "darwin";
      await view.evaluate(`(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", {
          key: "p",
          metaKey: ${isMac ? "true" : "false"},
          ctrlKey: ${isMac ? "false" : "true"},
          bubbles: true,
        }));
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "QuickOpen dialog opened via Mod+P",
      );
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="dialog"] [role="option"]')].some((el) => el.textContent?.includes("main.ts")))`,
        "QuickOpen lists project files",
      );
      const quickOpenTexts = (await view.evaluate(
        `[...document.querySelectorAll('[role="dialog"] [role="option"]')].map((el) => el.textContent ?? "")`,
      )) as string[];
      for (const noise of [
        ".DS_Store",
        "legacy.ts",
        "skill.md",
        "settings.json",
        "config.toml",
        "ci.yml",
      ]) {
        expect(quickOpenTexts.some((txt) => txt.includes(noise))).toBe(false);
      }

      // Confirm zero native prompt/confirm calls happened.
      expect(await view.evaluate(`window.__nativeDialogCalls`)).toBe(0);
      expect(readFileSync(join(project, "takten.json"), "utf8")).toContain("FilesPanelTest");
    } finally {
      await stop?.();
      await env.dispose();
    }
  });

  test("enforces Dialog schema validation, keeps draft & shows alert on server failure, locks re-entrant submit, and blocks tree F2/Delete/Backspace leak to scene entities", async () => {
    const project = join(tempRoot, "proj-guards");
    makeProject(project);

    const env = await createEditorTestHost(project);
    const { url, token, stop } = await openEditor(env.host, 0);
    await using view = await openWebView({ width: 1280, height: 800 });

    const evalWait = async (expr: string, label: string, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await view.evaluate(expr)) return;
        await Bun.sleep(40);
      }
      throw new Error(`Timed out waiting in browser for: ${label}`);
    };

    try {
      await view.navigate(`${url}#${token}`);
      await evalWait(`document.querySelectorAll('[role="tab"]').length >= 2`, "workbench tabs");

      // Select entity `hero` in Entities panel so scene Delete/F2 shortcuts would fire if leaked.
      await evalWait(
        `(() => {
          const hero = [...document.querySelectorAll('[role="treeitem"]')].find((el) => el.textContent?.trim() === "hero");
          if (!hero) return false;
          hero.click();
          return hero.getAttribute("aria-selected") === "true";
        })()`,
        "select hero entity in EntitiesPanel",
      );

      // Switch to Files panel and focus the file tree.
      await evalWait(
        `(() => {
          const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === "Files");
          if (!tab) return false;
          tab.click();
          return Boolean(document.querySelector('[role="tree"][aria-label="Project files"]'));
        })()`,
        "open Files panel",
      );
      await evalWait(
        `Boolean(document.querySelector('[role="treeitem"][title="dist"]'))`,
        "read-only dist entry present",
      );

      // 1. Move tree cursor to read-only `dist` with End and press Delete, Backspace, and F2:
      // must NOT open a file dialog and must NOT delete or rename `hero` in the scene!
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        tree.focus();
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `document.querySelector('[role="treeitem"][title="dist"]')?.getAttribute("aria-selected") === "true"`,
        "End selects read-only dist",
      );
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        for (const key of ["Delete", "Backspace", "F2"]) {
          tree.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
        }
        return true;
      })()`);
      await Bun.sleep(80);
      expect(await view.evaluate(`Boolean(document.querySelector('[role="dialog"]'))`)).toBe(false);

      // Switch briefly to Entities panel to verify `hero` still exists and is NOT inline-renaming.
      await evalWait(
        `(() => {
          const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(t.entities.title)});
          if (!tab) return false;
          tab.click();
          return Boolean([...document.querySelectorAll('[role="treeitem"]')].find((el) => el.textContent?.trim() === "hero"));
        })()`,
        "hero entity survived read-only tree Delete/Backspace/F2",
      );
      expect(
        await view.evaluate(`Boolean(document.querySelector('[role="treeitem"] input'))`),
      ).toBe(false);

      // Return to Files panel and verify plain Backspace on writable `src/main.ts` also does not leak.
      await evalWait(
        `(() => {
          const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === "Files");
          if (!tab) return false;
          tab.click();
          return Boolean(document.querySelector('[role="treeitem"][title="src/main.ts"]'));
        })()`,
        "return to Files panel",
      );
      await view.evaluate(`(() => {
        const tree = document.querySelector('[role="tree"][aria-label="Project files"]');
        tree.focus();
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
        return true;
      })()`);
      await Bun.sleep(80);
      expect(await view.evaluate(`Boolean(document.querySelector('[role="dialog"]'))`)).toBe(false);
      await evalWait(
        `(() => {
          const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(t.entities.title)});
          if (!tab) return false;
          tab.click();
          return Boolean([...document.querySelectorAll('[role="treeitem"]')].find((el) => el.textContent?.trim() === "hero"));
        })()`,
        "hero entity survived Backspace in FilesPanel",
      );

      // Switch back to Files panel for Dialog validation, error, and lock checks.
      await evalWait(
        `(() => {
          const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === "Files");
          if (!tab) return false;
          tab.click();
          return Boolean(document.querySelector('button[aria-label="New file"]'));
        })()`,
        "open Files panel for dialog checks",
      );

      // 2. Client-side Schema validation rejects empty, `../`, leading `/`, and `:`.
      await view.evaluate(`(() => {
        document.querySelector('button[aria-label="New file"]').click();
        return true;
      })()`);
      await evalWait(`Boolean(document.querySelector('[role="dialog"] input'))`, "create dialog");

      for (const badPath of ["", "../escape.ts", "/etc/passwd", "src/a:b.ts"]) {
        await view.evaluate(`(() => {
          const input = document.querySelector('[role="dialog"] input');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(input, ${JSON.stringify(badPath)});
          input.dispatchEvent(new Event("input", { bubbles: true }));
          return true;
        })()`);
        await evalWait(
          `(() => {
            const alert = document.querySelector('[role="dialog"] [role="alert"]');
            const submit = document.querySelector('[role="dialog"] button[type="submit"]');
            return Boolean(alert && alert.textContent?.trim() && submit?.disabled);
          })()`,
          `client validation alert for ${JSON.stringify(badPath)}`,
        );
      }

      // Canceling and reopening resets the invalid draft and alert.
      await view.evaluate(`(() => {
        const cancelBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Cancel");
        cancelBtn.click();
        return true;
      })()`);
      await evalWait(`!document.querySelector('[role="dialog"]')`, "dialog closed on cancel");
      await view.evaluate(`(() => {
        document.querySelector('button[aria-label="New file"]').click();
        return true;
      })()`);
      await evalWait(`Boolean(document.querySelector('[role="dialog"] input'))`, "dialog reopened");
      expect(await view.evaluate(`document.querySelector('[role="dialog"] input')?.value`)).toBe(
        "src/",
      );
      expect(
        await view.evaluate(
          `Boolean(document.querySelector('[role="dialog"] [role="alert"]')?.textContent?.trim())`,
        ),
      ).toBe(false);
      // Blurring untouched `src/` validates immediately, and typing a valid path clears the alert & enables submit.
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        input.focus();
        input.blur();
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] [role="alert"]')?.textContent?.trim())`,
        "blur on untouched src/ surfaces validation alert",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "src/validBlur.ts");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `(() => {
          const alert = document.querySelector('[role="dialog"] [role="alert"]')?.textContent?.trim();
          const submit = document.querySelector('[role="dialog"] button[type="submit"]');
          return !alert && Boolean(submit && !submit.disabled);
        })()`,
        "valid input clears blur alert and enables submit",
      );
      await view.evaluate(`(() => {
        const cancelBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Cancel");
        cancelBtn.click();
        return true;
      })()`);
      await evalWait(`!document.querySelector('[role="dialog"]')`, "dialog closed cleanly");

      // 3. Server 409 failure keeps dialog open, preserves user draft, shows role="alert", and clears alert on edit.
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="main.ts actions"]').click();
        return true;
      })()`);
      await evalWait(
        `(() => {
          const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("Rename"));
          if (!item) return false;
          item.click();
          return true;
        })()`,
        "click Rename on main.ts",
      );
      await evalWait(`Boolean(document.querySelector('[role="dialog"] input'))`, "rename dialog");
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "src/authoring.ts");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `(() => {
          const btn = document.querySelector('[role="dialog"] button[type="submit"]');
          if (!btn || btn.disabled) return false;
          btn.click();
          return true;
        })()`,
        "submit colliding rename",
      );
      await evalWait(
        `(() => {
          const alert = document.querySelector('[role="dialog"] [role="alert"]');
          return Boolean(alert && alert.textContent?.trim());
        })()`,
        "server 409 error displayed inside dialog",
      );
      expect(await view.evaluate(`document.querySelector('[role="dialog"] input')?.value`)).toBe(
        "src/authoring.ts",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "src/mainEdited.ts");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `!document.querySelector('[role="dialog"] [role="alert"]')?.textContent?.trim()`,
        "serverError clears when user edits input",
      );
      await view.evaluate(`(() => {
        const cancelBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Cancel");
        cancelBtn.click();
        return true;
      })()`);
      await evalWait(`!document.querySelector('[role="dialog"]')`, "rename dialog closed");

      // 4. Async submit re-entrancy lock: disables controls, blocks duplicate submit, ignores Escape while in-flight, and closes upon resolution.
      await view.evaluate(`(() => {
        const origFetch = window.fetch.bind(window);
        window.__createCalls = 0;
        window.__releaseCreate = null;
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input.url;
          if (u.includes("/_editor/code/create")) {
            window.__createCalls += 1;
            await new Promise((resolve) => {
              window.__releaseCreate = resolve;
            });
            window.fetch = origFetch;
          }
          return origFetch(input, init);
        };
        document.querySelector('button[aria-label="New file"]').click();
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "in-flight create dialog open",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "src/lockedCreate.ts");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `(() => {
          const btn = document.querySelector('[role="dialog"] button[type="submit"]');
          if (!btn || btn.disabled) return false;
          btn.click();
          return true;
        })()`,
        "submit in-flight create",
      );
      await evalWait(`window.__createCalls === 1`, "create request in flight");

      const lockState = (await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const submit = document.querySelector('[role="dialog"] button[type="submit"]');
        const cancel = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Cancel");
        const form = document.querySelector('[role="dialog"] form');
        form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        return {
          inputDisabled: Boolean(input?.disabled),
          submitDisabled: Boolean(submit?.disabled),
          cancelDisabled: Boolean(cancel?.disabled),
          dialogStillOpen: Boolean(document.querySelector('[role="dialog"]')),
        };
      })()`)) as {
        readonly inputDisabled: boolean;
        readonly submitDisabled: boolean;
        readonly cancelDisabled: boolean;
        readonly dialogStillOpen: boolean;
      };
      expect(lockState).toEqual({
        inputDisabled: true,
        submitDisabled: true,
        cancelDisabled: true,
        dialogStillOpen: true,
      });
      await Bun.sleep(60);
      expect(await view.evaluate(`window.__createCalls`)).toBe(1);

      await view.evaluate(`(() => { window.__releaseCreate(); return true; })()`);
      await evalWait(
        `!document.querySelector('[role="dialog"]') && Boolean(document.querySelector('[role="treeitem"][title="src/lockedCreate.ts"]'))`,
        "dialog closes and file appears after create resolves",
      );
      expect(existsSync(join(project, "src/lockedCreate.ts"))).toBe(true);

      // 5. DeleteConfirmBody keeps dialog open and shows role="alert" when server rejects deleting protected takten.json (409).
      await view.evaluate(`(() => {
        document.querySelector('[aria-label="takten.json actions"]').click();
        return true;
      })()`);
      await evalWait(
        `(() => {
          const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("Delete"));
          if (!item) return false;
          item.click();
          return true;
        })()`,
        "click Delete on takten.json",
      );
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Delete"))`,
        "delete confirmation dialog opened for takten.json",
      );
      await view.evaluate(`(() => {
        const btn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Delete");
        btn.click();
        return true;
      })()`);
      await evalWait(
        `(() => {
          const alert = document.querySelector('[role="dialog"] [role="alert"]');
          return Boolean(alert && alert.textContent?.trim());
        })()`,
        "delete rejection alert rendered inside DeleteConfirmBody",
      );
      await view.evaluate(`(() => {
        const cancelBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Cancel");
        cancelBtn.click();
        return true;
      })()`);
      await evalWait(
        `!document.querySelector('[role="dialog"]')`,
        "close delete dialog after error",
      );
      expect(existsSync(join(project, "takten.json"))).toBe(true);

      // 6. Right-clicking folder and file rows opens the row context menu cleanly at the cursor.
      await view.evaluate(`(() => {
        const dirRow = document.querySelector('[role="treeitem"][title="src"]');
        dirRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 90 }));
        return Boolean(dirRow);
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("New file here")))`,
        "right-click context menu opened on folder row",
      );
      await view.evaluate(`(() => {
        document.querySelector('[role="menu"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      })()`);
      await evalWait(`!document.querySelector('[role="menu"]')`, "closed folder context menu");

      await view.evaluate(`(() => {
        const fileRow = document.querySelector('[role="treeitem"][title="takten.json"]');
        fileRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 120 }));
        return Boolean(fileRow);
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("Rename")))`,
        "right-click context menu opened on file row",
      );
      await view.evaluate(`(() => {
        document.querySelector('[role="menu"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      })()`);
      await evalWait(`!document.querySelector('[role="menu"]')`, "closed file context menu");
    } finally {
      await stop?.();
      await env.dispose();
    }
  });
});
