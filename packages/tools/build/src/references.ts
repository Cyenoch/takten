import { existsSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { CLIP_SUFFIX, MACHINE_SUFFIX } from "@takten/animation/documents";
import type { Project } from "@takten/tools-host";

import { scanAssets, subpackageOf, type Asset } from "./assets";
import type { NamedAsset } from "./runtime/createGameApp";

/** Files that can name an asset: code, and text formats such as scenes, atlases and bitmap fonts. */
const REFERRING_FILE =
  /\.(?:ts|tsx|js|mjs|json|scene|prefab|messages|atlas|fnt|plist|xml|csv|txt)$/;
const NOT_SOURCE = /(?:^|[/\\])(?:node_modules|dist)[/\\]/;

/** The texts among these files that can name an asset, by file. */
export const referringTexts = (files: readonly string[]): Map<string, string> =>
  new Map(
    files
      .filter((file) => REFERRING_FILE.test(file))
      .map((file) => [file, readFileSync(file, "utf8")]),
  );

/** Everything in `src`, and what is next to the entry of the game and below, if that is elsewhere. */
export function sourceFiles({ root, entry }: Project): string[] {
  const src = join(root, "src");
  const dirs = entry.startsWith(src + sep) ? [src] : [src, dirname(entry)];
  const files = dirs
    .filter(existsSync)
    .flatMap((dir) =>
      [...new Bun.Glob("**/*").scanSync({ cwd: dir, onlyFiles: true })]
        .filter((path) => !NOT_SOURCE.test(path))
        .map((path) => join(dir, path)),
    );
  return [...new Set(files)];
}

/** What "used" means for an asset. A path put together at runtime is not seen. */
export const isReferred = (asset: Asset, texts: ReadonlyMap<string, string>): boolean =>
  [...texts].some(([file, text]) => file !== asset.file && text.includes(asset.path));

const PLAYED = [
  [CLIP_SUFFIX, "animation"],
  [MACHINE_SUFFIX, "stateMachine"],
  [".particle.json", "particle"],
] as const;

/**
 * Clips, state machines and particle effects that the sources name, which no scene has to. Without those in
 * subpackages, and those that name something there, also through other files: at the start of a game it is not there
 * yet.
 */
export function playedByCode(project: Project): NamedAsset[] {
  const assets = scanAssets(project);
  const sources = referringTexts(sourceFiles(project));
  const texts = referringTexts(assets.map((asset) => asset.file));
  const isInMainPackage = (asset: Asset, seen = new Set<Asset>()): boolean => {
    if (seen.has(asset)) return true;
    seen.add(asset);
    if (subpackageOf(project, asset.path) !== null) return false;
    const text = texts.get(asset.file);
    return (
      text === undefined ||
      assets.every((other) => !text.includes(other.path) || isInMainPackage(other, seen))
    );
  };
  return assets.flatMap((asset) => {
    const kind = PLAYED.find(([suffix]) => asset.path.endsWith(suffix))?.[1];
    if (kind === undefined || !isReferred(asset, sources) || !isInMainPackage(asset)) return [];
    return [{ kind, path: asset.path }];
  });
}
