import { platformOf, type PlatformTarget, type Target } from "@takten/tools-host";

import { BROWSER_GLOBALS } from "./browserGlobals";
import { chainIn, originOf } from "./configureOrigin";

/**
 * Stands in for the globals of a device in the process that calls `configure`, and tells errors that ask for one from
 * those that the game has everywhere.
 */

const names = (text: string) => new Set(text.split(" "));

const MINI_GAME = "GameGlobal requestAnimationFrame cancelAnimationFrame";
/** What code finds on a device and not here. Everything else that is not defined is missing there too. */
const LACKING: Readonly<Record<PlatformTarget, ReadonlySet<string>>> = {
  web: BROWSER_GLOBALS,
  wechat: names(`${MINI_GAME} WXWebAssembly`),
  douyin: names(`${MINI_GAME} TTWebAssembly`),
  native: names(""),
};

const fromNetwork = new WeakSet<object>();
/** What was asked of `navigator` in vain, with the lines of the bundle that did. */
const askedOfNavigator = new Map<string, Set<number>>();

interface Position {
  readonly line: number;
  readonly column: number;
}

/** The innermost place of a stack outside of this file. Nearly all code of the game is in one file. */
function positionOf(stack = ""): Position | undefined {
  for (const frame of stack.split("\n")) {
    const [, line, column] = /:(\d+):(\d+)\)?$/.exec(frame) ?? [];
    if (line === undefined || frame.includes(import.meta.path)) continue;
    return { line: Number(line), column: Number(column) };
  }
  return undefined;
}

const unavailable = (what: string) =>
  new Error(`[platform/headless] ${what} needs a device, and a build has none`);

/** `wx` or `tt`: code may keep it in a variable, but use nothing of it. */
const hostApi = (name: string) =>
  new Proxy<Record<PropertyKey, unknown>>(
    {},
    {
      get(own, key) {
        if (typeof key === "symbol" || key in own) return own[key];
        throw unavailable(`${name}.${key}`);
      },
    },
  );

