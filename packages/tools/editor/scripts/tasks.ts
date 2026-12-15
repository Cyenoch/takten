/**
 * Does tasks the way somebody would, and says what each one takes. Those of `tasks/everyday.ts` have numbers, the others
 * go by the name of their file and their place in it:
 * bun run tasks [folder for pictures] [--only 7,8,tilemap,assets-3]
 */
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

import { TestEditor } from "./editor";
import { personAt, type Person, type Task } from "./person";

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { only: { type: "string" } },
});
const [folder] = positionals;
const only = options.only?.split(",");

const files = [...new Bun.Glob("*.ts").scanSync(join(import.meta.dir, "tasks"))]
  .map((file) => basename(file, ".ts"))
  .sort((a, b) => Number(b === "everyday") - Number(a === "everyday") || a.localeCompare(b));

const editor = await TestEditor.open();
const person = personAt(editor);
const { page, spent } = person;
let failures = 0;

async function savePicture(name: string): Promise<void> {
  if (folder !== undefined) await page.screenshot(join(folder, `task-${name}.png`));
}

const all = await Promise.all(
  files.map(async (file) => {
    const { tasks } = (await import(`./tasks/${file}.ts`)) as {
      tasks: (person: Person) => readonly Task[];
    };
    const named = tasks(person).map((task, index) => ({
      ...task,
      name: file === "everyday" ? `${index + 1}` : `${file}-${index + 1}`,
    }));
    return { file, named };
  }),
);
const known = all.flatMap(({ file, named }) => [file, ...named.map(({ name }) => name)]);
const unknown = only?.filter((name) => !known.includes(name)) ?? [];
if (unknown.length > 0) {
  throw new Error(`[tasks] there is no ${unknown.join(", ")}, only ${known.join(", ")}`);
}

for (const { file, named } of all) {
  const asked = named.filter(({ name }) => !only || only.includes(name) || only.includes(file));
  const chosen = named.filter(
    (task) => asked.includes(task) || asked.some(({ after }) => after === task.title),
  );
  if (chosen.length > 0) await editor.restart();
  for (const { name, title, run } of chosen) {
    await person.openScene();
    Object.assign(spent, { clicks: 0, drags: 0, keys: 0 });
    try {
      await run();
      const { clicks, drags, keys } = spent;
      console.log(`${name} ${title}: ${clicks} clicks, ${drags} drags, ${keys} keys`);
      await savePicture(name);
    } catch (error) {
      failures++;
      console.log(`${name} ${title}: FAILED, ${error instanceof Error ? error.message : error}`);
      await savePicture(name);
      await editor.restart();
    }
  }
}
if (page.logs.length > 0) console.log(`Logged by the page:\n${[...new Set(page.logs)].join("\n")}`);
process.exit(failures > 0 ? 1 : 0);
