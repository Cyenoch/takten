import { existsSync } from "node:fs";

import { expect, test } from "bun:test";

import type { Authoring } from "@takten/scene";

import type { DataKind } from "./data";

const ENGINE = new URL("../../", import.meta.url).pathname;

/** Not part of what a package gives to games. */
const TEST_CODE =
  /\.test(?:-support)?\.ts$|\/(?:fixtures|testing)\/|\/test[A-Z]\w*\.ts$|\/testing\.ts$/;

/**
 * Components by package folder. They are found in the source: plugins need options to register them.
 * A function that defines some for whoever calls it names them like `${name}Chunk`, which stays as it is here.
 */
async function componentsByPackage(): Promise<Map<string, Set<string>>> {
  const found = new Map<string, Set<string>>();
  for (const pattern of ["*/src/**/*.ts", "{features,backends}/*/src/**/*.ts"]) {
    for (const file of new Bun.Glob(pattern).scanSync({ cwd: ENGINE })) {
      if (TEST_CODE.test(file)) continue;
      const source = await Bun.file(ENGINE + file).text();
      for (const [, name] of source.matchAll(
        /\bdefine(?:Component|Tag)\(\s*(?:["`]([\w${}]+)["`])?/g,
      )) {
        if (name === undefined) throw new Error(`${file}: a component needs its name as a literal`);
        const folder = file.slice(0, file.indexOf("/src/"));
        found.set(folder, (found.get(folder) ?? new Set()).add(name));
      }
    }
  }
  return found;
}

/** Whether `name` is the component `defined`, or one of those a template names. */
const isNamed = (defined: string, name: string): boolean =>
  new RegExp(`^${defined.replaceAll(/\$\{\w+\}/g, "\\w+")}$`).test(name);

async function authoringOf(folder: string): Promise<Authoring | null> {
  const file = `${ENGINE}${folder}/src/authoring.ts`;
  if (!existsSync(file)) return null;
  return ((await import(file)) as { authoring: Authoring }).authoring;
}

// Otherwise the editor, the schema and the documentation do not know the component.
test("every component of every engine package is in its authoring entry", async () => {
  const problems: string[] = [];
  const packages = await componentsByPackage();
  expect(packages.get("features/sprite")).toContain("Sprite");
  for (const [folder, defined] of [...packages].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const authoring = await authoringOf(folder);
    const registered = new Set(authoring?.components.map(([def]) => def.name));
    const internal = authoring?.internal ?? [];
    const missing = [...defined].filter(
      (name) => ![...registered, ...internal].some((known) => isNamed(name, known)),
    );
    if (missing.length > 0) {
      const where = authoring ? "is not in src/authoring.ts" : "has no src/authoring.ts";
      problems.push(`${folder} ${where}: ${missing.join(", ")}`);
    }
    const stale = internal.filter(
      (name) => registered.has(name) || ![...defined].some((each) => isNamed(each, name)),
    );
    if (stale.length > 0) problems.push(`${folder}: wrongly internal: ${stale.join(", ")}`);
  }
  expect(problems).toEqual([]);
});

// Otherwise a project that lists the command without the format gets one that every call of it fails.
test("every command that a format brings is refused in a project without that format", async () => {
  const { projectCommands } = await import("./table");
  const { ComponentRegistry } = await import("@takten/scene");
  const brought: string[] = [];
  const accepted: string[] = [];
  for (const file of new Bun.Glob("{features,backends}/*/src/authoring.ts").scanSync({
    cwd: ENGINE,
  })) {
    const exported = Object.values((await import(ENGINE + file)) as Record<string, unknown>);
    const kinds = exported.filter(
      (value): value is DataKind =>
        typeof value === "object" && value !== null && "suffix" in value && "commands" in value,
    );
    for (const { suffix, commands = [] } of kinds) {
      for (const command of commands) {
        brought.push(command.name);
        try {
          projectCommands({ registry: new ComponentRegistry(), commands: [command] });
          accepted.push(`${command.name} without ${suffix}`);
        } catch (error) {
          expect(String(error)).toContain(`${command.name} needs the formats`);
          expect(String(error)).toContain(`missing: ${JSON.stringify(suffix)}`);
        }
      }
    }
  }
  expect(brought).toContain("tilemap.createTileset");
  expect(accepted).toEqual([]);
});
