import { realpath, stat } from "node:fs/promises";
import { join, posix, resolve, sep } from "node:path";
import { Effect, Result, Schema, SchemaIssue, SchemaTransformation } from "effect";

import { parseJsonc } from "./jsonc";
import { hasControlChar, isPlainRecord } from "./pathPolicy";
import { jsonPointer, ProblemError } from "./problems";

/** Mini-game targets with their own platform files (`*.wechat.ts`, `*.douyin.ts`). */
export const MINI_GAME_TARGETS = ["wechat", "douyin"] as const;
/** Targets with their own platform files (`*.web.ts`, `*.wechat.ts`, `*.douyin.ts`, `*.native.ts`) and `import.meta.env.PLATFORM` values. */
export const PLATFORM_TARGETS = ["web", ...MINI_GAME_TARGETS, "native"] as const;
/** Targets that can be built. */
export const TARGETS = [...PLATFORM_TARGETS, "cloudflare"] as const;
/** Server targets built separately from client bundles. */
export const SERVER_TARGETS = ["server", "api", "game-server"] as const;

export type MiniGameTarget = (typeof MINI_GAME_TARGETS)[number];
export type PlatformTarget = (typeof PLATFORM_TARGETS)[number];
export type Target = (typeof TARGETS)[number];
export type ServerTarget = (typeof SERVER_TARGETS)[number];

/** Environment variable overriding `targets.wechat.appid`. */
export const WECHAT_APPID_ENV = "TAKTEN_WECHAT_APPID";
/** Environment variable overriding `targets.douyin.appid`. */
export const DOUYIN_APPID_ENV = "TAKTEN_DOUYIN_APPID";
/** Environment variable overriding `remoteUrl`. */
export const REMOTE_URL_ENV = "TAKTEN_REMOTE_URL";

/** Maps each mini-game target to its `appid` override environment variable. */
export const MINI_GAME_APPID_ENV: Readonly<Record<MiniGameTarget, string>> = {
  wechat: WECHAT_APPID_ENV,
  douyin: DOUYIN_APPID_ENV,
};

/** The id WeChat DevTools uses for mini games without an account. "touristappid" is for mini programs and breaks games. */
export const WECHAT_TOURIST_APPID = "wx6ac3f5090a6b99c5";

export type ParsedMiniGameAppid =
  | { readonly kind: "absent" }
  | {
      readonly kind: "valid";
      readonly appid: string;
      readonly isWeChatTouristDefault: boolean;
    }
  | {
      readonly kind: "invalid";
      readonly raw: string;
      readonly reason: "blank" | "touristappid";
    };

/** Classifies a configured or previously persisted mini-game `appid`, rejecting blank strings and any case/whitespace form of `"touristappid"`. */
export function parseMiniGameAppid(
  raw: unknown,
  target: MiniGameTarget = "wechat",
): ParsedMiniGameAppid {
  if (raw === undefined || raw === null || typeof raw !== "string") {
    return { kind: "absent" };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { kind: "invalid", raw, reason: "blank" };
  }
  if (trimmed.toLowerCase() === "touristappid") {
    return { kind: "invalid", raw, reason: "touristappid" };
  }
  return {
    kind: "valid",
    appid: trimmed,
    isWeChatTouristDefault: target === "wechat" && trimmed === WECHAT_TOURIST_APPID,
  };
}

/** Runtime configuration overrides applied with precedence: CLI (`appid`/`remoteUrl`) > env > `takten.json`. */
export interface ProjectOverrides {
  /** Per-target `appid` overrides (e.g. from CLI `--appid`). */
  readonly appid?: Partial<Readonly<Record<MiniGameTarget, string>>>;
  /** Override for `remoteUrl` (e.g. from CLI `--remote-url`). */
  readonly remoteUrl?: string;
  /** Environment variable map for `TAKTEN_WECHAT_APPID`, `TAKTEN_DOUYIN_APPID`, `TAKTEN_REMOTE_URL`. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Returns true when `target` is one of `MINI_GAME_TARGETS`. */
export const isMiniGameTarget = (target: string): target is MiniGameTarget =>
  (MINI_GAME_TARGETS as readonly string[]).includes(target);

/** Returns true when `target` is one of `SERVER_TARGETS`. */
export const isServerTarget = (target: string): target is ServerTarget =>
  (SERVER_TARGETS as readonly string[]).includes(target);

/** Maps a build target to its runtime platform target (used for `*.<platform>.ts` and `import.meta.env.PLATFORM`). */
export const platformOf = (target: Target): PlatformTarget =>
  target === "cloudflare" ? "web" : target;

const DEFAULT_ASSETS = "assets";

const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const bytes = Schema.Int.check(Schema.isGreaterThan(0));

const miniGameFields = {
  appid: Schema.optionalKey(nonEmpty),
  /** High performance+ on iOS. Off until it has been measured on a device. */
  highPerformancePlus: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** The project's own targets for its packages, in bytes. A build that exceeds one gives a warning. */
  budgets: Schema.Struct({
    main: bytes.pipe(Schema.withDecodingDefaultKey(Effect.succeed(4_000_000))),
    total: bytes.pipe(Schema.withDecodingDefaultKey(Effect.succeed(20_000_000))),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  /** What the host accepts, if it accepts more from this account than from others. Exceeding it fails the build. */
  limits: Schema.Struct({
    main: Schema.optionalKey(bytes),
    total: Schema.optionalKey(bytes),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
};

const miniGame = Schema.Struct(miniGameFields);

const wechat = Schema.Struct({
  ...miniGameFields,
  /** Subpackage to the launches for which WeChat downloads it before the game asks. */
  preload: Schema.Record(
    Schema.String,
    Schema.Struct({
      platforms: Schema.Array(Schema.Literals(["iOS", "Android"]))
        .check(Schema.isMinLength(1))
        .pipe(Schema.withDecodingDefaultKey(Effect.succeed(["iOS", "Android"] as const))),
      /** What the launch query has to contain, all of it. */
      query: Schema.Record(Schema.String, Schema.String).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed({})),
      ),
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});

/** Project-relative POSIX path that stays strictly inside the project root. */
const projectRelPath = nonEmpty
  .check(
    Schema.makeFilter((raw) => {
      if (hasControlChar(raw)) return "cannot contain control characters";
      if (raw.includes("\\")) return 'use "/" instead of "\\\\"';
      if (posix.isAbsolute(raw) || WINDOWS_DRIVE.test(raw)) {
        return "must be a path relative to the project";
      }
      const norm = posix.normalize(raw).replace(/\/+$/, "");
      if (norm === "" || norm === "." || norm === ".." || norm.startsWith("../")) {
        return "must stay inside the project folder";
      }
      return true;
    }),
  )
  .pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({
        decode: (path) => posix.normalize(path).replace(/\/+$/, ""),
        encode: (path) => path,
      }),
    ),
  );

/** Project-relative module path retaining its required `"./"` prefix while enforcing root containment. */
const projectRelModulePath = Schema.String.check(
  Schema.isPattern(/^\.\/./, { message: 'start with "./"' }),
)
  .pipe(
    Schema.decodeTo(
      projectRelPath,
      SchemaTransformation.transform({
        decode: (path) => path,
        encode: (path) => (path.startsWith("./") ? path : `./${path}`),
      }),
    ),
  )
  .pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({
        decode: (path) => `./${path}`,
        encode: (path) => path.replace(/^\.\//, ""),
      }),
    ),
  );

/** Validated project display/package name that cannot be `"."`, `".."`, or contain path separators. */
const projectName = nonEmpty.check(
  Schema.makeFilter((raw) => {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed === "." || trimmed === "..") {
      return 'must not be empty, ".", or ".."';
    }
    if (hasControlChar(raw) || raw.includes("/") || raw.includes("\\")) {
      return "must not contain path separators or control characters";
    }
    return true;
  }),
);

/** Files with licence texts, relative to the project, for what brings none of its own. */
const licenses = Schema.Struct({
  /** By the name of the npm package. */
  packages: Schema.Record(Schema.String, projectRelPath).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
  /** Patterns relative to the assets folder; the first entry that matches an asset applies. */
  assets: Schema.Array(
    Schema.Struct({
      include: Schema.Array(nonEmpty).check(Schema.isMinLength(1)),
      file: projectRelPath,
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});

const pluginEntry = Schema.Struct({
  /** `./plugins/x.ts` (relative to the project), the name of an installed package, or `@takten/...`. */
  use: nonEmpty,
  /** Checked by the plugin's own `Config`. */
  config: Schema.Record(Schema.String, Schema.Unknown).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
});

const scenePath = projectRelPath.check(Schema.isEndingWith(".scene"));

const tableName = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_]*$/, {
    message: "use letters, digits and _ starting with a letter",
  }),
);

const localeTag = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, {
    message: "use a locale tag with letters, digits, - and _ (no path separators)",
  }),
);

