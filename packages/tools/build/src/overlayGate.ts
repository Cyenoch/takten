import { existsSync, readFileSync } from "node:fs";
import { extname, join, posix, resolve } from "node:path";
import { ProblemError } from "@takten/tools-host";
import { transform } from "esbuild";

import type { BuildOutput, CheckResult } from "./build";
import type { OverriddenMessageEntry } from "./i18n";

/** Build-time / legacy runtime overlay helper markers that must never ship in target output bundles. */
export const OVERLAY_HELPER_MARKERS = [
  "applyWeChatCopyOverrides",
  "mergeWeChatLocale",
  "wechatOverrides",
  "resolveEffectiveLocales",
  "mergeEffectiveCatalog",
  "validateOverlay",
] as const;

const HELPER_IDENTIFIER_RE = new RegExp(`\\b(?:${OVERLAY_HELPER_MARKERS.join("|")})\\b`);

const TEXT_ASSET_EXTENSIONS = new Set([
  ".json",
  ".txt",
  ".csv",
  ".xml",
  ".svg",
  ".plist",
  ".fnt",
  ".atlas",
  ".html",
  ".scene",
  ".prefab",
  ".messages",
  ".md",
  ".yaml",
  ".yml",
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "else",
  "do",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "yield",
  "await",
  "of",
]);

function safeFromCodePoint(cp: number, fallback: string): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return fallback;
  return String.fromCodePoint(cp);
}

/**
 * Safely decodes JS/JSON escape sequences (`\uXXXX` including UTF-16 surrogate pairs,
 * bounded `\u{...}` without throwing `RangeError`, `\xXX`, and single-char escapes).
 */
export function decodeTextEscapes(raw: string): string {
  return raw.replace(
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([nrtbfv'"\\/0]))/g,
    (match, codePoint, hex4, hex2, single) => {
      if (codePoint !== undefined) {
        return safeFromCodePoint(Number.parseInt(codePoint, 16), match);
      }
      if (hex4 !== undefined) {
        return String.fromCharCode(Number.parseInt(hex4, 16));
      }
      if (hex2 !== undefined) {
        return String.fromCharCode(Number.parseInt(hex2, 16));
      }
      switch (single) {
        case "n":
          return "\n";
        case "r":
          return "\r";
        case "t":
          return "\t";
        case "b":
          return "\b";
        case "f":
          return "\f";
        case "v":
          return "\v";
        case "0":
          return "\0";
        default:
          return single ?? match;
      }
    },
  );
}

function decodeHtmlEntities(html: string): string {
  return html.replace(
    /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(quot|apos|amp|lt|gt));/gi,
    (match, hex, dec, named) => {
      if (hex !== undefined) return safeFromCodePoint(Number.parseInt(hex, 16), match);
      if (dec !== undefined) return safeFromCodePoint(Number.parseInt(dec, 10), match);
      switch (named?.toLowerCase()) {
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        default:
          return match;
      }
    },
  );
}

/**
 * Strips all JS comments and decodes valid `\uXXXX` / `\xXX` string escapes via esbuild's JS parser.
 */
async function normalizeJsWithoutComments(jsSource: string): Promise<string> {
  if (jsSource.trim() === "") return "";
  try {
    const { code } = await transform(jsSource, {
      loader: "js",
      charset: "utf8",
      legalComments: "none",
    });
    return code;
  } catch {
    return stripCommentsPreservingLines(jsSource);
  }
}

/** Strips TS/JS line and block comments while keeping 1:1 line indices for source map line lookup. */
function stripCommentsPreservingLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

const isIdentStart = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  code === 95 ||
  code === 36 ||
  code > 0x7f;

const isIdentPart = (code: number): boolean => isIdentStart(code) || (code >= 48 && code <= 57);

/**
 * Tokenizes JS code to extract all single-quoted, double-quoted, and multi-line template literal
 * static chunks while skipping comments, regex literals, and identifiers inside `${...}` interpolations.
 */
export function extractJsStringLiterals(source: string): readonly string[] {
  const literals: string[] = [];
  const len = source.length;
  let i = 0;
  let canStartRegex = true;
  let afterDot = false;

  const scanQuoted = (quote: string) => {
    i++;
    let raw = "";
    while (i < len) {
      const ch = source[i]!;
      if (ch === "\\") {
        raw += ch + (source[i + 1] ?? "");
        i += 2;
        continue;
      }
      if (ch === quote || ch === "\n") {
        i++;
        break;
      }
      raw += ch;
      i++;
    }
    literals.push(decodeTextEscapes(raw));
    canStartRegex = false;
    afterDot = false;
  };

  const scanRegex = () => {
    i++; // skip opening /
    let inCharClass = false;
    while (i < len) {
      const ch = source[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "\n") {
        i++;
        break;
      }
      if (ch === "[") {
        inCharClass = true;
        i++;
        continue;
      }
      if (ch === "]" && inCharClass) {
        inCharClass = false;
        i++;
        continue;
      }
      if (ch === "/" && !inCharClass) {
        i++;
        while (i < len && isIdentPart(source.charCodeAt(i))) i++;
        break;
      }
      i++;
    }
    canStartRegex = false;
    afterDot = false;
  };

  const scanTemplate = () => {
    i++; // skip opening `
    let chunk = "";
    while (i < len) {
      const ch = source[i]!;
      if (ch === "\\") {
        chunk += ch + (source[i + 1] ?? "");
        i += 2;
        continue;
      }
      if (ch === "`") {
        literals.push(decodeTextEscapes(chunk));
        i++;
        canStartRegex = false;
        afterDot = false;
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        literals.push(decodeTextEscapes(chunk));
        chunk = "";
        i += 2;
        canStartRegex = true;
        afterDot = false;
        let braceDepth = 1;
        while (i < len && braceDepth > 0) {
          const inner = source[i]!;
          if (inner === "{") {
            braceDepth++;
            canStartRegex = true;
            afterDot = false;
            i++;
          } else if (inner === "}") {
            braceDepth--;
            i++;
          } else {
            stepToken();
          }
        }
        continue;
      }
      chunk += ch;
      i++;
    }
    if (chunk.length > 0) literals.push(decodeTextEscapes(chunk));
    canStartRegex = false;
    afterDot = false;
  };

  const stepToken = () => {
    const ch = source[i]!;
    const code = source.charCodeAt(i);
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      return;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      return;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
      if (i < len) i += 2;
      return;
    }
    if (ch === '"' || ch === "'") {
      scanQuoted(ch);
      return;
    }
    if (ch === "`") {
      scanTemplate();
      return;
    }
    if (ch === "/") {
      if (canStartRegex) {
        scanRegex();
      } else {
        i += source[i + 1] === "=" ? 2 : 1;
        canStartRegex = true;
        afterDot = false;
      }
      return;
    }
    if (isIdentStart(code)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      const word = source.slice(start, i);
      canStartRegex = !afterDot && REGEX_PRECEDING_KEYWORDS.has(word);
      afterDot = false;
      return;
    }
    if (code >= 48 && code <= 57) {
      i++;
      while (i < len && (isIdentPart(source.charCodeAt(i)) || source[i] === ".")) i++;
      canStartRegex = false;
      afterDot = false;
      return;
    }
    if (ch === ".") {
      i++;
      afterDot = true;
      canStartRegex = false;
      return;
    }
    if ((ch === "+" && source[i + 1] === "+") || (ch === "-" && source[i + 1] === "-")) {
      i += 2;
      canStartRegex = false;
      afterDot = false;
      return;
    }
    if (ch === ")" || ch === "]") {
      i++;
      canStartRegex = false;
      afterDot = false;
      return;
    }
    i++;
    canStartRegex = true;
    afterDot = false;
  };

  while (i < len) stepToken();
  return literals;
}

