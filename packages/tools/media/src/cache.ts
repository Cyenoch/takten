import { join } from "node:path";
import { replaceFile, type Project } from "@takten/tools-host";

let version: Promise<string> | undefined;

/** Changes with the code of this package and the versions of the packages it uses, so old results are not reused. */
async function toolVersion(): Promise<string> {
  const root = join(import.meta.dir, "..");
  const hasher = new Bun.CryptoHasher("sha256");
  for (const path of [
    "package.json",
    ...new Bun.Glob("src/**/*.ts").scanSync(root),
    ...new Bun.Glob("dist/**/*.js").scanSync(root),
  ].sort()) {
    hasher.update(`${path}\0`).update(await Bun.file(join(root, path)).bytes());
  }
  return hasher.digest("hex");
}

/**
 * The result of a slow conversion, kept in `.takten/cache/media`. `content` and `options` have to be everything it
 * depends on. The result is never changed afterwards, so it can be deleted at any time.
 */
export async function cached(
  project: Project,
  kind: string,
  content: Uint8Array,
  options: unknown,
  make: () => Promise<Uint8Array>,
): Promise<Uint8Array> {
  version ??= toolVersion();
  const key = new Bun.CryptoHasher("sha256")
    .update(`${await version}\0${JSON.stringify(options)}\0`)
    .update(content)
    .digest("hex")
    .slice(0, 32);
  const file = join(project.root, ".takten/cache/media", `${kind}-${key}`);
  if (await Bun.file(file).exists()) return Bun.file(file).bytes();
  const result = await make();
  // Two builds of one project may run at the same time; neither may read half a file.
  await replaceFile(file, result);
  return result;
}