const WINDOWS_DRIVE = /^[A-Za-z]:/;

const IGNORED_PATH_SEGMENTS = new Set(["dist", "node_modules"]);

/** Project-relative POSIX path without hidden (`.`-prefixed) or ignored (`dist`, `node_modules`) segments, matching session discovery. */
const managedRelPath = projectRelPath.check(
  Schema.makeFilter((norm) => {
    for (const segment of norm.split("/")) {
      if (segment.startsWith(".")) {
        return 'cannot contain hidden path segments starting with "."';
      }
      if (IGNORED_PATH_SEGMENTS.has(segment)) {
        return `cannot contain ignored folder "${segment}"`;
      }
    }
    return true;
  }),
);

const isSameOrInside = (path: string, dir: string): boolean => {
  const normPath = posix.normalize(path).replace(/\/+$/, "");
  const normDir = posix.normalize(dir).replace(/\/+$/, "");
  if (normDir === "." || normDir === "") return true;
  return normPath === normDir || normPath.startsWith(`${normDir}/`);
};

const i18nConfig = Schema.Struct({
  /** Folder holding `<locale>.messages` files, relative to the project. Default `"locales"`. */
  dir: managedRelPath.pipe(Schema.withDecodingDefaultKey(Effect.succeed("locales"))),
  /** Source language tag (e.g. `"zh-CN"`, `"en"`). Compiled into the main package. */
  source: localeTag,
  /** Target translation locales (each reads `<dir>/<locale>.messages`). */
  locales: Schema.Array(localeTag).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** Per-target compliance/copy overlays: `{ wechat: { "zh-CN": "locales/zh-CN.wechat.messages" } }`. */
  targetOverlays: Schema.optionalKey(
    Schema.Struct({
      web: Schema.optionalKey(Schema.Record(localeTag, managedRelPath)),
      wechat: Schema.optionalKey(Schema.Record(localeTag, managedRelPath)),
      douyin: Schema.optionalKey(Schema.Record(localeTag, managedRelPath)),
      native: Schema.optionalKey(Schema.Record(localeTag, managedRelPath)),
    }),
  ),
  /** Optional runtime module that calls `defineI18n`, relative to the project (e.g. `"src/messages.ts"`). */
  module: Schema.optionalKey(projectRelPath),
});

const tablesObject = Schema.Struct({
  /** Folder holding `<tableName>.csv` files, relative to the project. Default `"tables"`. */
  dir: managedRelPath.pipe(Schema.withDecodingDefaultKey(Effect.succeed("tables"))),
  /** Schema definition module calling `defineDatabase`, relative to the project (e.g. `"src/tables.ts"`). */
  schema: projectRelPath,
  /** Optional runtime module, relative to the project. */
  module: Schema.optionalKey(projectRelPath),
});

/** A string is short for `{ "dir": "tables", "schema": "..." }`. */
const tablesConfig = Schema.Union([
  tablesObject,
  projectRelPath.pipe(
    Schema.decodeTo(
      Schema.toType(tablesObject),
      SchemaTransformation.transform({
        decode: (schema) => ({ dir: "tables", schema }),
        encode: ({ schema }) => schema,
      }),
    ),
  ),
]);

const subpackageObject = Schema.Struct({
  /** Patterns relative to the assets folder. An asset belongs to the first subpackage that matches. */
  assets: Schema.Array(nonEmpty).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** Relative to the project. Their data is not in the code. */
  scenes: Schema.Array(scenePath).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** Names of tables from `tables.schema` loaded on demand from `@table/<name>.json`. */
  tables: Schema.Array(tableName).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** Translation locales loaded on demand from `@locale/<locale>.json` (never the source locale). */
  locales: Schema.Array(localeTag).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** Mini games download it from `remoteUrl`, and it does not count for the size of their packages. */
  remote: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
}).check(
  Schema.makeFilter(
    ({ assets, scenes, tables, locales }) =>
      assets.length + scenes.length + tables.length + locales.length > 0 || "is empty",
  ),
);

