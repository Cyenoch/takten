import { extname, isAbsolute, join, relative } from "node:path";
import {
  configFile,
  DEFAULT_START_SCREEN_COLORS,
  ProblemError,
  problemFile,
  readContainedFileBytes,
  resolveContainedFileResult,
  START_LANGUAGES,
  type MiniGameTarget,
  type PlatformTarget,
  type Project,
  type StartTexts,
} from "@takten/tools-host";
import { Result } from "effect";

import { rotationQuery, TOUCH_ONLY } from "./bundle";
import type { StartConfig } from "./runtime/start/start";
import { TAKTEN_FAVICON_DATA_URI } from "./runtime/start/taktenBrand";
import type { ViewportRequirements } from "./runtime/start/webViewport";
import { resolveBuildSibling } from "./sibling";

const RUNTIME = join(import.meta.dir, "runtime/start");

/** Maximum inline byte size for a single start-screen image (`logo`, `favicon`, `backgroundImage`). */
export const MAX_START_SCREEN_IMAGE_BYTES = 512 * 1024;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
};

export type StartScreenImageField = "logo" | "favicon" | "backgroundImage";

export interface ResolvedStartScreenFile {
  readonly absPath: string;
  readonly mime: string;
  readonly bytes: Buffer;
}

const START_SCREEN_MODULE_EXTS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"] as const;

/**
 * Resolves a `startScreen` image path (`logo`, `favicon`, or `backgroundImage`) relative to the
 * project root (or `project.assetsDir` if not found at the root), rejecting path traversal,
 * symlinks, missing files, and unsupported formats with a contextual `ProblemError`.
 */
export function resolveStartScreenFile(
  project: Project,
  relPath: string,
  field: StartScreenImageField,
): ResolvedStartScreenFile {
  const file = problemFile(project, configFile(project.root));
  const path = `/startScreen/${field}`;
  const fail = (message: string): never => {
    throw new ProblemError(message, [
      { severity: "error", code: "start-screen-asset", message, file, path },
    ]);
  };
  const ext = extname(relPath).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (mime === undefined) {
    fail(`startScreen.${field} "${relPath}" must use .svg, .png, .webp, .jpg, .jpeg, or .ico`);
  }

  const assetsRel = relative(project.root, project.assetsDir).replaceAll("\\", "/");
  const assetsInsideProject =
    assetsRel !== "" && assetsRel !== "." && !assetsRel.startsWith("..") && !isAbsolute(assetsRel);
  const normalizedRel = relPath.replaceAll("\\", "/");
  const candidateRels = [
    normalizedRel,
    ...(assetsInsideProject && !normalizedRel.startsWith("/")
      ? [`${assetsRel}/${normalizedRel}`]
      : []),
  ];

  for (const candidateRel of candidateRels) {
    const resolved = resolveContainedFileResult(project.root, candidateRel, {
      allowBackslash: true,
      field: `startScreen.${field}`,
    });
    if (Result.isSuccess(resolved)) {
      const bytes = readContainedFileBytes(resolved.success.realPath);
      return { absPath: join(project.root, resolved.success.relPath), mime: mime!, bytes };
    }
    const { reason } = resolved.failure;
    if (reason === "symlink-path") {
      fail(`startScreen.${field} "${relPath}" must not be a symbolic link`);
    }
    if (reason === "outside-root") {
      fail(`startScreen.${field} "${relPath}" resolves outside the project root`);
    }
    if (reason === "not-found" || reason === "not-a-file" || reason === "not-a-directory") {
      continue;
    }
    fail(resolved.failure.message);
  }
  return fail(
    `startScreen.${field} "${relPath}" was not found under the project root or assets folder`,
  );
}

/** Candidate paths in build order, also used to identify the loading screen in a typechecked game. */
export function startScreenModuleCandidates(use: string): string[] {
  const normalized = use.replaceAll("\\", "/");
  return extname(normalized) !== ""
    ? [normalized]
    : [normalized, ...START_SCREEN_MODULE_EXTS.map((ext) => `${normalized}${ext}`)];
}

/**
 * Resolves `startScreen.use` inside `project.root`, rejecting traversal and symbolic links.
 */
