import { readdir } from "node:fs/promises";
import { join } from "node:path";

/** Ignore Chrome helper scratch space, but report profiles, socket folders and symlinks. */
export async function remainingChromeTempEntries(
  dir: string,
  platform = process.platform,
): Promise<string[]> {
  const remaining: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const { name } = entry;
    if (
      (platform === "darwin" || platform === "linux") &&
      entry.isFile() &&
      /^\.(?:com\.google\.Chrome|org\.chromium\.Chromium)\./.test(name)
    )
      continue;
    if (
      platform === "linux" &&
      entry.isDirectory() &&
      /^(?:com\.google\.Chrome|org\.chromium\.Chromium)\.(?:chrome_chrome_url_fetcher_|scoped_dir)\.[a-zA-Z0-9]+$/.test(
        name,
      )
    ) {
      try {
        const contents = await readdir(join(dir, name));
        if (!contents.some((file) => file.startsWith("Singleton"))) continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
    }
    remaining.push(name);
  }
  return remaining;
}