/** A list of patterns is short for `{ "assets": [...] }`. */
const subpackage = Schema.Union([
  subpackageObject,
  Schema.Array(nonEmpty).pipe(
    Schema.decodeTo(
      Schema.toType(subpackageObject),
      SchemaTransformation.transform({
        decode: (assets) => ({
          assets,
          scenes: [] as readonly string[],
          tables: [] as readonly string[],
          locales: [] as readonly string[],
          remote: false as boolean,
        }),
        encode: ({ assets }) => assets,
      }),
    ),
  ),
]);

const START_TEXT_KEYS = [
  "loading",
  "network",
  "server",
  "storage",
  "retrying",
  "brokenFile",
  "failed",
  "oldSystem",
  "oldApp",
  "noWebGL2",
  "noWebGPU",
  "retry",
  "playAnyway",
] as const;

/** The keys are `StartText` of `@takten/platform`; the build has their English and Chinese texts. */
const startTexts = Schema.Struct({
  loading: nonEmpty,
  network: nonEmpty,
  server: nonEmpty,
  storage: nonEmpty,
  retrying: nonEmpty,
  brokenFile: nonEmpty,
  failed: nonEmpty,
  oldSystem: nonEmpty,
  oldApp: nonEmpty,
  noWebGL2: nonEmpty,
  noWebGPU: nonEmpty,
  retry: nonEmpty,
  playAnyway: nonEmpty,
});
export type StartTexts = (typeof startTexts)["Type"];

const partialStartTexts = Schema.Struct({
  loading: Schema.optionalKey(nonEmpty),
  network: Schema.optionalKey(nonEmpty),
  server: Schema.optionalKey(nonEmpty),
  storage: Schema.optionalKey(nonEmpty),
  retrying: Schema.optionalKey(nonEmpty),
  brokenFile: Schema.optionalKey(nonEmpty),
  failed: Schema.optionalKey(nonEmpty),
  oldSystem: Schema.optionalKey(nonEmpty),
  oldApp: Schema.optionalKey(nonEmpty),
  noWebGL2: Schema.optionalKey(nonEmpty),
  noWebGPU: Schema.optionalKey(nonEmpty),
  retry: Schema.optionalKey(nonEmpty),
  playAnyway: Schema.optionalKey(nonEmpty),
});

/** Languages whose texts the build has. */
export const START_LANGUAGES = ["en", "zh-CN"] as const;

const color = Schema.String.check(
  Schema.isPattern(/^#[\da-f]{6}$/i, { message: 'use a color like "#1a2b3c"' }),
);

const START_SCREEN_IMAGE_EXT = /\.(?:svg|png|webp|jpe?g|ico)$/i;

const startScreenAssetPath = nonEmpty.check(
  Schema.makeFilter((value) => {
    const normalized = value.replaceAll("\\", "/");
    if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
      return "must be a project-relative file path";
    }
    if (normalized.split("/").includes("..")) {
      return 'must not contain ".." path segments';
    }
    if (!START_SCREEN_IMAGE_EXT.test(normalized)) {
      return "must be an image file (.svg, .png, .webp, .jpg, .jpeg, or .ico)";
    }
    return true;
  }),
);

/** Default Takten start-screen palette (matches the official Takten brand mark). */
export const DEFAULT_START_SCREEN_COLORS = {
  background: "#0c1118",
  foreground: "#f1f5f9",
  accent: "#22b8cf",
} as const;

/** What players see until the first picture of the game. */
const startScreen = Schema.Struct({
  background: color.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_START_SCREEN_COLORS.background)),
  ),
  foreground: color.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_START_SCREEN_COLORS.foreground)),
  ),
  /** Accent color (`#rrggbb`) for progress indicator, primary actions, and focus rings. */
  accent: Schema.optionalKey(color),
  /** Display title on the start screen. Omit to use `name`, or set `""` to hide the title. */
  title: Schema.optionalKey(Schema.String),
  /** Optional subtitle or studio line shown beneath the title. */
  subtitle: Schema.optionalKey(nonEmpty),
  /** Project-relative or assets-relative path to a splash logo image. */
  logo: Schema.optionalKey(startScreenAssetPath),
  /** Project-relative or assets-relative path to a browser favicon / desktop app icon override. */
  favicon: Schema.optionalKey(startScreenAssetPath),
  /** Project-relative or assets-relative path to a full-bleed splash background image. */
  backgroundImage: Schema.optionalKey(startScreenAssetPath),
  /** Show the subtle Takten engine badge at the bottom of the default start screen. */
  engineBadge: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /** Show the localized loading status label and percentage under the progress bar. */
  showProgressText: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /** Delay in ms before revealing the loading UI so fast local starts do not flash. */
  appearDelayMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5000 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(200)),
  ),
  /** Minimum display duration in ms before fading out once the first frame renders. */
  minDisplayMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10000 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(0)),
  ),
  /**
   * The languages of the game, the one first that is for everybody else, with the texts that differ from those of the
   * build. A language the build does not have needs all of them.
   */
  texts: Schema.Record(nonEmpty, partialStartTexts)
    .check(Schema.makeFilter((texts) => Object.keys(texts).length > 0 || "needs a language"))
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed({ en: {}, "zh-CN": {} }))),
  /** A module that exports `startScreen`, see `StartScreen` of `@takten/platform`. Relative to the project. */
  use: Schema.optionalKey(projectRelModulePath),
});

const remoteUrlSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return "use a URL with https://";
      }
    } catch {
      return "use a URL with https://";
    }
    return !/[?#]/.test(value) || "cannot have ? or #";
  }),
).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (url) => (url.endsWith("/") ? url : `${url}/`),
      encode: (url) => url,
    }),
  ),
);

const pinnedVersionTag = nonEmpty.check(
  Schema.makeFilter((value) => {
    if (value.toLowerCase() === "latest") {
      return 'must pin an explicit version tag (":latest" is not allowed)';
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
      return "must be a valid Docker image tag (letters, digits, '.', '_' and '-')";
    }
    return true;
  }),
);

