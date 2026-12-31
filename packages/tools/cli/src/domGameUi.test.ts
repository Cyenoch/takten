import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject } from "@takten/tools-host";

import { gameSourceProblems } from "./gameSource";

async function locations(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "takten-dom-game-ui-"));
  try {
    const entry = "client/start.ts";
    await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "ui", entry }));
    const config = join(root, "tsconfig.json");
    await Bun.write(
      config,
      JSON.stringify({
        compilerOptions: { target: "es2022", module: "preserve", jsx: "react-jsx", strict: true },
        files: [entry, "react.d.ts"],
      }),
    );
    await Bun.write(
      join(root, "react.d.ts"),
      `declare module "react-dom/client" {
      export function createRoot(element: Element): void;
      export function hydrateRoot(element: Element, content: unknown): void;
      const client: { createRoot: typeof createRoot; hydrateRoot: typeof hydrateRoot };
      export default client;
    }`,
    );
    for (const [name, code] of Object.entries(files)) await Bun.write(join(root, name), code);
    const problems = await gameSourceProblems(await loadProject(root), config);
    return problems
      .filter((p) => p.code === "dom-game-ui")
      .map((p) => [p.file, p.line])
      .sort();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("game checks locate calls to React DOM imports, including renamed and namespace bindings", async () => {
  const found = await locations({
    "client/start.ts": `import "./menu";
import "./bridges";
import { createRoot as start } from "react-dom/client";
function other(start: (element: Element) => void) { start(document.body); }
start(document.body);`,
    "client/menu.ts": `import * as DOM from "react-dom/client";
function other(DOM: { createRoot(element: Element): void }) { DOM.createRoot(document.body); }
DOM.createRoot(document.body);`,
    "client/bridges.ts": `import type * as DOM from "react-dom/client";
import { type createRoot as mount, createRoot as unused } from "react-dom/client";
const createRoot = (node: Element) => node;
createRoot(document.body);
type Mount = typeof DOM.createRoot | typeof mount;`,
  });
  expect(found).toEqual([
    ["client/menu.ts", 3],
    ["client/start.ts", 5],
  ]);
});

test("React DOM mounts follow value imports even when several declarations share a name", async () => {
  const found = await locations({
    "client/start.ts": `import "./panel";
import "./menu";
import "./repeat";
type createRoot = number;
import { createRoot } from "react-dom/client";
createRoot(document.body);`,
    "client/panel.ts": `interface DOM { label: string }
import * as DOM from "react-dom/client";
DOM.createRoot(document.body);`,
    "client/menu.ts": `import { default as client } from "react-dom/client";
function shadow(client: () => void) { client(); }
client.hydrateRoot(document.body, null);`,
    "client/repeat.ts": `import { createRoot } from "react-dom/client";
import { createRoot } from "react-dom/client";
createRoot(document.body);`,
  });
  expect(found).toEqual([
    ["client/menu.ts", 3],
    ["client/panel.ts", 3],
    ["client/repeat.ts", 3],
    ["client/start.ts", 6],
  ]);
});

test("game checks identify attached HTML controls without warning on unrelated browser access", async () => {
  const found = await locations({
    "client/start.ts": `import "./panel";
import "./host";
import "./measure";
import "./access";
import "./local";
document.body.append(" ", document.createElement("button"));
document.body.append(document.createElement("div"));`,
    "client/panel.ts": `const panel = document.createElement("div");
document.getElementById("game")?.append(panel);`,
    "client/host.ts": `const canvas = document.createElement("canvas");
const container = document.createElement("div");
container.append(canvas);
document.body.append(container);
document.body.appendChild(document.createElement("textarea"));
document.body.appendChild(document.createElement("input"));
const bounds = document.documentElement.getBoundingClientRect();
const scratch = document.createElement("div");
const example = 'document.body.append(document.createElement("button"))';`,
    "client/measure.ts": `const probe = document.createElement("div");
probe.style.visibility = "hidden";
document.body.appendChild(probe);
getComputedStyle(probe);
probe.remove();`,
    "client/access.ts": `const statusNode = document.createElement("div");
statusNode.setAttribute("aria-live", "polite");
statusNode.innerHTML = "<div>Game saved</div>";
document.body.appendChild(statusNode);
const ime = document.createElement("div");
ime.contentEditable = "true";
document.body.append(ime);`,
    "client/local.ts": `function shadow(document: Document) {
  document.body.append(document.createElement("button"));
}
const sink = { append(node: HTMLElement) { return node; } };
sink.append(document.createElement("button"));
const panel = document.createElement("button");
function render(panel: HTMLElement) { document.body.appendChild(panel); }
export {};`,
  });
  expect(found).toEqual([
    ["client/panel.ts", 2],
    ["client/start.ts", 6],
  ]);
});

