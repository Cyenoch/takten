import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The engine's folder is where this module is, and other tests read and watch it while these run. So they change an
 * engine of their own: a copy of the modules, with a package of the game and one of the tools.
 */
let engine: string;
beforeAll(async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "engine-sources-")));
  engine = join(root, "packages");
  const host = join(engine, "tools/host");
  await mkdir(join(host, "src"), { recursive: true });
  await mkdir(join(engine, "core/src"), { recursive: true });
  await mkdir(join(engine, "features"), { recursive: true });
  await writeFile(join(host, "package.json"), '{ "name": "@takten/tools-host" }\n');
  await writeFile(join(engine, "core/package.json"), '{ "name": "@takten/core" }\n');
  await writeFile(join(engine, "core/src/index.ts"), "export {};\n");
  for (const file of ["engineSources.ts", "enginePackages.ts"]) {
    await copyFile(join(import.meta.dir, file), join(host, "src", file));
  }
});
afterAll(() => rm(join(engine, ".."), { recursive: true, force: true }));

/** Runs `body` in a process of the copy that started before it; `changed` is `changedEngineSources`. */
async function afterStart(body: string): Promise<unknown> {
  const file = join(engine, "..", `run-${crypto.randomUUID()}.ts`);
  await writeFile(
    file,
    `import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changedEngineSources as changed } from "./packages/tools/host/src/engineSources";
const engine = ${JSON.stringify(engine)};
${body}`,
  );
  const child = Bun.spawn([process.execPath, file], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${file} exited with ${code}:\n${stderr}`);
  return JSON.parse(stdout);
}

test("a project below the engine's folder, and what tools write into a package's .takten/, are no code of the engine", async () => {
  const result = await afterStart(`
const project = join(mkdtempSync(join(engine, "sandbox-")), "game");
mkdirSync(join(project, "src"), { recursive: true });
mkdirSync(join(project, ".takten"), { recursive: true });
const game = join(project, "src/authoring.ts");
const generated = join(project, ".takten/documents.ts");
writeFileSync(game, "export {};\\n");
writeFileSync(generated, "export {};\\n");
const hidden = join(mkdtempSync(join(engine, "core/.takten-sources-")), "types.ts");
writeFileSync(hidden, "export {};\\n");
console.log(JSON.stringify(changed([game, generated, hidden])));`);
  expect(result).toEqual([]);
});

test("a new file in a package of the engine is a change of the engine", async () => {
  const [changed, added] = (await afterStart(`
const added = join(engine, "core", \`engine-sources-\${crypto.randomUUID()}.ts\`);
writeFileSync(added, "export {};\\n");
console.log(JSON.stringify([changed([added]), added]));`)) as [string[], string];
  expect(changed).toEqual([added]);
});

test("a package added after the start is of the engine, so what it holds counts as changed", async () => {
  const [changed, code] = (await afterStart(`
const pkg = mkdtempSync(join(engine, "features/engine-sources-"));
writeFileSync(join(pkg, "package.json"), '{ "name": "@takten/engine-sources-test" }\\n');
const code = join(pkg, "index.ts");
writeFileSync(code, "export {};\\n");
console.log(JSON.stringify([changed([code]), code]));`)) as [string[], string];
  expect(changed).toEqual([code]);
});