export function resolveStartScreenModule(project: Project, use: string): string {
  const file = problemFile(project, configFile(project.root));
  const path = "/startScreen/use";
  const fail = (message: string): never => {
    throw new ProblemError(message, [
      { severity: "error", code: "start-screen-module", message, file, path },
    ]);
  };
  for (const candidate of startScreenModuleCandidates(use)) {
    const resolved = resolveContainedFileResult(project.root, candidate, {
      allowBackslash: true,
      field: "startScreen.use",
    });
    if (Result.isSuccess(resolved)) {
      return join(project.root, resolved.success.relPath);
    }
    const { reason } = resolved.failure;
    if (reason === "symlink-path") {
      fail(`startScreen.use "${use}" must not be a symbolic link`);
    }
    if (reason === "outside-root") {
      fail(`startScreen.use "${use}" resolves outside the project root`);
    }
    if (reason === "not-a-file") {
      fail(`startScreen.use "${use}" must point to a regular file`);
    }
    if (reason === "not-found") {
      continue;
    }
    fail(resolved.failure.message);
  }
  return fail(`startScreen.use "${use}" was not found inside the project root`);
}

function inlineStartScreenImage(
  project: Project,
  relPath: string,
  field: StartScreenImageField,
): string {
  const { mime, bytes } = resolveStartScreenFile(project, relPath, field);
  if (bytes.byteLength > MAX_START_SCREEN_IMAGE_BYTES) {
    const kib = Math.ceil(bytes.byteLength / 1024);
    const maxKib = Math.floor(MAX_START_SCREEN_IMAGE_BYTES / 1024);
    const message = `startScreen.${field} "${relPath}" is ${kib} KiB; inline start screen images must be at most ${maxKib} KiB`;
    throw new ProblemError(message, [
      {
        severity: "error",
        code: "start-screen-asset",
        message,
        file: problemFile(project, configFile(project.root)),
        path: `/startScreen/${field}`,
      },
    ]);
  }
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

/**
 * Resolves the `<link rel="icon">` href for a web page:
 * `startScreen.favicon` -> `startScreen.logo` -> built-in Takten SVG favicon.
 */
export function resolveWebFaviconHref(project: Project): string {
  const { favicon, logo } = project.config.startScreen;
  if (favicon !== undefined) return inlineStartScreenImage(project, favicon, "favicon");
  if (logo !== undefined) return inlineStartScreenImage(project, logo, "logo");
  return TAKTEN_FAVICON_DATA_URI;
}

/** Absolute paths of configured start-screen image files for watch/rebuild invalidation. */
export function startScreenAssetInputs(project: Project): readonly string[] {
  const { logo, favicon, backgroundImage } = project.config.startScreen;
  const paths: string[] = [];
  if (logo !== undefined) paths.push(resolveStartScreenFile(project, logo, "logo").absPath);
  if (favicon !== undefined) {
    paths.push(resolveStartScreenFile(project, favicon, "favicon").absPath);
  }
  if (backgroundImage !== undefined) {
    paths.push(resolveStartScreenFile(project, backgroundImage, "backgroundImage").absPath);
  }
  return [...new Set(paths)];
}

type Language = (typeof START_LANGUAGES)[number];

const TEXTS: Readonly<Record<Language, StartTexts>> = {
  en: {
    loading: "Loading",
    network: "No connection",
    server: "The server does not answer",
    storage: "The device is out of storage space",
    retrying: "Trying again…",
    brokenFile: "A file of the game is missing or damaged",
    failed: "The game could not start",
    oldSystem: "This system is too old for the game. Update it and try again.",
    oldApp: "This app is too old for the game. Update it and try again.",
    noWebGL2: "This browser has no WebGL2, which the game needs.",
    noWebGPU: "This browser cannot draw with WebGPU, which the game needs.",
    retry: "Try again",
    playAnyway: "Play anyway",
  },
  "zh-CN": {
    loading: "加载中",
    network: "没有网络",
    server: "服务器没有响应",
    storage: "设备的存储空间不足",
    retrying: "正在重试…",
    brokenFile: "游戏文件缺失或损坏",
    failed: "游戏无法启动",
    oldSystem: "手机系统版本太低，无法运行这个游戏。请更新系统后再试。",
    oldApp: "当前应用版本太低，无法运行这个游戏。请更新后再试。",
    noWebGL2: "这个浏览器不支持 WebGL2，无法运行这个游戏。",
    noWebGPU: "这个浏览器不支持 WebGPU，无法运行这个游戏。",
    retry: "重试",
    playAnyway: "直接开始",
  },
};

const MINI_GAME_TEXTS: Readonly<
  Record<MiniGameTarget, Readonly<Record<Language, Partial<StartTexts>>>>
> = {
  wechat: {
    en: {
      oldApp: "This WeChat is too old for the game. Update it and try again.",
      noWebGL2: "This device cannot run the game.",
    },
    "zh-CN": {
      oldApp: "微信版本太低，无法运行这个游戏。请更新微信后再试。",
      noWebGL2: "这台设备不支持这个游戏。",
    },
  },
  douyin: {
    en: {
      oldApp: "This Douyin is too old for the game. Update it and try again.",
      noWebGL2: "This device cannot run the game.",
    },
    "zh-CN": {
      oldApp: "抖音版本太低，无法运行这个游戏。请更新抖音后再试。",
      noWebGL2: "这台设备不支持这个游戏。",
    },
  },
};

const isBuiltIn = (language: string): language is Language => Object.hasOwn(TEXTS, language);

function startConfig(project: Project, target: PlatformTarget): StartConfig {
  const { config } = project;
  const {
    background,
    foreground,
    accent,
    title,
    subtitle,
    logo,
    backgroundImage,
    engineBadge,
    showProgressText,
    appearDelayMs,
    minDisplayMs,
    texts,
    use,
  } = config.startScreen;
  const languages = Object.entries(texts).map(([language, own]) => {
    const builtIn = isBuiltIn(language)
      ? {
          ...TEXTS[language],
          ...(target === "web" || target === "native" ? {} : MINI_GAME_TEXTS[target][language]),
        }
      : {};
    // `takten.json` was checked: other languages have every text.
    return [language, { ...builtIn, ...own } as StartTexts];
  });
  const includeImages = target === "web" || use !== undefined;
  const logoUrl =
    includeImages && logo !== undefined ? inlineStartScreenImage(project, logo, "logo") : undefined;
  const backgroundImageUrl =
    includeImages && backgroundImage !== undefined
      ? inlineStartScreenImage(project, backgroundImage, "backgroundImage")
      : undefined;
  return {
    background,
    foreground,
    accent: accent ?? DEFAULT_START_SCREEN_COLORS.accent,
    title: title ?? config.name,
    ...(subtitle !== undefined && { subtitle }),
    ...(logoUrl !== undefined && { logoUrl }),
    ...(backgroundImageUrl !== undefined && { backgroundImageUrl }),
    engineBadge,
    showProgressText,
    appearDelayMs,
    minDisplayMs,
    languages: Object.fromEntries(languages),
  };
}

/** Imports `startScreen`, and calls `open` with it and what it needs. */
function opening(
  project: Project,
  target: PlatformTarget,
  screen: string,
  module: string,
  entry = "open",
): string {
  const { use } = project.config.startScreen;
  const path =
    use === undefined
      ? resolveBuildSibling(RUNTIME, screen)
      : resolveStartScreenModule(project, use);
  return `import { startScreen } from ${JSON.stringify(path)};
import { ${entry} } from ${JSON.stringify(resolveBuildSibling(RUNTIME, module))};
const config = ${JSON.stringify(startConfig(project, target))};`;
}

/**
 * The script in the page itself, which runs before that of the game has arrived. With `dev`, a page that the tools play
 * in has no start screen: they get its errors, and their pictures show the game.
 */
export function webStart(project: Project, dev = false): string {
  const screen = opening(project, "web", "webScreen.ts", "web.ts");
  const play = `new URLSearchParams(location.search).has("play")`;
  const start = `${dev ? `if (!${play}) ` : ""}open(startScreen, config);`;
  const web = project.config.targets.web;
  if (!web?.minimumViewport) return `\n${screen}\n${start}\n`;
  const viewport = resolveBuildSibling(RUNTIME, "webViewport.ts");
  const { width, height } = project.config.viewSize;
  const requirements: ViewportRequirements = {
    ...web.minimumViewport,
    aspect: web.fit === "contain" ? width / height : null,
    touchQuery: TOUCH_ONLY,
    rotationQuery: rotationQuery(project),
  };
  return `
${screen}
import { waitForViewport, loadGame } from ${JSON.stringify(viewport)};
${dev ? `if (!${play} && !globalThis.__taktenRoomView) ` : ""}await waitForViewport(config, ${JSON.stringify(requirements)});
${start}
loadGame();
`;
}

/** Keep the platform layer and game imports out of the startup screen. */
export const miniGameStart = (project: Project, target: MiniGameTarget): string => `
${opening(project, target, "miniGameScreen.ts", "openScreen.ts", "openScreen")}
const host = ${target === "wechat" ? "wx" : "tt"};
const language = ${target === "wechat" ? "host.getAppBaseInfo?.().language" : "host.getSystemInfoSync().language"};
const opened = openScreen(startScreen, config, language ? [language.replace(/_/g, "-")] : []);
function fail(error) {
  const detail = typeof error === "string" ? error : error?.message;
  opened.show({ status: "failed", problem: { reason: "error", text: opened.texts.failed, detail } });
}
host.onError(fail);
globalThis.__taktenStart = { ...opened, takeOver: () => host.offError(fail) };
`;
