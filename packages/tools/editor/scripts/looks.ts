/**
 * Pictures of the editor at three window sizes, light and dark, in both densities:
 * bun run looks <folder> [--only 1440-light-compact]
 * First the states somebody goes through, then every layout. Says for each what is hard to read or cut off.
 */
import { join } from "node:path";
import { parseArgs } from "node:util";

import { COMMAND_DIALOG_MESSAGES } from "../src/client/commandDialog/messages";
import { PRESET_NAMES, type PresetName } from "../src/client/layout/presets";
import { t } from "../src/client/messages";
import { TestEditor, type Look } from "./editor";
import { below } from "./person";
import { canvasShare, contrast, cutOff } from "./measure";

const WINDOWS = [
  [1280, 800],
  [1440, 900],
  [2560, 1440],
] as const;
const LOOKS: readonly Look[] = [
  { scheme: "light", density: "compact" },
  { scheme: "dark", density: "compact" },
  { scheme: "light", density: "roomy" },
  { scheme: "dark", density: "roomy" },
];
const SCENE = "scenes/cellar.scene";
const PLAY = "Meta+Enter";

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { only: { type: "string", default: "" } },
});
const [folder] = positionals;
if (folder === undefined)
  throw new Error("usage: bun run looks <folder> [--only <part of a name>]");

const editor = await TestEditor.open();
const { page } = editor;
let failures = 0;

async function picture(name: string): Promise<void> {
  // Tooltips and marks of the pointer are not part of it.
  await page.move({ x: 1, y: 1 });
  await Bun.sleep(400);
  await page.screenshot(join(folder as string, `${name}.png`));
  const { checked, bad } = await contrast(page);
  const cut = await cutOff(page);
  const share = (await canvasShare(page)).toFixed(1);
  console.log(`${name}: canvas ${share} %, ${checked} texts and icons, ${bad.length} hard to read`);
  for (const line of bad) console.log(`  ${line}`);
  if (cut.length > 0) console.log(`  cut off: ${cut.join(" | ")}`);
  failures += bad.length;
}

async function play(): Promise<void> {
  await page.press(PLAY);
  await page.waitFor({ role: "button", name: "Pause" });
  await Bun.sleep(2000);
}

async function stop(): Promise<void> {
  await page.press(PLAY);
  await page.waitFor({ role: "button", name: /\d+%/, within: "[data-canvas]" });
  await Bun.sleep(500);
}

async function canvasKey(key: string): Promise<void> {
  await editor.focusCanvas();
  await page.press(key);
  await Bun.sleep(400);
}

/** In the middle of the canvas, at a size that shows what is around it. */
async function select(name: string): Promise<void> {
  await editor.command(name);
  await editor.zoom("100%");
}

async function states(look: string): Promise<void> {
  await picture(`${look}-calm`);

  await canvasKey("Shift+L");
  await select("motes");
  await picture(`${look}-unlit`);
  await canvasKey("Escape");
  await canvasKey("Shift+L");

  await select("barrel-1");
  await page.fill({ role: "textbox", name: /X$/, within: '[data-region="right"]' }, "330");
  await page.click({ css: '[data-opens="history"]' });
  await canvasKey("f");
  await editor.zoom("100%");
  await picture(`${look}-edit`);
  await page.press("Meta+k");
  await picture(`${look}-palette`);
  await page.press("Escape");

  await play();
  await picture(`${look}-play`);
  await page.press("F9");
  await page.fill({ role: "textbox", name: "Position X" }, "420");
  await page.fill({ role: "textbox", name: "Scale X" }, "1.5");
  await picture(`${look}-play-edit`);
  await page.press(PLAY);
  await page.waitFor({ css: "[role=dialog]" });
  await picture(`${look}-keep`);
  await page.click({ role: "button", name: t.play.discard.stop });
  await page.waitFor({ role: "button", name: /\d+%/, within: "[data-canvas]" });
  await page.fill({ role: "textbox", name: "Position Y" }, "400");

  const file = Bun.file(editor.file(SCENE));
  const scene = await file.json();
  Object.assign(scene.entities["barrel-1"].overrides.barrel.Transform2D, { x: 510, y: 800 });
  await file.write(`${JSON.stringify(scene, null, 2)}\n`);
  await Bun.sleep(1500);
  await page.click({ role: "button", name: t.app.conflict, within: "header" });
  await page.waitFor({ role: "button", name: /Position X: Use Disk/ });
  await picture(`${look}-conflict`);
}

/** What somebody uses the layout for. */
const USES: Readonly<Record<PresetName, () => Promise<void>>> = {
  default: () => select("hero"),
  level: () => select("walls"),
  async animation() {
    await editor.command("prefabs/hero");
    await Bun.sleep(800);
    await page.click(editor.row("pole"));
    await page.click({ role: "button", name: "hero-strike", within: below });
  },
  async debug() {
    await editor.command("scenes/cellar");
    await select("hero");
    await play();
  },
  small: () => select("lamp-1"),
};

async function switchLayout(name: PresetName): Promise<void> {
  await page.press("Meta+k");
  await page.waitFor({ css: "[role=dialog] input" });
  await page.type(COMMAND_DIALOG_MESSAGES.commands.layoutSwitch);
  await page.waitFor({ css: '[role=dialog] [data-command-row="layout.switch"][data-highlighted]' });
  await Bun.sleep(200);
  await page.press("Enter");
  await page.waitFor({ css: `[role=dialog] [data-command-row="sublayout:${name}"]` });
  await page.type(t.layout.preset[name]);
  await page.waitFor({
    css: `[role=dialog] [data-command-row="sublayout:${name}"][data-highlighted]`,
  });
  await Bun.sleep(200);
  await page.press("Enter");
  await page.waitUntilGone({ css: "[role=dialog]" });
  await Bun.sleep(300);
}

async function layouts(look: string): Promise<void> {
  for (const name of PRESET_NAMES) {
    await switchLayout(name);
    await USES[name]();
    await picture(`${look}-layout-${name}`);
    if (name === "debug") {
      await stop();
    }
  }
}

for (const [width, height] of WINDOWS) {
  for (const look of LOOKS) {
    const name = `${width}-${look.scheme}-${look.density}`;
    if (!name.includes(options.only)) continue;
    await page.resize(width, height);
    await editor.restart(look);
    await states(name);
    await editor.restart(look);
    await layouts(name);
  }
}
if (page.logs.length > 0) console.log(`Logged by the page:\n${[...new Set(page.logs)].join("\n")}`);
process.exit(failures > 0 ? 1 : 0);
