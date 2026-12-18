import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { packAtlases, type PackAtlasesOptions, type PackAtlasesResult } from "./build";

export interface AtlasPluginBaseOptions {
  /** Plugin name shown in Bun build diagnostics (default: `"takten-atlas"`). */
  readonly name?: string;
  /**
   * Module target injected with compiled atlas metadata:
   * - Virtual specifier string (default: `"virtual:atlas"`) — resolved via `onResolve` + `onLoad`,
   *   exporting `atlasManifest`, `atlasSourceFallback = undefined`, and a pure `atlas` metadata client.
   * - `RegExp` matching a real placeholder TS module (e.g. `/[/\\]src[/\\]game[/\\]assets[/\\]atlasManifest\.ts$/`) —
   *   replaced via `onLoad`, exporting `atlasManifest` and `atlasSourceFallback = undefined`.
   */
  readonly manifestModule?: string | RegExp;
  /** Optional callback receiving the full pack result on every build. */
  readonly onPacked?: (result: PackAtlasesResult) => Promise<void> | void;
}

export interface AtlasPluginSelfPackOptions extends AtlasPluginBaseOptions, PackAtlasesOptions {
  readonly packed?: undefined;
}

export interface AtlasPluginPrePackedOptions extends AtlasPluginBaseOptions {
  /** Reuse a result already produced by `packAtlases(...)` (e.g. for CDN/subpackage pipelines). */
  readonly packed: PackAtlasesResult;
}

export type AtlasPluginOptions = AtlasPluginSelfPackOptions | AtlasPluginPrePackedOptions;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const CLIENT_IMPORT = JSON.stringify(
  existsSync(resolve(import.meta.dir, "./manifest.ts"))
    ? resolve(import.meta.dir, "./manifest.ts")
    : resolve(import.meta.dir, "./manifest.js"),
);

function renderVirtualModuleSource(result: PackAtlasesResult): string {
  return [
    `import { createAtlasClient } from ${CLIENT_IMPORT};`,
    `export const atlasManifest = ${JSON.stringify(result.manifest)};`,
    "export const atlasSourceFallback = undefined;",
    "export const atlas = /*#__PURE__*/ createAtlasClient(atlasManifest);",
  ].join("\n");
}

function renderPlaceholderModuleSource(result: PackAtlasesResult): string {
  return [
    `export const atlasManifest = ${JSON.stringify(result.manifest)};`,
    "export const atlasSourceFallback = undefined;",
  ].join("\n");
}

/**
 * Create a Bun build plugin that packs configured sprite atlases and injects
 * static, tree-shakeable, zero-eval metadata into a virtual or placeholder module.
 */
export function createAtlasPlugin(options: AtlasPluginOptions): Bun.BunPlugin {
  const name = options.name ?? "takten-atlas";
  const target = options.manifestModule ?? "virtual:atlas";

  return {
    name,
    setup(build) {
      let pending: Promise<PackAtlasesResult> | null = null;

      const ensurePacked = (): Promise<PackAtlasesResult> => {
        if (pending) return pending;
        const promise = (async () => {
          const result = options.packed ?? (await packAtlases(options));
          await options.onPacked?.(result);
          return result;
        })().catch((error: unknown) => {
          if (pending === promise) pending = null;
          throw error;
        });
        pending = promise;
        return promise;
      };

      build.onStart(async () => {
        pending = null;
        await ensurePacked();
      });

      if (typeof target === "string") {
        const exactFilter = new RegExp(`^${escapeRegex(target)}$`);
        const namespace = `atlas-${name.replace(/[^$a-zA-Z0-9_-]/g, "_")}`;
        build.onResolve({ filter: exactFilter }, () => ({
          path: target,
          namespace,
        }));
        build.onLoad({ filter: exactFilter, namespace }, async () => {
          const result = await ensurePacked();
          return {
            contents: renderVirtualModuleSource(result),
            loader: "js",
          };
        });
      } else {
        build.onLoad({ filter: target }, async () => {
          const result = await ensurePacked();
          return {
            contents: renderPlaceholderModuleSource(result),
            loader: "js",
          };
        });
      }
    },
  };
}
