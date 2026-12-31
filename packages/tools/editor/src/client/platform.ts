import { materialTextureKind } from "@takten/assets";
import { withAssetPaths, type CodeSubpackageLoaders } from "@takten/build/runtime";
import { Platform, PlatformError, type PlatformApi } from "@takten/platform";
import { webPlatform } from "@takten/platform/web";
import { Context, Effect, Layer, type Scope } from "effect";

const toUrl = (path: string) => path.split("/").map(encodeURIComponent).join("/");

export const assetUrl = (path: string) => `/assets/${toUrl(path)}`;

export const assetPreviewUrl = (path: string) =>
  materialTextureKind(path) ? `${assetUrl(path)}?preview` : assetUrl(path);

export interface EditorPlatformOptions {
  /** Keep an embedded game from consuming the author’s keyboard and pointer input. */
  readonly inputEnabled?: () => boolean;
  readonly models?: Pick<import("./viewport/editModels").EditModels, "text" | "url">;
  readonly previewTexture?: (path: string) => Uint8Array<ArrayBuffer> | undefined;
  /** Select the imported WASM from the same generation as the game script. */
  readonly codeHash?: string;
  /** Versioned asset URLs of a captured Play run. */
  readonly assetUrls?: Readonly<Record<string, string>>;
  /**
   * Subpackage assignments (e.g. `@table/*.json`, `@locale/*.json`, asset subpackages).
   * Pass a static map for frozen `PlayRun` instances, or a getter for dynamic `EditView` hot-refresh.
   */
  readonly subpackages?:
    Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>);
  /**
   * In-memory text payloads (e.g. frozen `RunDataSnapshot` `@table/*.json` & `@locale/*.json`)
   * or a dynamic getter for `EditView` hot-refresh, returned by `fetchText` AFTER enforcing `loadSubpackage`.
   */
  readonly dataFiles?: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>);
  /** Lazy code subpackage loaders (`@takten/build/subpackages`), wired only in `PlayRun`. */
  readonly codeLoaders?: CodeSubpackageLoaders;
  /** Declared code subpackage names, wired only in `PlayRun`. */
  readonly codeSubpackages?: readonly string[];
  /** Additional declared subpackage names allowed in dynamic `EditView` mode without blocking asset reads. */
  readonly knownSubpackages?: readonly string[] | (() => readonly string[]);
}

/**
 * Wraps a `PlatformApi` with project asset URLs, generated code URLs, subpackage loading guards,
 * and optional static or dynamic `@table/*` / `@locale/*` text overrides for an isolated `App` instance.
 */