const OCI_REGISTRY_SEGMENT =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*(?::\d{1,5})?$/;
const OCI_REPO_SEGMENT = /^[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*$/;
const OCI_TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const OCI_DIGEST_PATTERN = /@sha256:[a-f0-9]{64}$/;

const pinnedImageRef = nonEmpty.check(
  Schema.makeFilter((value) => {
    if (hasControlChar(value) || /\s/.test(value)) {
      return "cannot contain whitespace or control characters";
    }
    if (value.startsWith("-")) {
      return 'cannot start with "-" (must be a valid OCI image reference)';
    }

    let rest = value;
    const digestMatch = OCI_DIGEST_PATTERN.exec(rest);
    const hasDigest = digestMatch !== null;
    if (hasDigest) {
      rest = rest.slice(0, digestMatch.index);
    }

    const lastSlash = rest.lastIndexOf("/");
    const lastColon = rest.lastIndexOf(":");
    const hasTag = lastColon > lastSlash;
    if (!hasDigest && !hasTag) {
      return 'must include an explicit tag or "@sha256:..." digest';
    }
    if (hasTag) {
      const tag = rest.slice(lastColon + 1);
      if (tag.length === 0 || tag.toLowerCase() === "latest") {
        return 'must pin an explicit tag or digest (":latest" is not allowed)';
      }
      if (!OCI_TAG_PATTERN.test(tag)) {
        return `invalid Docker image tag "${tag}"`;
      }
      rest = rest.slice(0, lastColon);
    }

    if (rest.length === 0 || rest.startsWith("/") || rest.endsWith("/")) {
      return "must be a valid OCI image reference";
    }
    const parts = rest.split("/");
    const first = parts[0]!;
    const hasRegistry =
      parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost");
    const repoParts = hasRegistry ? parts.slice(1) : parts;
    if (hasRegistry && !OCI_REGISTRY_SEGMENT.test(first)) {
      return `invalid OCI registry host "${first}"`;
    }
    if (repoParts.length === 0 || repoParts.some((seg) => !OCI_REPO_SEGMENT.test(seg))) {
      return "must be a valid lowercase OCI repository path";
    }
    return true;
  }),
);

const SUPPORTED_POSTGRES_MAJORS = new Set([15, 16, 17, 18]);

const postgresVersionTag = pinnedVersionTag.check(
  Schema.makeFilter((value) => {
    const match = /^(\d+)(?:[.-]|$)/.exec(value);
    const major = match ? Number(match[1]) : NaN;
    if (!SUPPORTED_POSTGRES_MAJORS.has(major)) {
      return `supported Postgres major versions are 15, 16, 17, and 18 (got "${value}")`;
    }
    return true;
  }),
);

const dbIdentifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/, {
    message: "use letters, digits, _ and - starting with a letter or _",
  }),
);

const s3BucketName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, {
    message: "must be a valid lowercase S3 bucket name (3-63 chars, letters/digits/-)",
  }),
);

const memoryLimit = Schema.String.check(
  Schema.isPattern(/^\d+[bkmgBKMG]?$/, {
    message: 'use a Docker memory limit like "256m" or "1g"',
  }),
);

const containerPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));

const serviceNamePattern = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/, {
    message: "use lowercase letters, digits and - starting with a letter",
  }),
);

const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

const envRecord = Schema.Record(Schema.String, Schema.String).check(
  Schema.makeFilter((record) => {
    for (const key of Object.keys(record)) {
      if (!ENV_KEY_PATTERN.test(key)) {
        return { path: [key], issue: "use UPPER_SNAKE_CASE environment variable names" };
      }
    }
    return true;
  }),
);

const FORBIDDEN_INJECT_ENV_PREFIXES = ["LD_", "DYLD_", "BUN_", "NODE_", "DOCKER_"] as const;
const FORBIDDEN_INJECT_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
]);

const safeInjectEnvRecord = Schema.Record(Schema.String, Schema.String).check(
  Schema.makeFilter((record) => {
    for (const key of Object.keys(record)) {
      if (!ENV_KEY_PATTERN.test(key)) {
        return { path: [key], issue: "use UPPER_SNAKE_CASE environment variable names" };
      }
      if (
        FORBIDDEN_INJECT_ENV_KEYS.has(key) ||
        FORBIDDEN_INJECT_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
      ) {
        return {
          path: [key],
          issue: `cannot override protected host environment variable "${key}"`,
        };
      }
    }
    return true;
  }),
);

const containerVolumePath = nonEmpty.check(
  Schema.makeFilter((value) => {
    if (
      hasControlChar(value) ||
      value.includes("\\") ||
      value.includes(",") ||
      value.includes(":")
    ) {
      return "must be a clean POSIX container path without commas, colons, or control characters";
    }
    if (!value.startsWith("/") || value === "/") {
      return 'must be an absolute non-root container path starting with "/"';
    }
    const norm = posix.normalize(value);
    if (
      norm === "/" ||
      norm.startsWith("/var/run/docker.sock") ||
      value.split("/").includes("..")
    ) {
      return "cannot target root, parent segments, or docker.sock";
    }
    return true;
  }),
);

const postgresServiceConfig = Schema.Struct({
  version: postgresVersionTag.pipe(Schema.withDecodingDefaultKey(Effect.succeed("17-alpine"))),
  database: dbIdentifier.pipe(Schema.withDecodingDefaultKey(Effect.succeed("game_dev"))),
  user: dbIdentifier.pipe(Schema.withDecodingDefaultKey(Effect.succeed("game"))),
  initSql: Schema.optionalKey(projectRelPath),
  memoryLimit: memoryLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed("512m"))),
});

const redisServiceConfig = Schema.Struct({
  version: pinnedVersionTag.pipe(Schema.withDecodingDefaultKey(Effect.succeed("7.4-alpine"))),
  memoryLimit: memoryLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed("256m"))),
});

const rustfsServiceConfig = Schema.Struct({
  version: pinnedVersionTag.pipe(Schema.withDecodingDefaultKey(Effect.succeed("1.0.4"))),
  buckets: Schema.Array(s3BucketName).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  memoryLimit: memoryLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed("512m"))),
});

const customServiceProbe = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("tcp"),
    portKey: nonEmpty,
  }),
  Schema.Struct({
    kind: Schema.Literal("http"),
    portKey: nonEmpty,
    path: Schema.String.check(Schema.isStartingWith("/")),
    expectedStatus: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(200)),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("exec"),
    command: Schema.Array(nonEmpty).check(Schema.isMinLength(1)),
  }),
]);

const customServiceConfig = Schema.Struct({
  image: pinnedImageRef,
  ports: Schema.Record(serviceNamePattern, containerPort).check(
    Schema.makeFilter((ports) => Object.keys(ports).length > 0 || "must declare at least one port"),
  ),
  env: envRecord.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  injectEnv: safeInjectEnvRecord.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  command: Schema.optionalKey(Schema.Array(Schema.String)),
  volumePath: Schema.optionalKey(containerVolumePath),
  memoryLimit: memoryLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed("512m"))),
  probe: customServiceProbe,
}).check(
  Schema.makeFilter((custom) => {
    if (
      (custom.probe.kind === "tcp" || custom.probe.kind === "http") &&
      !Object.hasOwn(custom.ports, custom.probe.portKey)
    ) {
      return {
        path: ["probe", "portKey"],
        issue: `port key "${custom.probe.portKey}" is not declared in "ports"`,
      };
    }
    return true;
  }),
);

