/**
 * Whether the inspector cuts off the name of any field, of every component of the engine, in both densities:
 * bun run labels
 */
import { join } from "node:path";
import { ENGINE_ROOT } from "@takten/tools-host";
import { ComponentRegistry, type Authoring, type JsonObject, type JsonValue } from "@takten/scene";

import { fieldLines, type FieldLine } from "../src/client/fieldLines";
import { TestEditor } from "./editor";

const lineKey = (component: string, { fields }: Pick<FieldLine, "fields">) =>
  fields.map((field) => `${component}.${field}`).join("\n");

/** Every component of the engine, with names for the lists that a project defines. */
async function allComponents() {
  const patterns = ["*/src/authoring.ts", "features/*/src/authoring.ts"];
  const files = patterns.flatMap((p) => [...new Bun.Glob(p).scanSync({ cwd: ENGINE_ROOT })]).sort();
  const packages = await Promise.all(
    files.map(async (file) => {
      const root = join(ENGINE_ROOT, file, "../..");
      const { name } = (await Bun.file(join(root, "package.json")).json()) as { name: string };
      const { authoring } = (await import(join(ENGINE_ROOT, file))) as { authoring: Authoring };
      return { name, authoring };
    }),
  );
  const names: Record<string, string[]> = {};
  for (const { authoring } of packages) {
    for (const [, hints] of authoring.components ?? []) {
      for (const field of Object.values(hints?.fields ?? {})) {
        if (field?.names) names[field.names] = Array.from({ length: 32 }, (_, i) => `name${i}`);
      }
    }
  }
  const registry = new ComponentRegistry({ names }).use(...packages.map((p) => p.authoring));
  const imports = packages.map(
    ({ name }, i) => `import { authoring as a${i} } from "${name}/authoring";`,
  );
  const code = `${imports.join("\n")}
import { ComponentRegistry } from "@takten/scene";
export const registry: ComponentRegistry = new ComponentRegistry({ names: ${JSON.stringify(names)} })
  .use(${packages.map((_, i) => `a${i}`).join(", ")});
`;
  return { registry, code };
}

/** One entity for each component, and more where fields only show for a certain value of another one. */
function sceneOf(registry: ComponentRegistry): JsonObject {
  const entities: Record<string, JsonValue> = {};
  for (const type of registry.list()) {
    const variants = new Map<string, JsonObject>([["{}", {}]]);
    for (const [field] of type.fields) {
      const values: Record<string, JsonValue> = {};
      let condition = type.labels.get(field)?.onlyFor;
      while (condition) {
        if (type.labels.get(condition.field)?.role === "authored")
          values[condition.field] = condition.values[0] as JsonValue;
        condition = type.labels.get(condition.field)?.onlyFor;
      }
      variants.set(JSON.stringify(values), values);
    }
    [...variants.values()].forEach((values, i) => {
      entities[`${type.name}-${i}`] = { [type.name]: values };
    });
  }
  return { entities };
}

interface Label {
  readonly key: string;
  readonly text: string;
  /** Pixels that do not show. */
  readonly over: number;
}

