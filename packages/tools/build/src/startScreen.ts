import { join, resolve } from "node:path";
import {
  START_LANGUAGES,
  type MiniGameTarget,
  type PlatformTarget,
  type Project,
  type StartTexts,
} from "@takten/tools-host";

import type { StartConfig } from "./runtime/start/start";
import { resolveBuildSibling } from "./sibling";

const RUNTIME = join(import.meta.dir, "runtime/start");

/** What a mini game gets its platform and its start screen from, as `@project/<name>`. */
export const MINI_GAME_START = "start-screen";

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

function startConfig({ config }: Project, target: PlatformTarget): StartConfig {
  const { background, foreground, texts } = config.startScreen;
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
  return { background, foreground, languages: Object.fromEntries(languages) };
}

/** Imports `startScreen`, and calls `open` with it and what it needs. */
function opening(project: Project, target: PlatformTarget, screen: string, module: string): string {
  const { use } = project.config.startScreen;
  const path =
    use === undefined ? resolveBuildSibling(RUNTIME, screen) : resolve(project.root, use);
  return `import { startScreen } from ${JSON.stringify(path)};
import { open } from ${JSON.stringify(resolveBuildSibling(RUNTIME, module))};
const config = ${JSON.stringify(startConfig(project, target))};`;
}

/**
 * The script in the page itself, which runs before that of the game has arrived. With `dev`, a page that the tools play
 * in has no start screen: they get its errors, and their pictures show the game.
 */
export const webStart = (project: Project, dev = false): string => `
${opening(project, "web", "webScreen.ts", "web.ts")}
${dev ? `if (!new URLSearchParams(location.search).has("play")) ` : ""}open(startScreen, config);
`;

/** Imported before the game, so that errors of its code are shown as well. */
export const miniGameStart = (project: Project, target: MiniGameTarget): string => `
import { ${target}Platform } from "@takten/platform/${target}";
${opening(project, target, "miniGameScreen.ts", "miniGame.ts")}
export const boot = open(${target === "wechat" ? "wx" : "tt"}, ${target}Platform(), startScreen, config);
`;