const BASE64_VLQ = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VLQ_TABLE = new Int8Array(128).fill(-1);
for (let idx = 0; idx < BASE64_VLQ.length; idx++) {
  VLQ_TABLE[BASE64_VLQ.charCodeAt(idx)] = idx;
}

interface RawV3SourceMap {
  readonly sources?: readonly string[];
  readonly sourcesContent?: readonly (string | null)[];
  readonly mappings?: string;
}

/** Decodes a V3 source map's `mappings` into `sourceIndex -> Set<0-based originalLine>` for surviving code. */
function decodeMappedSourceLines(mappings: string): Map<number, Set<number>> {
  const bySource = new Map<number, Set<number>>();
  let sourceIdx = 0;
  let origLine = 0;
  let i = 0;
  const len = mappings.length;

  const readVlq = (): number => {
    let result = 0;
    let shift = 0;
    while (i < len) {
      const code = mappings.charCodeAt(i++);
      const digit = code < 128 ? VLQ_TABLE[code]! : -1;
      if (digit < 0) break;
      result += (digit & 31) << shift;
      if ((digit & 32) === 0) break;
      shift += 5;
    }
    return (result & 1) === 1 ? -(result >>> 1) : result >>> 1;
  };

  while (i < len) {
    const ch = mappings[i]!;
    if (ch === ";" || ch === ",") {
      i++;
      continue;
    }
    readVlq();
    if (i >= len || mappings[i] === "," || mappings[i] === ";") continue;
    sourceIdx += readVlq();
    origLine += readVlq();
    readVlq();
    if (i < len && mappings[i] !== "," && mappings[i] !== ";") {
      readVlq();
    }
    let lines = bySource.get(sourceIdx);
    if (!lines) {
      lines = new Set<number>();
      bySource.set(sourceIdx, lines);
    }
    lines.add(origLine);
  }

  return bySource;
}