class MemoryStorage {
  readonly #items = new Map<string, string>();
  get length(): number {
    return this.#items.size;
  }
  key(index: number): string | null {
    return [...this.#items.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.#items.get(String(key)) ?? null;
  }
  setItem(key: string, value: string): void {
    this.#items.set(String(key), String(value));
  }
  removeItem(key: string): void {
    this.#items.delete(String(key));
  }
  clear(): void {
    this.#items.clear();
  }
}

/** What the code of a page reads as soon as it is loaded. `platform` does not tell the address. */
function pageGlobals(): object {
  const leave = (name: string) => () => {
    throw unavailable(`location.${name}`);
  };
  const address = new URL("http://localhost/");
  const known: Record<string, unknown> = {
    userAgent: "",
    platform: "",
    language: "en",
    languages: ["en"],
    maxTouchPoints: 0,
  };
  return {
    location: Object.defineProperties(address, {
      // A path is enough there, unlike in a URL.
      href: { get: () => address.toString(), set: leave("href") },
      assign: { value: leave("assign") },
      replace: { value: leave("replace") },
      reload: { value: leave("reload") },
      // Only a URL has it.
      searchParams: { value: undefined },
    }),
    navigator: new Proxy(known, {
      get(own, key) {
        // Code asks for what not every browser has, so this is no error yet.
        if (typeof key === "string" && !(key in own)) {
          const line = positionOf(new Error().stack)?.line;
          const lines = askedOfNavigator.get(key) ?? new Set();
          askedOfNavigator.set(key, line === undefined ? lines : lines.add(line));
        }
        return own[key as string];
      },
    }),
    localStorage: new MemoryStorage(),
    sessionStorage: new MemoryStorage(),
  };
}

/** Whether a `fetch` like this one can work on a device: no network or server here, or a path of the page. */
function canWork(
  platform: PlatformTarget,
  [input]: Parameters<typeof fetch>,
  error: object,
): boolean {
  const { name, code } = error as { name?: unknown; code?: unknown };
  if (name !== "TypeError") return true;
  if (code === "ERR_INVALID_URL")
    return platform === "web" && URL.canParse(String(input), location.href);
  // Of the system. Wrong arguments have one of Node or none.
  return typeof code === "string" && !code.startsWith("ERR_");
}

/** Makes the globals of this process those of `target`, as far as it can. */
export function becomeDevice(target: Target): void {
  const platform = platformOf(target);
  // Those of Node, which browser/mini-game devices lack, and those that work differently here.
  if (platform !== "native") {
    for (const name of ["process", "Buffer", "global", "setImmediate", "clearImmediate"])
      Reflect.deleteProperty(globalThis, name);
  }
  for (const name of ["navigator", "Worker", "alert", "confirm", "prompt"])
    Reflect.deleteProperty(globalThis, name);
  const { fetch } = globalThis;
  Object.assign(globalThis, {
    async fetch(...args: Parameters<typeof fetch>) {
      try {
        return await fetch(...args);
      } catch (error) {
        if (error instanceof Error && canWork(platform, args, error)) fromNetwork.add(error);
        throw error;
      }
    },
    ...(platform === "web" && pageGlobals()),
    ...(platform === "wechat" && { wx: hostApi("wx") }),
    ...(platform === "douyin" && { tt: hostApi("tt") }),
  });
}

/** What was undefined or no function, as names. */
function failedChain(message: string, code: string, { line }: Position): readonly string[] {
  if (message.startsWith("Cannot destructure")) {
    const statement = code
      .split("\n")
      .slice(line - 1)
      .join("\n");
    return chainIn(/\}\s*=\s*([\w$.?]+)/.exec(statement)?.[1] ?? "");
  }
  const [, evaluated] = /\(evaluating '(?:new |[\w$]+ (?:of|in) )?(.+)'\)$/s.exec(message) ?? [];
  const isValue = /^(?:undefined|null) is not /.test(message);
  return chainIn((isValue ? evaluated : undefined) ?? message);
}

function lacksDevice(platform: PlatformTarget, { message, stack }: Error, code: string): boolean {
  const position = positionOf(stack);
  if (!position) return false;
  const lines = code.split("\n").slice(0, position.line);
  const before = [...lines.slice(0, -1), lines.at(-1)?.slice(0, position.column - 1)].join("\n");
  const [root = "", ...rest] = originOf(before, failedChain(message, code, position));
  const isGlobal = root === "globalThis" || root === "self";
  const [name = "", member = ""] = isGlobal ? rest : [root, ...rest];
  if (name === "navigator") return askedOfNavigator.has(member);
  if (isGlobal && LACKING[platform].has(name) && !(name in globalThis)) return true;
  // `navigator` may have come as an argument. The line of a trap can be that of the code before it.
  return [...message.matchAll(/\.([\w$]+)/g)].some(([, asked = ""]) => {
    const asking = askedOfNavigator.get(asked);
    return asking?.has(position.line) || asking?.has(position.line - 1);
  });
}

/** Whether the error is for want of a device, so that it says little about the game. `readCode` gives the bundle. */
export function asksForDevice(target: Target, thrown: unknown, readCode: () => string): boolean {
  const platform = platformOf(target);
  const known = new Set<unknown>();
  for (let error = thrown; error instanceof Error && !known.has(error); error = error.cause) {
    known.add(error);
    const { name, message } = error;
    if (fromNetwork.has(error) || message.startsWith("[platform/headless]")) return true;
    const [, missing = ""] = /^([\w$]+) is not defined$/.exec(message) ?? [];
    if (name === "ReferenceError" && LACKING[platform].has(missing)) return true;
    if (name === "TypeError" && lacksDevice(platform, error, readCode())) return true;
  }
  return false;
}
