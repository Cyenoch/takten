import { parseJsonc } from "@takten/tools-host";
import { Effect, Schema, SchemaIssue, SchemaTransformation } from "effect";

import { VERSIONS } from "./digests";

export const DEFAULT_BUILD_FOLDER = "build";
/** Where Hutch puts installers and archives, inside the build sandbox. */
export const HUTCH_ARTIFACTS = "artifacts";
export const DESKTOP_MANIFEST = "desktop.json";
/** Staged relative path of the bundled editor child-process service inside a Hutch editor build sandbox. */
export const EDITOR_SERVICE_STAGE_PATH = ".takten-desktop/editor-service.js";
/** Target path inside `Resources/app/` copied next to `bun/index.js` for packaged editor apps. */
export const EDITOR_SERVICE_BUNDLE_PATH = "bun/editor-service.js";

const RESERVED_OUTPUT_ROOTS = new Set([".hutch", ".cottontail-tmp", HUTCH_ARTIFACTS]);

const relativePathProblem = (path: string): string | undefined => {
  if (path.length === 0) return "expected a non-empty relative path";
  if (/[\\:\0]/.test(path)) return "expected a path without \\, : and NUL";
  for (const part of path.split("/")) {
    if (part === "" || part === "." || part === "..") {
      return "expected a relative path without empty, '.' or '..' segments";
    }
  }
  return undefined;
};

/** A project-relative path or glob pattern without absolute roots, traversal, or Windows separators. */
export const SafeRelativePath = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.makeFilter(relativePathProblem),
);

const iconPathWithExtensions = (extensions: readonly string[]) => {
  const pattern = new RegExp(`\\.(?:${extensions.join("|")})$`, "i");
  return SafeRelativePath.check(
    Schema.makeFilter((path) =>
      pattern.test(path)
        ? undefined
        : `expected an icon path ending in ${extensions.map((ext) => `.${ext}`).join(", ")}`,
    ),
  );
};

/** Per-platform release icon inputs, relative to the project folder and mapped directly to Hutch. */
export const DesktopIcons = Schema.Struct({
  /**
   * macOS app icon source (`.iconset` directory), mapped to `build.mac.icons` and compiled by Hutch
   * via `/usr/bin/iconutil`. `.icns` is rejected because Hutch 0.31.0 fails with `Iconset not found`,
   * and `.icon` is rejected because `actool` requires a full Xcode installation.
   */
  mac: Schema.optionalKey(iconPathWithExtensions(["iconset"])),
  /** Windows app icon source (`.ico` or `.png`), mapped to `build.win.icon`. */
  win: Schema.optionalKey(iconPathWithExtensions(["ico", "png"])),
  /** Linux app icon source (`.png`), mapped to `build.linux.icon`. */
  linux: Schema.optionalKey(iconPathWithExtensions(["png"])),
});
export type DesktopIcons = typeof DesktopIcons.Type;

const entryProblem = (path: string): string | undefined => {
  if (path.includes("\0")) return "expected an entry path without NUL";
  return undefined;
};

const buildFolderProblem = (path: string): string | undefined => {
  const [root = path] = path.split("/");
  return RESERVED_OUTPUT_ROOTS.has(root)
    ? `expected a folder outside ${root}, which Hutch uses itself`
    : undefined;
};

const copyKeysProblem = (copy: Readonly<Record<string, string>>): string | undefined => {
  for (const key of Object.keys(copy)) {
    const issue = relativePathProblem(key);
    if (issue) return `invalid copy source ${JSON.stringify(key)}: ${issue}`;
  }
  return undefined;
};

/**
 * What differs between the desktop programs we build. Everything else about them is fixed here.
 * Per §7.1, the engine builds web views and hands the packager one explicit file tree via `copy`,
 * so `desktop.json` intentionally omits typed Hutch `views` entries.
 */
