import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const PLATFORMS = ["web", "wechat", "douyin", "native", "headless"] as const;

/** What game code compares `import.meta.env.PLATFORM` with. */
export type BuildPlatform = (typeof PLATFORMS)[number];

const OF_A_PLATFORM = new RegExp(`\\.(?:${PLATFORMS.join("|")})\\.tsx?$`);

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `import "./share"` picks `share.wechat.ts` in a WeChat build when it exists, and `share.ts` otherwise.
 * The platform file itself can import `./share` to extend the common one.
 * `loaded`: `Bundle.imports` of code that runs elsewhere already and is bundled here again, like the one that
 * describes the project to the tools. Its files import what they imported there, whatever this platform has.
 */
export function platformFiles(
  sourceDir: string,
  platform: BuildPlatform,
  loaded: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map(),
): Bun.BunPlugin {
  return {
    name: "platform-files",
    setup(build) {
      // Bun names importers by their real path.
      const root = realpathSync(sourceDir);
      const suffix = new RegExp(`\\.${platform}\\.tsx?$`);
      /** Path without any extension to its platform file. */
      const overrides = new Map(
        [...new Bun.Glob(`**/*.${platform}.{ts,tsx}`).scanSync({ cwd: root })].map((path) => {
          const file = join(root, path);
          return [file.replace(suffix, ""), file];
        }),
      );
      const below = [...loaded].filter(([module]) => !module.includes("/node_modules/"));
      /** Imports that meant the file of a platform there, which nothing else finds for another platform. */
      const ofPlatforms = below.flatMap(([, imports]) =>
        [...imports.values()].filter((file) => OF_A_PLATFORM.test(file)),
      );
      const bases = new Set([
        ...[...overrides.keys()].map((path) => basename(path)),
        ...ofPlatforms.map((file) => basename(file).replace(OF_A_PLATFORM, "")),
      ]);
      if (bases.size === 0) return;
      // Bun ignores `sideEffects: false` for every import a resolve hook matches, even when the hook
      // declines. Matching all relative imports would keep all of Pixi, so match these names only.
      const names = [...bases].map(escapeRegExp).join("|");
      const filter = new RegExp(`^\\.\\.?/(?:.*/)?(?:${names})(?:\\.(?:ts|tsx|js))?$`);
      const asLoaded = new Map(below);
      build.onResolve({ filter }, ({ path, importer }) => {
        const before = asLoaded.get(importer)?.get(path);
        if (before !== undefined) return { path: before };
        const base = resolve(dirname(importer), path.replace(/\.(?:ts|tsx|js)$/, ""));
        const file = overrides.get(base);
        return file === undefined || file === importer ? undefined : { path: file };
      });
    },
  };
}