test("game checks cover shared client sources and skip tests, server, admin and installed packages", async () => {
  const overlay = 'document.body.append(document.createElement("div"));';
  const found = await locations({
    "client/start.ts": `import "../shared/overlay";
import "./__tests__/example";
import "./admin/main";
import "./server/main";
import "./server-only.server";
import "./menu.spec";
import "./menu.test";
import "widgets";`,
    "shared/overlay.ts": overlay,
    "client/__tests__/example.ts": overlay,
    "client/admin/main.ts": overlay,
    "client/server/main.ts": overlay,
    "client/server-only.server.ts": overlay,
    "client/menu.spec.ts": overlay,
    "client/menu.test.ts": overlay,
    "client/node_modules/widgets/index.ts": overlay,
    "client/unrelated.ts": overlay,
  });
  expect(found).toEqual([["shared/overlay.ts", 1]]);
});

test("style measurements only exempt the probe, leaving real controls and page overlays visible", async () => {
  const found = await locations({
    "client/start.ts": `import "./probe";
import "./toolbar";
import "./local";
import "./status";
const font = getComputedStyle(document.body).fontFamily;
document.body.innerHTML = "<button>Resume</button>";`,
    "client/probe.ts": `const probe = document.createElement("div");
probe.style.visibility = "hidden";
document.body.appendChild(probe);
window.getComputedStyle(probe);
probe.remove();
const size = document.createElement("div");
document.body.appendChild(size);
globalThis.getComputedStyle(size);
size.remove();`,
    "client/toolbar.ts": `document.body.appendChild(document.createElement("BUTTON"));`,
    "client/status.ts": `document.body.setAttribute("aria-live", "polite");
document.body.insertAdjacentHTML("beforeend", "<button>Pause</button>");`,
    "client/local.ts": `const menu = document.createElement("div");
const theme = { getComputedStyle(node: HTMLElement) { return node.style; } };
theme.getComputedStyle(menu);
document.body.appendChild(menu);`,
  });
  expect(found).toEqual([
    ["client/local.ts", 4],
    ["client/start.ts", 6],
    ["client/status.ts", 2],
    ["client/toolbar.ts", 1],
  ]);
});

test("game checks distinguish HTML interface markup from empty writes, canvases and local APIs", async () => {
  const found = await locations({
    "client/start.ts": `import "./dialog";
import "./shell";
import "./hud";
document.body.innerHTML = '<button>Resume</button>';`,
    "client/dialog.ts": `const menu = document.querySelector("#menu");
menu?.insertAdjacentHTML("beforeend", '<div class="dialog">Buy</div>');`,
    "client/hud.tsx": `const shell = <canvas />;
const text = <div aria-live="polite" />;
export const Pause = () => <div><button>Pause</button></div>;`,
    "client/shell.ts": `const view = { innerHTML: "", insertAdjacentHTML(_where: string, _html: string) {} };
view.innerHTML = "<button>Local</button>";
view.insertAdjacentHTML("beforeend", "<div>Local</div>");
document.body.innerHTML = "";
document.body.innerHTML = "<canvas></canvas>";
document.body.insertAdjacentHTML("beforeend", '<textarea hidden></textarea>');
document.body.insertAdjacentHTML("beforeend", '<div aria-live="polite"></div>');`,
  });
  expect(found).toEqual([
    ["client/dialog.ts", 2],
    ["client/hud.tsx", 3],
    ["client/start.ts", 4],
  ]);
});