const BUILTIN_SERVICE_NAMES = new Set(["postgres", "redis", "rustfs"]);

const servicesConfig = Schema.Struct({
  postgres: Schema.optionalKey(postgresServiceConfig),
  redis: Schema.optionalKey(redisServiceConfig),
  rustfs: Schema.optionalKey(rustfsServiceConfig),
  custom: Schema.optionalKey(
    Schema.Record(serviceNamePattern, customServiceConfig).check(
      Schema.makeFilter((custom) => {
        for (const name of Object.keys(custom)) {
          if (BUILTIN_SERVICE_NAMES.has(name)) {
            return {
              path: [name],
              issue: `"${name}" is a built-in service preset and cannot be declared under "custom"`,
            };
          }
        }
        return true;
      }),
    ),
  ),
});

const RESERVED_ROUTE_PREFIXES = ["/_engine", "/_editor", "/code", "/assets"] as const;

const routePrefix = nonEmpty
  .check(
    Schema.makeFilter((raw) => {
      if (hasControlChar(raw) || /\s/.test(raw)) {
        return "cannot contain whitespace or control characters";
      }
      if (raw.includes("\\")) return 'use "/" instead of "\\\\"';
      if (!raw.startsWith("/")) return 'must start with "/"';
      if (/[?#]/.test(raw)) return "cannot contain ? or #";
      const segments = raw.split("/");
      if (segments.includes("..") || segments.includes(".")) {
        return "cannot contain '.' or '..' path segments";
      }
      if (!/^[/a-zA-Z0-9._~-]+$/.test(raw)) return "use URL-safe path segments";
      if (raw.includes("//")) return 'cannot contain "//"';
      return true;
    }),
  )
  .pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({
        decode: (path) => (path.length > 1 ? path.replace(/\/+$/, "") : path),
        encode: (path) => path,
      }),
    ),
  );

const routePrefixesConflict = (a: string, b: string): boolean => {
  if (a === b) return true;
  if (a === "/" || b === "/") return true;
  return b.startsWith(`${a}/`) || a.startsWith(`${b}/`);
};

const DEFAULT_CLOUDFLARE_COMPATIBILITY_DATE = "2026-01-01";
const CLOUDFLARE_SECRET_VAR_PATTERN =
  /(?:^|_)(?:secret|token|password|passwd|private_?key|api_?key|credential)(?:$|_)/i;

const cloudflareBindingName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/, {
    message: "use a valid JavaScript identifier for binding names",
  }),
);

const cloudflareDurableObjectBinding = Schema.Struct({
  binding: cloudflareBindingName,
  className: cloudflareBindingName,
  scriptName: Schema.optionalKey(nonEmpty),
  storage: Schema.optionalKey(Schema.Literals(["sqlite", "legacy"])),
  migrationTag: Schema.optionalKey(nonEmpty),
});

const cloudflareD1Binding = Schema.Struct({
  binding: cloudflareBindingName,
  databaseName: nonEmpty,
  databaseId: Schema.optionalKey(nonEmpty),
});

const cloudflareR2Binding = Schema.Struct({
  binding: cloudflareBindingName,
  bucketName: nonEmpty,
});

const cloudflareKvBinding = Schema.Struct({
  binding: cloudflareBindingName,
  id: Schema.optionalKey(nonEmpty),
});

const cloudflareBindings = Schema.Struct({
  durableObjects: Schema.Array(cloudflareDurableObjectBinding).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  d1: Schema.Array(cloudflareD1Binding).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  r2: Schema.Array(cloudflareR2Binding).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  kv: Schema.Array(cloudflareKvBinding).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  vars: Schema.Record(cloudflareBindingName, Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
}).check(
  Schema.makeFilter((bindings) => {
    const issues: Schema.FilterIssue[] = [];
    for (const key of Object.keys(bindings.vars)) {
      if (CLOUDFLARE_SECRET_VAR_PATTERN.test(key)) {
        issues.push({
          path: ["vars", key],
          issue:
            "secrets must not be configured in takten.json bindings.vars; use Cloudflare runtime secrets (`wrangler secret put`)",
        });
      }
    }
    return issues;
  }),
);

const cloudflareTarget = Schema.Struct({
  name: Schema.optionalKey(
    Schema.String.check(
      Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/, {
        message: "use lowercase letters, digits, and hyphens (1-63 chars)",
      }),
    ),
  ),
  compatibilityDate: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/, { message: 'use "YYYY-MM-DD" date format' }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_CLOUDFLARE_COMPATIBILITY_DATE))),
  compatibilityFlags: Schema.Array(nonEmpty).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  mode: Schema.Literals(["auto", "static", "fullstack", "worker"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("auto" as const)),
  ),
  plan: Schema.Literals(["free", "paid"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("free" as const)),
  ),
  notFoundHandling: Schema.Literals(["none", "single-page-application", "404-page"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("single-page-application" as const)),
  ),
  coopCoep: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  bindings: cloudflareBindings.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});

const DEFAULT_SERVER_WATCH_DIRS = ["src/server", "src/api", "src/shared"] as const;