export const DesktopApp = Schema.Struct({
  kind: Schema.Literals(["editor", "game"]),
  name: Schema.String.check(
    // It becomes a file name on every system.
    Schema.isPattern(/^[^\p{Cc}/\\:*?"<>|.][^\p{Cc}/\\:*?"<>|]{0,79}$/u),
  ),
  identifier: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/i)),
  version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)),
  /** The main process's entry file, relative to the project folder or absolute. */
  entry: Schema.NonEmptyString.check(Schema.makeFilter(entryProblem)),
  /** Project-relative files, folders, or globs copied into the packaged app. */
  copy: Schema.optionalKey(
    Schema.Record(Schema.String, SafeRelativePath).check(Schema.makeFilter(copyKeysProblem)),
  ),
  /** Per-platform release icon inputs (`mac`, `win`, `linux`), relative to the project folder. */
  icons: Schema.optionalKey(DesktopIcons),
  /** Project-relative folder for everything that builds publish. Defaults to `"build"`. */
  buildFolder: Schema.optionalKey(SafeRelativePath.check(Schema.makeFilter(buildFolderProblem))),
  /** Whether newly created windows activate on launch (checks set `false`). */
  activateOnLaunch: Schema.optionalKey(Schema.Boolean),
});
export type DesktopApp = typeof DesktopApp.Type;

const DesktopAppJsonc = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Unknown,
    SchemaTransformation.transformEffect({
      decode: (input, parseOptions) =>
        Effect.try({
          try: () => parseJsonc(input),
          catch: (cause) =>
            new SchemaIssue.InvalidValue(
              {
                expected: "a valid JSONC string",
                message: `not valid JSONC: ${cause instanceof Error ? cause.message : String(cause)}`,
              },
              input,
              parseOptions,
            ),
        }),
      encode: (value) => Effect.succeed(JSON.stringify(value)),
    }),
  ),
  Schema.decodeTo(DesktopApp),
);

/** Decodes a `DesktopApp` object, rejecting any unknown fields at every level. */
export const decodeDesktopApp = Schema.decodeUnknownEffect(DesktopApp, {
  onExcessProperty: "error",
});

/** Decodes a `desktop.json` JSONC string, rejecting any unknown fields at every level. */
export const decodeDesktopAppJson = Schema.decodeUnknownEffect(DesktopAppJsonc, {
  onExcessProperty: "error",
});

/** The two configuration files of a program, by file name. */
export function configFiles(app: DesktopApp): Record<string, string> {
  const native = { bundleWGPU: false, bundleCEF: false };
  const mergedCopy: Record<string, string> = {
    ...app.copy,
    ...(app.kind === "editor" && {
      [EDITOR_SERVICE_STAGE_PATH]: EDITOR_SERVICE_BUNDLE_PATH,
    }),
  };
  const hasCopy = Object.keys(mergedCopy).length > 0;
  const config = {
    app: {
      name: app.name,
      identifier: app.identifier,
      version: app.version,
      ...(app.kind === "editor" && {
        fileAssociations: [
          { name: "Project Folder", uti: "public.folder", role: "Editor", rank: "Alternate" },
        ],
      }),
    },
    build: {
      mainProcess: "bun",
      bun: { entrypoint: app.entry },
      ...(hasCopy && { copy: mergedCopy }),
      ...(app.buildFolder && { buildFolder: app.buildFolder }),
      mac: {
        bundleMode: "expanded",
        codesign: true,
        notarize: false,
        ...native,
        ...(app.icons?.mac && { icons: app.icons.mac }),
      },
      win: {
        ...native,
        ...(app.icons?.win && { icon: app.icons.win }),
      },
      linux: {
        ...native,
        ...(app.icons?.linux && { icon: app.icons.linux }),
      },
    },
    runtime: {
      rpcTransport: "native",
      // The editor stays open on macOS without a window, and its Dock icon opens one again.
      exitOnLastWindowClosed: !(app.kind === "editor" && process.platform === "darwin"),
      ...(app.activateOnLaunch !== undefined && { activateOnLaunch: app.activateOnLaunch }),
    },
    release: { updateAuthority: "none", generatePatch: false },
  };
  return {
    "electrobun.config.ts": `import type { ElectrobunConfig } from "electrobun";

export default ${JSON.stringify(config, null, 2)} satisfies ElectrobunConfig;
`,
    "hutch.config.ts": `// @hutch cli=${VERSIONS.hutch}
export default { electrobun: { version: "${VERSIONS.electrobun}" } };
`,
  };
}
