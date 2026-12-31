import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bakeFingerprint, cachedBake } from "@takten/build/bakes";
import type { Project } from "@takten/tools-host";

// Both mesh importers open glTF and evaluate voxel sources.
const modelTools = [
  "@takten/assets",
  "@takten/commands",
  "@takten/atlas",
  "@takten/voxel",
  "@takten/animation",
  "@takten/math",
  "@takten/tween",
  "@gltf-transform/core",
  "@gltf-transform/extensions",
  "@gltf-transform/functions",
  "meshoptimizer",
  "three",
  "gltf-validator",
  "sharp",
];
const textureTools = ["@takten/assets", "@takten/build", "@gpu-tex-enc/astc", "sharp"];
const importTools = new Map([
  ["astc", textureTools],
  ["models", [...new Set([...modelTools, ...textureTools])]],
  [
    "collision",
    [
      ...modelTools,
      "@takten/build",
      "@takten/physics2d",
      "@takten/physics3d",
      "@takten/physics3d-rapier",
    ],
  ],
]);

// Resolve from the actual importer. Voxel uses tween when evaluating its palette.
const versions = new Map<string, string>();
export function toolVersion(name: string): string {
  const known = versions.get(name);
  if (known) return known;
  const from =
    name === "@takten/tween"
      ? dirname(Bun.resolveSync("@takten/voxel", import.meta.dir))
      : import.meta.dir;
  const manifest = Bun.resolveSync(name + "/package.json", from);
  const root = dirname(manifest);
  const files = name.startsWith("@takten/")
    ? [
        ...new Bun.Glob("src/**/*.ts").scanSync(root),
        ...new Bun.Glob("dist/**/*.js").scanSync(root),
        ...new Bun.Glob("vendor/**/*.{js,wasm}").scanSync(root),
      ].sort()
    : [];
  const fingerprint = bakeFingerprint(
    name,
    readFileSync(manifest),
    ...files.flatMap((path) => [path, readFileSync(join(root, path))]),
  );
  versions.set(name, fingerprint);
  return fingerprint;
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
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const tools = importTools.get(kind) ?? [];
  const hashes = [toolVersion("@takten/media"), ...tools.map(toolVersion)];
  const { outputs } = await cachedBake(
    project.root,
    {
      name: "media." + kind,
      cache: "media",
      inputs: [...hashes, JSON.stringify(options), content],
      signal,
    },
    async () => ({ data: await make() }),
  );
  return outputs.data;
}