const registration = Schema.Struct({
  https: Schema.optionalKey(Schema.Array(Schema.String)),
  wss: Schema.optionalKey(Schema.Array(Schema.String)),
});
const serverConfig = Schema.Struct({
  regions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        region: Schema.String,
        apiOrigin: Schema.optionalKey(Schema.String),
        allowedRoomOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
        registration: Schema.optionalKey(
          Schema.Struct({
            wechat: Schema.optionalKey(registration),
            douyin: Schema.optionalKey(registration),
          }),
        ),
      }),
    ),
  ),
  /** Portable module exporting the host and client configuration for predicted replication. */
  prediction: Schema.optionalKey(projectRelPath),
  entry: projectRelPath.pipe(Schema.withDecodingDefaultKey(Effect.succeed("src/server/main.ts"))),
  apiEntry: Schema.optionalKey(projectRelPath),
  gameEntry: Schema.optionalKey(projectRelPath),
  workerEntry: Schema.optionalKey(projectRelPath),
  migrationsDir: projectRelPath.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("db/migrations")),
  ),
  apiPrefix: routePrefix.pipe(Schema.withDecodingDefaultKey(Effect.succeed("/api"))),
  rpcPrefix: routePrefix.pipe(Schema.withDecodingDefaultKey(Effect.succeed("/rpc"))),
  wsPrefix: routePrefix.pipe(Schema.withDecodingDefaultKey(Effect.succeed("/rooms"))),
  watchDirs: Schema.Array(projectRelPath).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([...DEFAULT_SERVER_WATCH_DIRS])),
  ),
}).check(
  Schema.makeFilter((server) => {
    const issues: Schema.FilterIssue[] = [];
    const prefixes = [
      ["apiPrefix", server.apiPrefix],
      ["rpcPrefix", server.rpcPrefix],
      ["wsPrefix", server.wsPrefix],
    ] as const;

    for (const [key, value] of prefixes) {
      for (const reserved of RESERVED_ROUTE_PREFIXES) {
        if (routePrefixesConflict(value, reserved)) {
          issues.push({
            path: [key],
            issue: `cannot equal or overlap reserved engine route prefix "${reserved}"`,
          });
          break;
        }
      }
    }

    for (let i = 0; i < prefixes.length; i++) {
      for (let j = i + 1; j < prefixes.length; j++) {
        const [keyA, valA] = prefixes[i]!;
        const [keyB, valB] = prefixes[j]!;
        if (routePrefixesConflict(valA, valB)) {
          issues.push({
            path: [keyB],
            issue: `cannot equal or share a path prefix with "${keyA}" ("${valA}")`,
          });
        }
      }
    }

    return issues;
  }),
);

const configSchema = Schema.Struct({
  $schema: Schema.optionalKey(Schema.String),
  name: projectName,
  entry: nonEmpty.pipe(Schema.withDecodingDefaultKey(Effect.succeed("src/main.ts"))),
  assets: nonEmpty.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_ASSETS))),
  /**
   * Name to what is in it; the rest is in the main package. Games load one with `platform.loadSubpackage(name)`.
   */
  subpackages: Schema.Record(
    Schema.String.check(
      Schema.isPattern(/^[A-Za-z][\w-]*$/, { message: "use letters, digits, - and _" }),
    ),
    subpackage,
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  /** The folder on the game's own server with the files of remote subpackages. */
  remoteUrl: Schema.optionalKey(remoteUrlSchema),
  /** A project-relative layout or a definition exported by the game entry. */
  startScene: Schema.Union([
    scenePath,
    Schema.Struct({
      id: nonEmpty.check(Schema.isTrimmed()),
      params: Schema.optionalKey(Schema.Json),
    }),
  ]).pipe(Schema.withDecodingDefaultKey(Effect.succeed("scenes/main.scene"))),
  orientation: Schema.Literals(["landscape", "portrait"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("landscape" as const)),
  ),
  /** Editor camera frame in logical pixels. Web containment also uses this aspect ratio. */
  viewSize: Schema.Struct({
    width: Schema.Finite.check(Schema.isGreaterThan(0)),
    height: Schema.Finite.check(Schema.isGreaterThan(0)),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ width: 1280, height: 720 }))),
  /**
   * The script mini-game hosts run apart from the game to read friends' scores: `./src/x.ts` (relative to
   * the project) or `@takten/platform-services/open-data`.
   */
  openDataContext: Schema.optionalKey(
    Schema.String.check(
      Schema.isPattern(/^(?:\.\/|@takten\/)./, { message: 'start with "./" or "@takten/"' }),
    ),
  ),
  startScreen: startScreen.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  targets: Schema.Struct({
    web: Schema.optionalKey(
      Schema.Struct({
        fit: Schema.optionalKey(Schema.Literals(["fill", "contain"])),
        /** Minimum usable game surface at startup, in CSS pixels. */
        minimumViewport: Schema.optionalKey(
          Schema.Struct({
            width: Schema.Int.check(Schema.isGreaterThan(0)),
            height: Schema.Int.check(Schema.isGreaterThan(0)),
          }),
        ),
        /** Project budgets for web builds, in bytes. Exceeding emits a warning (no hard host limit). */
        budgets: Schema.optionalKey(
          Schema.Struct({
            main: Schema.optionalKey(bytes),
            total: Schema.optionalKey(bytes),
          }),
        ),
      }),
    ),
    wechat: Schema.optionalKey(wechat),
    douyin: Schema.optionalKey(miniGame),
    native: Schema.optionalKey(Schema.Record(Schema.String, Schema.Never)),
    cloudflare: Schema.optionalKey(cloudflareTarget),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  licenses: licenses.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  i18n: Schema.optionalKey(i18nConfig),
  tables: Schema.optionalKey(tablesConfig),
  server: Schema.optionalKey(serverConfig),
  services: Schema.optionalKey(servicesConfig),
  plugins: Schema.Array(pluginEntry).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
}).check(
  Schema.makeFilter((config) => {
    const issues: Schema.FilterIssue[] = [];
    const { subpackages, startScene, targets, remoteUrl, i18n, tables, assets } = config;
    const assetsNorm = posix.normalize(assets).replace(/\/+$/, "");
    for (const [language, texts] of Object.entries(config.startScreen.texts)) {
      if ((START_LANGUAGES as readonly string[]).includes(language)) continue;
      const missing = START_TEXT_KEYS.filter((key) => texts[key] === undefined);
      if (missing.length === 0) continue;
      issues.push({
        path: ["startScreen", "texts", language],
        issue: `the build has no texts in this language, so it needs ${missing.join(", ")}`,
      });
    }
    if (i18n) {
      if (isSameOrInside(i18n.dir, assetsNorm) || isSameOrInside(assetsNorm, i18n.dir)) {
        issues.push({
          path: ["i18n", "dir"],
          issue: `cannot overlap the assets folder "${assets}" (raw message catalogs must not ship as assets)`,
        });
      }
      const seenLocales = new Set<string>();
      for (const [i, locale] of i18n.locales.entries()) {
        if (locale === i18n.source) {
          issues.push({
            path: ["i18n", "locales", i],
            issue: `"${locale}" is already the source language`,
          });
        } else if (seenLocales.has(locale)) {
          issues.push({
            path: ["i18n", "locales", i],
            issue: `"${locale}" is listed more than once`,
          });
        }
        seenLocales.add(locale);
      }
      const knownLocales = new Set([i18n.source, ...i18n.locales]);
      for (const [targetName, overlays] of Object.entries(i18n.targetOverlays ?? {})) {
        if (!overlays) continue;
        for (const [locale, file] of Object.entries(overlays)) {
          if (!knownLocales.has(locale)) {
            issues.push({
              path: ["i18n", "targetOverlays", targetName, locale],
              issue: `"${locale}" is neither i18n.source ("${i18n.source}") nor in i18n.locales`,
            });
          }
          if (isSameOrInside(file, assetsNorm)) {
            issues.push({
              path: ["i18n", "targetOverlays", targetName, locale],
              issue: `cannot live inside the assets folder "${assets}" (raw overlays must not ship as assets)`,
            });
          }
          if (!file.endsWith(".messages")) {
            issues.push({
              path: ["i18n", "targetOverlays", targetName, locale],
              issue: 'must end with ".messages"',
            });
          }
          if (!isSameOrInside(file, i18n.dir) || file === i18n.dir) {
            issues.push({
              path: ["i18n", "targetOverlays", targetName, locale],
              issue: `must live inside i18n.dir ("${i18n.dir}")`,
            });
          }
        }
      }
    }
    if (tables) {
      if (isSameOrInside(tables.dir, assetsNorm) || isSameOrInside(assetsNorm, tables.dir)) {
        issues.push({
          path: ["tables", "dir"],
          issue: `cannot overlap the assets folder "${assets}" (raw CSV tables must not ship as assets)`,
        });
      }
    }
    if (config.server) {
      if (
        isSameOrInside(config.server.migrationsDir, assetsNorm) ||
        isSameOrInside(assetsNorm, config.server.migrationsDir)
      ) {
        issues.push({
          path: ["server", "migrationsDir"],
          issue: `cannot overlap the assets folder "${assets}" (migration SQL files must not ship as assets)`,
        });
      }
    }
    const takenScenes = new Map<string, string>();
    if (typeof startScene === "string") {
      takenScenes.set(startScene, "starts the game, so it has to be in the main package");
    }
    const takenTables = new Map<string, string>();
    const takenLocales = new Map<string, string>();
    if (i18n) {
      takenLocales.set(i18n.source, "is the source language, so it has to be in the main package");
    }
    for (const [name, { scenes, tables: subTables, locales: subLocales, remote }] of Object.entries(
      subpackages,
    )) {
      if (remote && remoteUrl === undefined) {
        issues.push({
          path: ["subpackages", name, "remote"],
          issue: `needs "remoteUrl" (set "remoteUrl" in takten.json, ${REMOTE_URL_ENV}, or --remote-url), where the files of this subpackage will be`,
        });
      }
      for (const [i, scene] of scenes.entries()) {
        const why = takenScenes.get(scene);
        if (why !== undefined) {
          issues.push({ path: ["subpackages", name, "scenes", i], issue: `${scene} ${why}` });
        }
        takenScenes.set(scene, `is already in the subpackage "${name}"`);
      }
      for (const [i, table] of subTables.entries()) {
        if (!tables) {
          issues.push({
            path: ["subpackages", name, "tables", i],
            issue: `needs "tables" in takten.json`,
          });
        }
        const why = takenTables.get(table);
        if (why !== undefined) {
          issues.push({ path: ["subpackages", name, "tables", i], issue: `"${table}" ${why}` });
        }
        takenTables.set(table, `is already in the subpackage "${name}"`);
      }
      for (const [i, locale] of subLocales.entries()) {
        if (!i18n) {
          issues.push({
            path: ["subpackages", name, "locales", i],
            issue: `needs "i18n" in takten.json`,
          });
        } else {
          const why = takenLocales.get(locale);
          if (why !== undefined) {
            issues.push({
              path: ["subpackages", name, "locales", i],
              issue: `"${locale}" ${why}`,
            });
          } else if (!i18n.locales.includes(locale)) {
            issues.push({
              path: ["subpackages", name, "locales", i],
              issue: `"${locale}" is not listed in "i18n.locales"`,
            });
          }
          takenLocales.set(locale, `is already in the subpackage "${name}"`);
        }
      }
    }
    for (const name of Object.keys(targets.wechat?.preload ?? {})) {
      const sub = Object.hasOwn(subpackages, name) ? subpackages[name] : undefined;
      if (sub && !sub.remote) continue;
      issues.push({
        path: ["targets", "wechat", "preload", name],
        issue: sub
          ? `"${name}" is remote, and WeChat only preloads what is in its package`
          : `"${name}" is not in "subpackages"`,
      });
    }
    return issues;
  }),
);

