import { sha256Hex } from "./pathPolicy";

const folder = ".takten/exports/vfx";

/** A reviewed selection owns a composition and a set of layers, independent of UI order. */
export const vfxBakeStore = {
  manifest: folder + "/manifest.json",
  maxBundle: 48 * 1024 * 1024,
  generationPath: (hash: string) => folder + "/" + hash + ".json",
  slot: (file: string, layers: readonly string[]) =>
    sha256Hex(JSON.stringify([file, [...layers].sort()])),
};