function findMappedHelperInSourceMap(rawMapJson: string | undefined): string | undefined {
  if (!rawMapJson) return undefined;
  let parsed: RawV3SourceMap;
  try {
    parsed = JSON.parse(rawMapJson) as RawV3SourceMap;
  } catch {
    return undefined;
  }
  if (typeof parsed.mappings !== "string" || !Array.isArray(parsed.sources)) return undefined;
  const bySource = decodeMappedSourceLines(parsed.mappings);
  for (const [srcIdx, lineSet] of bySource) {
    const srcPath = parsed.sources[srcIdx];
    let content = parsed.sourcesContent?.[srcIdx] ?? undefined;
    if (content === undefined && typeof srcPath === "string") {
      const abs = resolve(srcPath);
      if (existsSync(abs)) {
        try {
          content = readFileSync(abs, "utf8");
        } catch {
          content = undefined;
        }
      }
    }
    if (content === undefined) continue;
    const lines = stripCommentsPreservingLines(content).split("\n");
    for (const lineIdx of lineSet) {
      const line = lines[lineIdx];
      if (!line) continue;
      const match = HELPER_IDENTIFIER_RE.exec(line);
      if (match) return match[0];
    }
  }
  return undefined;
}

function hasNonAscii(text: string): boolean {
  for (let idx = 0; idx < text.length; idx++) {
    if (text.charCodeAt(idx) > 0x7f) return true;
  }
  return false;
}

