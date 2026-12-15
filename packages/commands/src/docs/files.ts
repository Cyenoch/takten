import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";

type Pages = ReadonlyMap<string, string>;

/** Pages in `dir` that are missing, different, or no longer belong there. */
export async function outdatedDocs(dir: string, pages: Pages): Promise<string[]> {
  const paths = new Set(pages.keys());
  // Without the folder nothing was generated yet.
  for (const folder of ["components", "commands"]) {
    if (!existsSync(join(dir, folder))) continue;
    const existing = new Bun.Glob("*.md").scanSync({ cwd: join(dir, folder) });
    for (const name of existing) paths.add(`${folder}/${name}`);
  }
  const outdated: string[] = [];
  for (const path of paths) {
    const file = Bun.file(join(dir, path));
    const text = (await file.exists()) ? await file.text() : undefined;
    if (text !== pages.get(path)) outdated.push(path);
  }
  return outdated.sort();
}

/** Writes what is outdated, and deletes pages of components and commands that are gone. */
export async function writeDocs(dir: string, pages: Pages): Promise<string[]> {
  const outdated = await outdatedDocs(dir, pages);
  for (const path of outdated) {
    const text = pages.get(path);
    if (text === undefined) await rm(join(dir, path));
    else await Bun.write(join(dir, path), text);
  }
  return outdated;
}
