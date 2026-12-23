import { join } from "node:path";
import { enginePackageDir, replaceFile, type Project } from "@takten/tools-host";

const versions = new Map<string, Promise<string>>();

/** Changes with the code of this package and the versions of the packages it uses, so old results are not reused. */
async function toolVersion(name: string): Promise<string> {
  const root = enginePackageDir(name);
  if (!root) throw new Error(`[media] Cannot resolve tool package ${name}`);
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(name);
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
  const tools =
    kind === "collision"
      ? [
          "@takten/media",
          "@takten/build",
          "@takten/atlas",
          "@takten/voxel",
          "@takten/math",
          "@takten/physics2d",
          "@takten/physics3d",
          "@takten/physics3d-rapier",
        ]
      : kind === "models"
        ? [
            "@takten/media",
            "@takten/atlas",
            "@takten/voxel",
            "@takten/animation",
            "@takten/math",
            "@takten/tween",
          ]
        : ["@takten/media"];
  const hashes = await Promise.all(
    tools.map((name) => {
      let value = versions.get(name);
      if (!value) {
        value = toolVersion(name);
        versions.set(name, value);
      }
      return value;
    }),
  );
  const key = new Bun.CryptoHasher("sha256")
    .update(`${hashes.join("")}\0${JSON.stringify(options)}\0`)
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