/** In the page: unfolds everything in the inspector, and measures the names. */
async function readLabels(): Promise<{ entity: string; labels: Label[] }> {
  const inspector = '[data-region="right"]';
  for (let i = 0; i < 5; i++) {
    const folded = document.querySelectorAll<HTMLElement>(
      `${inspector} button[aria-expanded=false]:not([aria-haspopup])`,
    );
    if (folded.length === 0) break;
    for (const button of folded) if (button.innerText.trim() !== "") button.click();
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  const labels = [...document.querySelectorAll<HTMLElement>(`${inspector} span[title]`)].filter(
    ({ title }) => /\n[A-Z]\w*\.\w/.test(title),
  );
  const selected = document.querySelector<HTMLElement>("[role=treeitem][aria-selected=true]");
  return {
    entity: selected?.innerText ?? "",
    labels: labels.map((label) => ({
      key: label.title.slice(label.title.indexOf("\n") + 1),
      text: label.innerText,
      over: measureLabel(label),
    })),
  };
}

/** In the page. The name and the unit in it have to fit their box, the column and the row. */
function measureLabel(label: HTMLElement): number {
  const range = document.createRange();
  const [name] = label.children;
  if (!name) throw new Error(`"${label.title}" has no name`);
  range.selectNodeContents(name);
  const text = range.getBoundingClientRect();
  const box = name.getBoundingClientRect();
  const column = label.getBoundingClientRect();
  const row = (label.parentElement as HTMLElement).getBoundingClientRect();
  return Math.max(
    text.width - box.width,
    box.right - column.right + parseFloat(getComputedStyle(label).paddingInlineEnd),
    text.height - row.height,
  );
}

/** In the page: fields that only show in a running game, in the place of a label that is there. */
function readStates(
  lines: readonly { key: string; label: string; unit: string | null }[],
): Label[] {
  const all = [
    ...document.querySelectorAll<HTMLElement>('[data-region="right"] span[title]'),
  ].filter(({ title }) => /\n[A-Z]\w*\.\w/.test(title));
  return lines.map(({ key, label, unit }) => {
    const place = all.find(
      (each) => (each.querySelector(":scope > span > span") !== null) === (unit !== null),
    );
    if (!place) throw new Error("no label to write into");
    const texts = [...place.querySelectorAll("span")].map((part) => part.firstChild as Text);
    const before = texts.map(({ data }) => data);
    [label, unit].forEach((text, i) => {
      if (text !== null) (texts[i] as Text).data = text;
    });
    const over = measureLabel(place);
    texts.forEach((text, i) => (text.data = before[i] as string));
    return { key, text: label, over };
  });
}

const { registry, code } = await allComponents();
const lines = registry
  .list()
  .flatMap((type) => fieldLines(type).map((line) => ({ ...line, key: lineKey(type.name, line) })));
const editor = await TestEditor.open("labels");
const { page } = editor;
editor.create();
await Bun.write(editor.file("src/authoring.ts"), code);
await Bun.write(editor.file("scenes/main.scene"), JSON.stringify(sceneOf(registry), null, 2));

let failures = 0;
for (const density of ["compact", "roomy"] as const) {
  await editor.stop();
  await page.resize(1440, 2400);
  await editor.start({ scheme: "light", density });
  await page.evaluate((source) => {
    Object.assign(window, { measureLabel: new Function(`return ${source}`)() });
  }, measureLabel.toString());
  await page.click({ role: "treeitem" });
  const measured = new Map<string, Label>();
  let last = "";
  for (;;) {
    await Bun.sleep(100);
    const { entity, labels } = await page.evaluate(readLabels);
    if (entity === last) break;
    last = entity;
    for (const label of labels) {
      if (!((measured.get(label.key)?.over ?? -Infinity) >= label.over))
        measured.set(label.key, label);
    }
    await page.press("ArrowDown");
  }
  // It has labels with and without a unit.
  await editor.command("NavAgent-0");
  const states = lines.filter(({ playOnly }) => playOnly);
  const running = await page.evaluate(
    readStates,
    states.map(({ key, label, unit }) => ({ key, label, unit })),
  );
  const seen = new Set([...measured.keys()].flatMap((key) => key.split("\n")));
  const missing = lines
    .filter(({ playOnly }) => !playOnly)
    .flatMap(({ key }) => key.split("\n"))
    .filter((field) => !seen.has(field));
  const cut = [...measured.values(), ...running].filter(({ over }) => over > 0.5);
  console.log(
    `${density}: ${registry.list().length} components, ${measured.size} labels and ${running.length} of running games, ${cut.length} cut off, ${missing.length} not measured`,
  );
  for (const { key, text, over } of cut) {
    console.log(`  ${key.replaceAll("\n", " + ")} "${text}" by ${over.toFixed(1)} px`);
  }
  for (const field of missing) console.log(`  not measured: ${field}`);
  failures += cut.length + missing.length;
}
process.exit(failures > 0 ? 1 : 0);