export type PluginEntry = (typeof pluginEntry)["Type"];
export type I18nConfig = (typeof i18nConfig)["Type"];
export type TablesConfig = (typeof tablesConfig)["Type"];
export type ServerConfig = (typeof serverConfig)["Type"];
export type PostgresServiceConfig = (typeof postgresServiceConfig)["Type"];
export type RedisServiceConfig = (typeof redisServiceConfig)["Type"];
export type RustfsServiceConfig = (typeof rustfsServiceConfig)["Type"];
export type CustomServiceProbe = (typeof customServiceProbe)["Type"];
export type CustomServiceConfig = (typeof customServiceConfig)["Type"];
export type ServicesConfig = (typeof servicesConfig)["Type"];
export type ProjectConfig = (typeof configSchema)["Type"];
/** Effect Schema describing `takten.json`. */
export const projectConfigSchema = configSchema;
export type MiniGameConfig = (typeof miniGame)["Type"];
export type WechatConfig = (typeof wechat)["Type"];

export interface Project {
  /** Absolute, like every path below. */
  readonly root: string;
  readonly config: ProjectConfig;
  readonly entry: string;
  readonly assetsDir: string;
}

export const configFile = (root: string): string => join(root, "takten.json");

async function kindOf(path: string): Promise<"file" | "dir" | undefined> {
  try {
    return (await stat(path)).isDirectory() ? "dir" : "file";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function applyProjectOverrides(json: unknown, file: string, overrides?: ProjectOverrides): unknown {
  if (!isPlainRecord(json)) return json;
  const env = overrides?.env ?? process.env;
  let next: Record<string, unknown> = json;

  const cliRemote = overrides?.remoteUrl;
  const envRemote = env[REMOTE_URL_ENV];
  if (cliRemote !== undefined || envRemote !== undefined) {
    const source = cliRemote !== undefined ? "--remote-url" : REMOTE_URL_ENV;
    const rawValue = cliRemote !== undefined ? cliRemote : envRemote!;
    const trimmed = rawValue.trim();
    if (trimmed === "") {
      const message = `${source} cannot be empty; use a URL with https://`;
      throw new ProblemError(`[project] ${file}: ${message}`, [
        { severity: "error", code: "project", file: "takten.json", path: "/remoteUrl", message },
      ]);
    }
    const decoded = Schema.decodeUnknownResult(remoteUrlSchema)(trimmed, { reportInput: false });
    if (Result.isFailure(decoded)) {
      const { issues } = SchemaIssue.makeFormatterStandardSchemaV1()(decoded.failure.issue);
      const detail = issues.map((item) => item.message).join("; ") || "use a URL with https://";
      const message = `${source}: ${detail}`;
      throw new ProblemError(`[project] ${file}: ${message}`, [
        { severity: "error", code: "project", file: "takten.json", path: "/remoteUrl", message },
      ]);
    }
    next = { ...next, remoteUrl: decoded.success };
  }

  for (const target of MINI_GAME_TARGETS) {
    const cliAppid = overrides?.appid?.[target];
    const envKey = MINI_GAME_APPID_ENV[target];
    const envAppid = env[envKey];
    if (cliAppid === undefined && envAppid === undefined) continue;

    const source = cliAppid !== undefined ? "--appid" : envKey;
    const rawValue = cliAppid !== undefined ? cliAppid : envAppid!;
    const parsed = parseMiniGameAppid(rawValue, target);
    if (parsed.kind !== "valid") {
      const message =
        parsed.kind === "invalid" && parsed.reason === "touristappid"
          ? `${source}: "${parsed.raw}" ("touristappid") is for WeChat Mini Programs and breaks Mini Games; omit it or set a real Mini Game appid`
          : `${source} cannot be empty or whitespace-only; omit it or set a valid ${target} appid`;
      throw new ProblemError(`[project] ${file}: ${message}`, [
        {
          severity: "error",
          code: "project",
          file: "takten.json",
          path: `/targets/${target}/appid`,
          message,
        },
      ]);
    }

    const existingTargets = next.targets;
    if (existingTargets !== undefined && !isPlainRecord(existingTargets)) continue;
    const targetsCopy: Record<string, unknown> = existingTargets ? { ...existingTargets } : {};
    const existingTarget = targetsCopy[target];
    if (existingTarget !== undefined && !isPlainRecord(existingTarget)) continue;
    targetsCopy[target] = { ...existingTarget, appid: parsed.appid };
    next = { ...next, targets: targetsCopy };
  }

  return next;
}

export async function loadProject(dir: string, overrides?: ProjectOverrides): Promise<Project> {
  const root = resolve(dir);
  const file = configFile(root);
  if ((await kindOf(file)) !== "file") {
    throw new Error(`[project] ${file} does not exist; create a project with "takten new <dir>"`);
  }
  let json: unknown;
  try {
    const raw = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await Bun.file(file).bytes());
    json = parseJsonc(raw);
  } catch (cause) {
    const message = `not valid JSONC: ${(cause as Error).message}`;
    throw new ProblemError(
      `[project] ${file} is ${message}`,
      [{ severity: "error", code: "project", message, file: "takten.json" }],
      { cause },
    );
  }
  const effectiveJson = applyProjectOverrides(json, file, overrides);
  const parsed = Schema.decodeUnknownResult(configSchema)(effectiveJson, {
    errors: "all",
    onExcessProperty: "error",
    reportInput: false,
  });
  if (Result.isFailure(parsed)) {
    const { issues } = SchemaIssue.makeFormatterStandardSchemaV1()(parsed.failure.issue);
    const list = issues.map(({ message, path }) => {
      const keys = (path ?? []).map((seg) =>
        typeof seg === "object" && seg !== null && "key" in seg ? seg.key : seg,
      );
      return { message, keys };
    });
    const text = list
      .map(({ message, keys }) =>
        keys.length === 0 ? message : `${keys.map(String).join(".")}: ${message}`,
      )
      .join("\n");
    throw new ProblemError(
      `[project] ${file} is invalid:\n${text}`,
      list.map(({ message, keys }) => ({
        severity: "error",
        code: "project",
        message,
        file: "takten.json",
        ...(keys.length === 0 ? {} : { path: jsonPointer(keys) }),
      })),
    );
  }
  const config = parsed.success;
  const entry = resolve(root, config.entry);
  if ((await kindOf(entry)) !== "file") {
    throw new Error(`[project] ${file}: "entry" points to ${entry}, which is not a file`);
  }
  const assetsDir = resolve(root, config.assets);
  const assetsKind = await kindOf(assetsDir);
  // Only the default folder may be missing: a game without assets has no reason to mention it.
  if (assetsKind === "file" || (!assetsKind && config.assets !== DEFAULT_ASSETS)) {
    throw new Error(`[project] ${file}: "assets" points to ${assetsDir}, which is not a folder`);
  }
  if (assetsKind === "dir") {
    const realAssets = await realpath(assetsDir);
    const overlaps = (a: string, b: string) =>
      a === b || a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
    const checkNoRealOverlap = async (rel: string, pointer: string, label: string) => {
      const target = resolve(root, rel);
      if (!(await kindOf(target))) return;
      const realTarget = await realpath(target);
      if (overlaps(realAssets, realTarget)) {
        throw new ProblemError(
          `[project] ${file}: ${label} ("${rel}") resolves to the same path as assets ("${config.assets}")`,
          [
            {
              severity: "error",
              code: "project",
              file: "takten.json",
              path: pointer,
              message: `${label} cannot overlap the assets folder (including via symlinks)`,
            },
          ],
        );
      }
    };
    if (config.i18n) {
      await checkNoRealOverlap(config.i18n.dir, "/i18n/dir", "i18n.dir");
      for (const [targetName, overlays] of Object.entries(config.i18n.targetOverlays ?? {})) {
        if (!overlays) continue;
        for (const [locale, relFile] of Object.entries(overlays)) {
          await checkNoRealOverlap(
            relFile,
            jsonPointer(["i18n", "targetOverlays", targetName, locale]),
            `i18n.targetOverlays.${targetName}.${locale}`,
          );
        }
      }
    }
    if (config.tables) {
      await checkNoRealOverlap(config.tables.dir, "/tables/dir", "tables.dir");
    }
    if (config.server) {
      await checkNoRealOverlap(
        config.server.migrationsDir,
        "/server/migrationsDir",
        "server.migrationsDir",
      );
    }
  }
  return { root, config, entry, assetsDir };
}

/** Any target can be built; one that `takten.json` does not mention uses the defaults. */
export function miniGameConfig(project: Project, target: MiniGameTarget): MiniGameConfig {
  return project.config.targets[target] ?? Schema.decodeUnknownSync(miniGame)({});
}
