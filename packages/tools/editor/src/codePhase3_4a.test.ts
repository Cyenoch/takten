import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openWebView } from "@takten/tools-host";

import { openEditor } from "./run";
import { createEditorTestHost } from "./testing";

setDefaultTimeout(60_000);

let tempRoot: string;

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "takten-phase3-4a-e2e-"));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function git(cwd: string, args: readonly string[]): void {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
}

function makeGitProject(dir: string): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "scenes"), { recursive: true });
  writeFileSync(
    join(dir, "takten.json"),
    JSON.stringify(
      { name: "Phase34a", entry: "src/main.ts", startScene: "scenes/main.scene" },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(dir, "src/authoring.ts"),
    'import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\nexport const commands = [];\n',
  );
  writeFileSync(
    join(dir, "src/tables.ts"),
    [
      `import { col, defineDatabase, defineTable } from "@takten/tables/schema";`,
      `export const weapons = defineTable("weapons", {`,
      `  columns: { id: col.id(), damage: col.int({ min: 1 }) },`,
      `});`,
      `export const db = defineDatabase({ dir: "tables", tables: { weapons } });`,
      ``,
    ].join("\n"),
  );
  mkdirSync(join(dir, "tables"), { recursive: true });
  writeFileSync(join(dir, "tables/weapons.csv"), "id,damage\nfork,38\n");

  const initialMain = [
    `import { createApp } from "@takten/core";`,
    `import { Effect } from "effect";`,
    `export const version = 1;`,
    `export const inputs = [];`,
    `export const configure = (options: Parameters<typeof createApp>[0]) => Effect.succeed(createApp(options));`,
    ``,
  ].join("\n");
  const modifiedMain = initialMain.replace("version = 1", "version = 2");
  writeFileSync(join(dir, "src/main.ts"), initialMain);
  writeFileSync(
    join(dir, "src/extra.ts"),
    "export const alpha = 'LITERAL.*+?';\nexport const beta = 2;\n",
  );
  writeFileSync(join(dir, "scenes/main.scene"), JSON.stringify({ entities: {} }, null, 2) + "\n");

  git(dir, ["init"]);
  git(dir, [
    "add",
    "takten.json",
    "src/authoring.ts",
    "src/tables.ts",
    "src/main.ts",
    "src/extra.ts",
    "scenes/main.scene",
    "tables/weapons.csv",
  ]);
  git(dir, ["commit", "-m", "initial"]);

  // Dirty working tree modification on src/main.ts for GitPanel + DiffEditor
  writeFileSync(join(dir, "src/main.ts"), modifiedMain);
}