function matchesSensitiveInText(text: string, needle: string): boolean {
  if (!text.includes(needle)) return false;
  if (/^[A-Za-z0-9_]{2,5}$/.test(needle)) {
    const escaped = needle.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`).test(text);
  }
  return true;
}

function findOverriddenLeakInJs(
  cleanJs: string,
  literals: readonly string[],
  overridden: readonly OverriddenMessageEntry[],
): { readonly entry: OverriddenMessageEntry; readonly matched: string } | undefined {
  for (const entry of overridden) {
    for (const needle of entry.forbiddenLiterals) {
      if (
        literals.some((lit) => matchesSensitiveInText(lit, needle)) ||
        (hasNonAscii(needle) && cleanJs.includes(needle))
      ) {
        return { entry, matched: needle };
      }
    }
  }
  return undefined;
}

function findOverriddenLeakInAsset(
  decodedText: string,
  overridden: readonly OverriddenMessageEntry[],
): { readonly entry: OverriddenMessageEntry; readonly matched: string } | undefined {
  for (const entry of overridden) {
    for (const needle of entry.forbiddenLiterals) {
      if (matchesSensitiveInText(decodedText, needle)) {
        return { entry, matched: needle };
      }
    }
  }
  return undefined;
}

function extractInlineHtmlScripts(html: string): string {
  const chunks: string[] = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  for (let match = re.exec(html); match !== null; match = re.exec(html)) {
    if (match[1]) chunks.push(match[1]);
  }
  return chunks.join("\n");
}

function extractNonScriptHtmlMarkup(html: string): string {
  const withoutScriptsAndStyles = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  return decodeTextEscapes(decodeHtmlEntities(withoutScriptsAndStyles));
}

/**
 * Inspects all emitted JS/HTML scripts (main package, code subpackages, openDataContext, web chunks)
 * and target output assets (including remote subpackage assets) for leaked `i18n.targetOverlays`
 * sensitive base copy or build-time overlay helpers.
 */
export async function checkTargetOverlayLeaks(output: BuildOutput): Promise<CheckResult[]> {
  const { project, target, dir, files, sourceMaps, i18n } = output;
  const overridden = i18n?.overriddenOriginals ?? [];
  const overlayRelFiles = new Set<string>();
  for (const overlays of Object.values(project.config.i18n?.targetOverlays ?? {})) {
    if (!overlays) continue;
    for (const rel of Object.values(overlays)) {
      overlayRelFiles.add(posix.normalize(rel));
    }
  }

  const results: CheckResult[] = [];
  const reported = new Set<string>();
  const report = (file: string, detail: string) => {
    const key = `${file}::${detail}`;
    if (reported.has(key)) return;
    reported.add(key);
    results.push({
      severity: "error",
      file,
      message: `${file}: ${detail}`,
    });
  };

  const inspectDecodedAssetText = (assetPath: string, rawText: string, label: string) => {
    const decoded = rawText.includes("\\") ? `${rawText}\n${decodeTextEscapes(rawText)}` : rawText;

    const helperInAsset = OVERLAY_HELPER_MARKERS.find((marker) => decoded.includes(marker));
    if (helperInAsset !== undefined) {
      report(assetPath, `leaks build-time overlay helper "${helperInAsset}" in ${target} ${label}`);
    }

    const leakedOverlayPath = [...overlayRelFiles].find((rel) => decoded.includes(rel));
    if (leakedOverlayPath !== undefined) {
      report(
        assetPath,
        `leaks raw targetOverlay file reference "${leakedOverlayPath}" in ${target} ${label}`,
      );
    }

    if (overridden.length > 0) {
      const copyLeak = findOverriddenLeakInAsset(decoded, overridden);
      if (copyLeak !== undefined) {
        report(
          assetPath,
          `leaks sensitive base copy "${copyLeak.matched}" (key "${copyLeak.entry.key}" in ${copyLeak.entry.locale}, overridden by ${copyLeak.entry.overlayFile})`,
        );
      }
    }
  };

  for (const { path } of files) {
    const absFile = join(dir, path);
    const ext = extname(path).toLowerCase();

    if (ext === ".js" || path === "index.html") {
      const rawText = await Bun.file(absFile).text();
      const jsSource = path === "index.html" ? extractInlineHtmlScripts(rawText) : rawText;

      const decodedRaw =
        jsSource.includes("\\u") || jsSource.includes("\\x")
          ? decodeTextEscapes(jsSource)
          : jsSource;
      const mayContainHelper = HELPER_IDENTIFIER_RE.test(decodedRaw);
      const mayContainOverlayPath = [...overlayRelFiles].some((rel) => decodedRaw.includes(rel));
      const mayContainCopy = overridden.some((entry) =>
        entry.forbiddenLiterals.some((n) => decodedRaw.includes(n)),
      );

      const cleanJs =
        mayContainHelper || mayContainOverlayPath || mayContainCopy
          ? await normalizeJsWithoutComments(jsSource)
          : "";
      const literals =
        mayContainHelper || mayContainOverlayPath || mayContainCopy
          ? extractJsStringLiterals(cleanJs)
          : [];

      const directHelper =
        (mayContainHelper ? HELPER_IDENTIFIER_RE.exec(cleanJs)?.[0] : undefined) ??
        (mayContainHelper
          ? OVERLAY_HELPER_MARKERS.find((marker) => literals.some((lit) => lit.includes(marker)))
          : undefined) ??
        findMappedHelperInSourceMap(sourceMaps[path]);
      if (directHelper !== undefined) {
        report(
          path,
          `leaks build-time overlay helper "${directHelper}" into ${target} runtime output; keep overlay merging strictly at build time via i18n.targetOverlays`,
        );
      }

      if (mayContainOverlayPath) {
        const leakedOverlayPath = [...overlayRelFiles].find((rel) =>
          literals.some((lit) => lit.includes(rel)),
        );
        if (leakedOverlayPath !== undefined) {
          report(
            path,
            `leaks raw targetOverlay file reference "${leakedOverlayPath}" into ${target} runtime output`,
          );
        }
      }

      if (mayContainCopy) {
        const copyLeak = findOverriddenLeakInJs(cleanJs, literals, overridden);
        if (copyLeak !== undefined) {
          report(
            path,
            `leaks sensitive base copy "${copyLeak.matched}" (key "${copyLeak.entry.key}" in ${copyLeak.entry.locale}, overridden by ${copyLeak.entry.overlayFile})`,
          );
        }
      }

      if (path === "index.html") {
        inspectDecodedAssetText(path, extractNonScriptHtmlMarkup(rawText), "HTML markup");
      }
      continue;
    }

    if (!TEXT_ASSET_EXTENSIONS.has(ext)) continue;
    const text = await Bun.file(absFile).text();
    inspectDecodedAssetText(path, text, "asset");
  }

  for (const remoteFile of output.remote ?? []) {
    const ext = extname(remoteFile.name).toLowerCase();
    if (!TEXT_ASSET_EXTENSIONS.has(ext)) continue;
    const text = new TextDecoder().decode(remoteFile.content);
    const remotePath = `remote/${remoteFile.subpackage}/${remoteFile.name}`;
    inspectDecodedAssetText(remotePath, text, "remote asset");
  }

  return results;
}

/** Explicitly throws a `ProblemError` (`code: "target-overlays"`) if `output` contains any targetOverlay or helper leak. */
export async function assertNoTargetOverlayLeak(output: BuildOutput): Promise<void> {
  const found = await checkTargetOverlayLeaks(output);
  if (found.length === 0) return;
  const problems = found.map((item) =>
    typeof item === "string"
      ? {
          severity: "error" as const,
          code: "target-overlays",
          target: output.target,
          message: item,
        }
      : {
          code: "target-overlays",
          target: output.target,
          ...item,
        },
  );
  throw new ProblemError(
    `[target-overlays] ${output.target} build leaked overridden copy or overlay helpers:\n${problems.map((p) => `  ${p.message}`).join("\n")}`,
    problems,
  );
}