export function withEditorDataFiles<P extends PlatformApi>(
  base: P,
  assets: readonly string[],
  generatedFiles: readonly string[] = [],
  options: EditorPlatformOptions = {},
): P {
  const generated = generatedFiles.map((path): [string, string] => {
    const version =
      options.codeHash && path.startsWith("wasm/") && path.endsWith(".wasm")
        ? `${options.codeHash}/`
        : "";
    return [path, `/code/${version}${toUrl(path)}`];
  });
  const resolveDataFiles =
    typeof options.dataFiles === "function"
      ? options.dataFiles
      : options.dataFiles
        ? () => options.dataFiles as Readonly<Record<string, string>>
        : undefined;
  const resolveSubpackages =
    typeof options.subpackages === "function"
      ? options.subpackages
      : options.subpackages
        ? () => options.subpackages as Readonly<Record<string, string>>
        : undefined;
  const resolveKnownSubpackages =
    typeof options.knownSubpackages === "function"
      ? options.knownSubpackages
      : options.knownSubpackages
        ? () => options.knownSubpackages as readonly string[]
        : undefined;

  const isDynamic =
    typeof options.dataFiles === "function" || typeof options.subpackages === "function";

  if (!isDynamic) {
    const dataFiles = resolveDataFiles?.();
    const subpackages = resolveSubpackages?.();
    const intercepted: P =
      dataFiles && Object.keys(dataFiles).length > 0
        ? ({
            ...base,
            fetchText: (path: string) =>
              Object.hasOwn(dataFiles, path)
                ? Effect.succeed(dataFiles[path]!)
                : base.fetchText(path),
          } as P)
        : base;
    const fileEntries: [string, string][] = [
      ...assets.map((path): [string, string] => [
        path,
        options.assetUrls?.[path] ?? assetUrl(path),
      ]),
      ...generated,
      ...Object.keys(dataFiles ?? {}).map((path): [string, string] => [path, path]),
    ];
    return withAssetPaths(
      intercepted,
      {
        files: Object.fromEntries(fileEntries),
        regions: {},
        ...(subpackages && Object.keys(subpackages).length > 0 ? { subpackages } : {}),
        ...(options.codeSubpackages && options.codeSubpackages.length > 0
          ? { codeSubpackages: options.codeSubpackages }
          : {}),
      },
      options.codeLoaders,
    );
  }

  // Dynamic mode (`EditView`): always reads the latest `contentSnapshot` payloads & subpackage guards
  // without leaking across `App` instances or losing newly published virtual `@table/*` / `@locale/*` paths.
  const loadedSubpackages = new Set<string>();
  const fileEntries: [string, string][] = [
    ...assets.map((path): [string, string] => [path, assetUrl(path)]),
    ...generated,
  ];
  const assetPlatform = withAssetPaths(base, {
    loose: true,
    files: Object.fromEntries(fileEntries),
    regions: {},
  });
  return Object.assign(Object.create(assetPlatform) as P, {
    fetchText: (path: string) => {
      const currentFiles = resolveDataFiles?.();
      if (currentFiles && Object.hasOwn(currentFiles, path)) {
        const currentSubpkgs = resolveSubpackages?.();
        const pkg =
          currentSubpkgs && Object.hasOwn(currentSubpkgs, path) ? currentSubpkgs[path] : undefined;
        if (pkg !== undefined && !loadedSubpackages.has(pkg)) {
          return Effect.fail(
            new PlatformError({
              detail: `[assets] "${path}" is in the subpackage "${pkg}"; await platform.loadSubpackage("${pkg}") first`,
            }),
          );
        }
        return Effect.succeed(currentFiles[path]!);
      }
      return options.models?.text(path) ?? assetPlatform.fetchText(path);
    },
    fetchBytes: (path: string) => {
      const texture = options.previewTexture?.(path);
      if (texture) return Effect.succeed(texture);
      const url = options.models?.url(path);
      return url ? base.fetchBytes(url) : assetPlatform.fetchBytes(path);
    },
    loadImage: (path: string) => {
      const url = options.models?.url(path);
      return url ? base.loadImage(url) : assetPlatform.loadImage(path);
    },
    loadSubpackage: (name: string, onProgress?: Parameters<PlatformApi["loadSubpackage"]>[1]) => {
      const currentSubpkgs = resolveSubpackages?.();
      const extraKnown = resolveKnownSubpackages?.();
      const knownDynamic =
        (currentSubpkgs !== undefined && Object.values(currentSubpkgs).includes(name)) ||
        (extraKnown !== undefined && extraKnown.includes(name));
      if (knownDynamic) {
        return base
          .loadSubpackage(name, onProgress)
          .pipe(Effect.tap(() => Effect.sync(() => void loadedSubpackages.add(name))));
      }
      return assetPlatform.loadSubpackage(name, onProgress);
    },
  });
}

/** A platform whose canvas fills `container` and that finds these files of the assets folder and beside the code. */
export const createPlatform = (
  container: HTMLElement,
  assets: readonly string[],
  generatedFiles: readonly string[] = [],
  options: EditorPlatformOptions = {},
): Effect.Effect<PlatformApi, never, Scope.Scope> =>
  Effect.gen(function* () {
    const ctx = yield* Layer.build(
      webPlatform({
        container,
        ...(options.inputEnabled && { inputEnabled: options.inputEnabled }),
      }),
    );
    return withEditorDataFiles(Context.get(ctx, Platform), assets, generatedFiles, options);
  });