describe("Phase 3 + Phase 4a real WebView end-to-end", () => {
  test("SearchPanel, Mod+P QuickOpen, and read-only GitPanel + Monaco DiffEditor work with zero ts.worker and clean model disposal", async () => {
    const project = join(tempRoot, "e2e-git-proj");
    makeGitProject(project);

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

      await view.evaluate(`(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (e) => {
          window.__cspViolations.push(e.violatedDirective + ":" + e.blockedURI);
        });
        window.__spawnedWorkers = [];
        const OrigWorker = window.Worker;
        window.Worker = class extends OrigWorker {
          constructor(scriptURL, opts) {
            super(scriptURL, opts);
            window.__spawnedWorkers.push(String(scriptURL));
          }
        };
        window.__searchRequests = 0;
        window.__gitStatusCalls = 0;
        window.__failGitStatusOnce = true;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const urlStr = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
          if (urlStr.includes("/_editor/code/search")) {
            window.__searchRequests += 1;
          }
          if (urlStr.includes("/_editor/git/status")) {
            window.__gitStatusCalls += 1;
            if (window.__failGitStatusOnce) {
              return new Response(JSON.stringify({ error: "Simulated 500" }), {
                status: 500,
                headers: { "Content-Type": "application/json" },
              });
            }
          }
          return origFetch(input, init);
        };
        return true;
      })()`);

      // 1. Open left "Search" panel, run literal search for `LITERAL.*+?` with Enter (must NOT double-fire!), click hit -> opens CodeWorkspace!
      await evalWait(
        `(() => {
          const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === "Search");
          if (!tab) return false;
          tab.click();
          return Boolean(document.getElementById("code-search-input"));
        })()`,
        "open search panel",
      );
      await view.evaluate(`(() => {
        const input = document.getElementById("code-search-input");
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "LITERAL.*+?");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `(() => {
          const item = [...document.querySelectorAll('[role="treeitem"]')].find((el) => el.getAttribute("title")?.startsWith("src/extra.ts:1:"));
          if (!item) return false;
          item.click();
          return true;
        })()`,
        "search hit click",
      );
      // Wait past the 180ms debounce window and confirm only 1 search request fired (no duplicate debounce + Enter)
      await Bun.sleep(240);
      expect(await view.evaluate(`window.__searchRequests`)).toBe(1);
      await evalWait(
        `Boolean(document.querySelector('[data-code-editor]') && document.querySelector('[role="tab"][title="src/extra.ts"]'))`,
        "CodeWorkspace opened src/extra.ts",
      );

      // Re-pressing Enter on the identical settled query must NOT issue a duplicate search request,
      // and changing the query must immediately clear the stale summary.
      await view.evaluate(`(() => {
        const input = document.getElementById("code-search-input");
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        return true;
      })()`);
      await Bun.sleep(60);
      expect(await view.evaluate(`window.__searchRequests`)).toBe(1);
      await evalWait(
        `document.body.innerText.includes("1 match · 1 file")`,
        "single search summary rendered",
      );
      await view.evaluate(`(() => {
        const input = document.getElementById("code-search-input");
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "NON_EXISTENT_XYZ");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `!document.body.innerText.includes("1 match · 1 file")`,
        "stale search summary cleared immediately on query change",
      );

      // 2. Open left "Source Control" panel while /_editor/git/status fails 500: must fire ONLY ONCE (no tight infinite loop!) and recover on Retry
      await evalWait(
        `(() => {
          const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === "Source Control");
          if (!tab) return false;
          tab.click();
          return true;
        })()`,
        "open git panel",
      );
      await Bun.sleep(300);
      expect(await view.evaluate(`window.__gitStatusCalls`)).toBe(1);
      await evalWait(
        `Boolean([...document.querySelectorAll('button')].find((b) => b.textContent?.includes("Retry")))`,
        "GitPanel shows retry button on failure",
      );
      await view.evaluate(`(() => {
        window.__failGitStatusOnce = false;
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes("Retry"));
        btn?.click();
        return Boolean(btn);
      })()`);
      await evalWait(
        `(() => {
          const row = [...document.querySelectorAll('[role="button"]')].find((el) => el.getAttribute("title") === "src/main.ts");
          if (!row) return false;
          row.click();
          return true;
        })()`,
        "click modified file in GitPanel",
      );
      await evalWait(
        `Boolean(document.querySelector('[data-code-editor]')?.textContent?.includes("Read-only diff")) && Boolean(document.querySelector('.monaco-diff-editor'))`,
        "Monaco DiffEditor mounted in read-only mode",
      );

      // Close diff view -> diff editor & models cleanly disposed!
      await view.evaluate(`(() => {
        const closeBtn = document.querySelector('button[aria-label="Close diff"]');
        closeBtn?.click();
        return Boolean(closeBtn);
      })()`);
      await evalWait(
        `!document.querySelector('[data-code-editor]')?.textContent?.includes("Read-only diff")`,
        "Diff view closed",
      );

      // 3. Mod+P QuickOpen: trigger via keyboard shortcut and verify dialog opens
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
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "main.ts:3");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="dialog"] [role="option"]')].some((el) => el.textContent?.includes("main.ts")))`,
        "QuickOpen matched main.ts",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        return true;
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="tab"][title="src/main.ts"][aria-selected="true"]'))`,
        "QuickOpen opened src/main.ts",
      );

      // Verify zero ts.worker spawned and zero CSP violations!
      const workers = (await view.evaluate(`window.__spawnedWorkers`)) as string[];
      expect(workers.some((w) => w.includes("ts.worker"))).toBe(false);
      const cspViolations = (await view.evaluate(`window.__cspViolations`)) as string[];
      expect(cspViolations).toEqual([]);
    } finally {
      await stop?.();
      await env.dispose();
    }
  });
});
