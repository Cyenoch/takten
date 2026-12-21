import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type {
  ContentRef,
  ContentTarget,
  DataKind,
  DataObject,
  DataRoot,
  DataValue,
} from "@takten/commands";
import {
  compileCatalog,
  generateMessagesModule,
  mapText,
  messagesBridgeContractHash,
  parseMessage,
  resolveEffectiveLocales,
  validateSceneMessageParams,
  type CatalogContract,
  type EffectiveLocalesResult,
  type RawMessages,
} from "@takten/i18n/compiler";
import { DocumentError, isObject, type SceneData } from "@takten/scene";
import {
  platformOf,
  ProblemError,
  type Project,
  type ProjectConfig,
  type Target,
} from "@takten/tools-host";

import type { CheckResult } from "./build";

export const LOCALE_DATA = "@locale/";
export const localeDataPath = (locale: string): string => `${LOCALE_DATA}${locale}.json`;

type I18nConfig = NonNullable<ProjectConfig["i18n"]>;

const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Translation locales assigned to subpackages, keyed by locale tag. */
export function localesInSubpackages({ config }: Project): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [subpkg, { locales }] of Object.entries(config.subpackages)) {
    for (const locale of locales) out[locale] = subpkg;
  }
  return out;
}

/** Non-source translation locales declared in `takten.json`. */
export function localesInProject({ config }: Project): readonly string[] {
  return config.i18n?.locales ?? [];
}

/** Project-relative paths of all managed `.messages` files (source, translations, overlays). */
export function managedLocaleFiles({ config }: Project): readonly string[] {
  const i18n = config.i18n;
  if (!i18n) return [];
  const dir = i18n.dir.replace(/\/+$/, "");
  const files = new Set<string>([
    posix.normalize(`${dir}/${i18n.source}.messages`),
    ...i18n.locales.map((locale) => posix.normalize(`${dir}/${locale}.messages`)),
  ]);
  for (const overlays of Object.values(i18n.targetOverlays ?? {})) {
    if (!overlays) continue;
    for (const file of Object.values(overlays)) {
      files.add(posix.normalize(file));
    }
  }
  return [...files].sort(compareKeys);
}

/**
 * Resolves `relFile` under `project.root` and rejects path traversal or any symlink along the path inside the project root
 * (aligned with `tools/session` which ignores all symlinks).
 */
export function resolveInsideProject(project: Project, relFile: string, code: string): string {
  const rootReal = realpathSync(project.root);
  const rawAbs = resolve(project.root, relFile);
  let relFromRoot: string;
  if (rawAbs === project.root || rawAbs.startsWith(`${project.root}${sep}`)) {
    relFromRoot = relative(project.root, rawAbs);
  } else if (rawAbs === rootReal || rawAbs.startsWith(`${rootReal}${sep}`)) {
    relFromRoot = relative(rootReal, rawAbs);
  } else {
    throw new ProblemError(`[${code}] "${relFile}" escapes the project root`, [
      {
        severity: "error",
        code,
        file: relFile,
        message: `path "${relFile}" must stay inside the project root`,
      },
    ]);
  }
  if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
    throw new ProblemError(`[${code}] "${relFile}" escapes the project root`, [
      {
        severity: "error",
        code,
        file: relFile,
        message: `path "${relFile}" must stay inside the project root`,
      },
    ]);
  }
  const abs = relFromRoot === "" ? project.root : join(project.root, relFromRoot);
  const segments = relFromRoot.split(sep).filter((segment) => segment !== "" && segment !== ".");
  let cursor = project.root;
  for (const segment of segments) {
    const next = join(cursor, segment);
    if (!existsSync(next) && !lstatSync(next, { throwIfNoEntry: false })) break;
    const entries = readdirSync(cursor);
    if (!entries.includes(segment)) {
      throw new ProblemError(
        `[${code}] "${relFile}" does not match exact on-disk casing for "${segment}"`,
        [
          {
            severity: "error",
            code,
            file: relFile,
            message: `path "${relFile}" must match exact on-disk casing for "${segment}"`,
          },
        ],
      );
    }
    if (lstatSync(next).isSymbolicLink()) {
      throw new ProblemError(
        `[${code}] managed path "${relFile}" cannot be or traverse a symlink ("${segment}")`,
        [
          {
            severity: "error",
            code,
            file: relFile,
            message: `managed path "${relFile}" cannot use symlinks`,
          },
        ],
      );
    }
    cursor = next;
  }
  if (existsSync(abs)) {
    const targetReal = realpathSync(abs);
    if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${sep}`)) {
      throw new ProblemError(`[${code}] symlink "${relFile}" resolves outside the project root`, [
        {
          severity: "error",
          code,
          file: relFile,
          message: `symlink "${relFile}" cannot resolve outside the project root`,
        },
      ]);
    }
  }
  return abs;
}

async function readMessageJson(
  project: Project,
  relFile: string,
  required: boolean,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  const abs = resolveInsideProject(project, relFile, "i18n");
  const file = Bun.file(abs);
  if (!(await file.exists())) {
    if (!required) return undefined;
    throw new ProblemError(`[i18n] missing message file ${relFile}`, [
      {
        severity: "error",
        code: "i18n",
        file: relFile,
        message: `message file "${relFile}" does not exist`,
      },
    ]);
  }
  let parsed: unknown;
  try {
    parsed = await file.json();
  } catch (cause) {
    const message = `not valid JSON: ${(cause as Error).message}`;
    throw new ProblemError(
      `[i18n] ${relFile}: ${message}`,
      [{ severity: "error", code: "i18n", file: relFile, message }],
      { cause },
    );
  }
  if (!isObject(parsed)) {
    throw new ProblemError(`[i18n] ${relFile}: expected a JSON object`, [
      { severity: "error", code: "i18n", file: relFile, message: "expected a JSON object" },
    ]);
  }
  return parsed as Readonly<Record<string, unknown>>;
}

function asRawMessages(raw: Readonly<Record<string, unknown>>, file: string): RawMessages {
  const out = Object.create(null) as Record<string, string>;
  for (const key of Object.keys(raw).sort(compareKeys)) {
    const val = raw[key];
    if (typeof val !== "string") {
      throw new ProblemError(`[i18n] ${file} (${key}): expected a string`, [
        {
          severity: "error",
          code: "i18n",
          file,
          path: `/${key}`,
          message: `message "${key}" must be a string`,
        },
      ]);
    }
    out[key] = val;
  }
  return out;
}

export interface OverriddenMessageEntry {
  readonly locale: string;
  readonly key: string;
  readonly overlayFile: string;
  readonly original: string;
  readonly replacement: string;
  /** Sensitive static copy spans from `original` that must never appear in target outputs. */
  readonly forbiddenLiterals: readonly string[];
}

export interface CompiledProjectI18n {
  readonly config: I18nConfig;
  readonly effective: EffectiveLocalesResult;
  readonly contract: CatalogContract;
  readonly sourceFile: string;
  readonly localeFiles: Readonly<Record<string, string>>;
  /** Generated `.takten/messages.ts` source text. */
  readonly messagesTs: string;
  /** Compiled `@locale/<locale>.json` payloads for all non-source locales. */
  readonly compiledLocales: ReadonlyMap<string, string>;
  /** Effective source + all effective translations keyed by locale for `runContentHash`. */
  readonly runtimeMessages: Readonly<Record<string, RawMessages>>;
  /** Base messages replaced by `targetOverlays[target]` on this target build. */
  readonly overriddenOriginals: readonly OverriddenMessageEntry[];
  readonly bridgeContractHash: string;
  readonly managedFiles: readonly string[];
}

/**
 * Compiles `takten.json`'s `i18n` catalogs (merging `targetOverlays[target]` when building a target)
 * into `.takten/messages.ts`, `@locale/<locale>.json` compact payloads, and `runContentHash` summaries.
 */
export async function compileProjectI18n(
  project: Project,
  target: Target | "dev" = "dev",
): Promise<CompiledProjectI18n | undefined> {
  const i18n = project.config.i18n;
  if (!i18n) return undefined;

  const dir = i18n.dir.replace(/\/+$/, "");
  const sourceFile = posix.normalize(`${dir}/${i18n.source}.messages`);
  const baseSourceRaw = (await readMessageJson(project, sourceFile, true))!;
  const baseSource = asRawMessages(baseSourceRaw, sourceFile);

  const locales = Object.create(null) as Record<string, RawMessages>;
  const localeFiles: Record<string, string> = {};
  for (const locale of i18n.locales) {
    const file = posix.normalize(`${dir}/${locale}.messages`);
    localeFiles[locale] = file;
    const raw = (await readMessageJson(project, file, true))!;
    locales[locale] = asRawMessages(raw, file);
  }

  let targetOverlay: Record<string, Readonly<Record<string, unknown>>> | undefined;
  let targetOverlayFiles: Record<string, string> | undefined;
  if (target !== "dev") {
    const overlays = i18n.targetOverlays?.[platformOf(target)];
    if (overlays && Object.keys(overlays).length > 0) {
      targetOverlay = Object.create(null) as Record<string, Readonly<Record<string, unknown>>>;
      targetOverlayFiles = {};
      for (const [locale, relFile] of Object.entries(overlays)) {
        const normalized = posix.normalize(relFile);
        targetOverlayFiles[locale] = normalized;
        targetOverlay[locale] = (await readMessageJson(project, normalized, true))!;
      }
    }
  }

  let effective: EffectiveLocalesResult;
  try {
    effective = resolveEffectiveLocales({
      source: i18n.source,
      baseSource,
      baseSourceFile: sourceFile,
      locales,
      localeFiles,
      ...(targetOverlay !== undefined && { targetOverlay }),
      ...(targetOverlayFiles !== undefined && { targetOverlayFiles }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ProblemError(
      message,
      [{ severity: "error", code: "i18n", file: sourceFile, message }],
      { cause: error },
    );
  }

  const localeSubpackages = localesInSubpackages(project);
  const localePaths: Record<string, string> = {};
  for (const locale of i18n.locales) {
    localePaths[locale] = localeDataPath(locale);
  }

  const messagesTs = generateMessagesModule({
    contract: effective.contract,
    effectiveSource: effective.effectiveSource,
    locales: i18n.locales,
    localePaths,
    localeSubpackages,
    generatedFrom: sourceFile,
  });

  const compiledLocales = new Map<string, string>();
  for (const locale of i18n.locales) {
    const effectiveCatalog = effective.effectiveLocales[locale] ?? {};
    const compact = compileCatalog(effectiveCatalog, { stripEmpty: true });
    compiledLocales.set(localeDataPath(locale), JSON.stringify(compact));
  }

  const runtimeMessages = Object.create(null) as Record<string, RawMessages>;
  runtimeMessages[i18n.source] = effective.effectiveSource;
  for (const locale of [...i18n.locales].sort(compareKeys)) {
    runtimeMessages[locale] = effective.effectiveLocales[locale] ?? {};
  }

  const bridgeContractHash = messagesBridgeContractHash({
    source: i18n.source,
    contract: effective.contract,
    locales: i18n.locales,
    localeSubpackages,
  });

  const overriddenOriginals: OverriddenMessageEntry[] = [];
  if (targetOverlay && targetOverlayFiles) {
    const allowedEffectiveTexts = Object.values(runtimeMessages).flatMap((catalog) =>
      Object.values(catalog),
    );
    for (const locale of Object.keys(targetOverlay).sort(compareKeys)) {
      const overlayRaw = targetOverlay[locale]!;
      const overlayFile = targetOverlayFiles[locale]!;
      const baseCatalog = locale === i18n.source ? baseSource : (locales[locale] ?? {});
      const effectiveCatalog =
        locale === i18n.source
          ? effective.effectiveSource
          : (effective.effectiveLocales[locale] ?? {});
      for (const key of Object.keys(overlayRaw).sort(compareKeys)) {
        const original = baseCatalog[key];
        const replacement = effectiveCatalog[key];
        if (
          typeof original !== "string" ||
          typeof replacement !== "string" ||
          original === replacement
        ) {
          continue;
        }
        const rawSpans: string[] = [];
        try {
          mapText(parseMessage(original), (span) => {
            rawSpans.push(span);
            return span;
          });
        } catch {
          rawSpans.push(original);
        }
        const hasNonAscii = (span: string): boolean => {
          for (let idx = 0; idx < span.length; idx++) {
            if (span.charCodeAt(idx) > 0x7f) return true;
          }
          return false;
        };
        const isSignificantSpan = (span: string): boolean =>
          hasNonAscii(span) ? span.length >= 2 : span.length >= 6 || span.includes(" ");
        const candidates = [
          original.trim(),
          ...rawSpans.map((span) => span.trim()).filter(isSignificantSpan),
        ];
        const forbiddenLiterals = [
          ...new Set(
            candidates.filter(
              (needle) =>
                needle.length >= 2 &&
                !allowedEffectiveTexts.some((allowed) => allowed.includes(needle)),
            ),
          ),
        ];
        overriddenOriginals.push({
          locale,
          key,
          overlayFile,
          original,
          replacement,
          forbiddenLiterals,
        });
      }
    }
  }

  return {
    config: i18n,
    effective,
    contract: effective.contract,
    sourceFile,
    localeFiles,
    messagesTs,
    compiledLocales,
    runtimeMessages,
    overriddenOriginals,
    bridgeContractHash,
    managedFiles: managedLocaleFiles(project),
  };
}

/** Creates a `DataKind` managing `<i18n.dir>/*.messages` (source, translations, overlays). */
export function createMessagesDataKind(config: I18nConfig): DataKind {
  const dir = config.dir.replace(/\/+$/, "");
  const sourceFile = posix.normalize(`${dir}/${config.source}.messages`);
  const allowed = new Set<string>([
    sourceFile,
    ...config.locales.map((locale) => posix.normalize(`${dir}/${locale}.messages`)),
  ]);
  for (const overlays of Object.values(config.targetOverlays ?? {})) {
    if (!overlays) continue;
    for (const file of Object.values(overlays)) {
      allowed.add(posix.normalize(file));
    }
  }

  return {
    suffix: ".messages",
    matches: (file) => allowed.has(posix.normalize(file)),
    normalize(raw, file, previous) {
      if (!isObject(raw)) {
        throw new DocumentError({
          issues: [{ file, path: "", message: "expected a JSON object" }],
        });
      }
      const isSource = posix.normalize(file) === sourceFile;
      const issues: { readonly file: string; readonly path: string; readonly message: string }[] =
        [];
      const normalized: Record<string, string> = {};

      for (const key of Object.keys(raw)) {
        const value = (raw as Record<string, unknown>)[key];
        if (typeof value !== "string") {
          issues.push({ file, path: `/${key}`, message: "expected a string" });
          continue;
        }
        if (value === "") {
          if (isSource) {
            issues.push({ file, path: `/${key}`, message: "source message cannot be empty" });
          }
          // Empty translation/overlay entries are omitted so runtime falls back to source.
          continue;
        }
        try {
          parseMessage(value);
        } catch (cause) {
          issues.push({
            file,
            path: `/${key}`,
            message: cause instanceof Error ? cause.message : String(cause),
          });
          continue;
        }
        if (key === "__proto__") {
          Object.defineProperty(normalized, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          normalized[key] = value;
        }
      }
      if (issues.length > 0) throw new DocumentError({ issues });
      const prevKeys =
        previous !== undefined && !Array.isArray(previous) ? Object.keys(previous) : null;
      const nextKeys = Object.keys(normalized);
      const sameOrder =
        prevKeys !== null &&
        prevKeys.length === nextKeys.length &&
        prevKeys.every((key, i) => key === nextKeys[i]);
      return previous !== undefined && sameOrder && Bun.deepEquals(previous, normalized)
        ? previous
        : (normalized as DataRoot);
    },
    serialize(data) {
      // Preserve key insertion order so editing one message never reorders or diffs unrelated keys.
      return `${JSON.stringify(data, null, 2)}\n`;
    },
    definedTargets(data, file): readonly ContentTarget[] {
      if (posix.normalize(file) !== sourceFile) return [];
      return Object.keys(data as DataObject)
        .sort(compareKeys)
        .map((key) => ({ kind: "message", key }));
    },
    references(data, file): readonly ContentRef[] {
      if (posix.normalize(file) === sourceFile) return [];
      return Object.keys(data as DataObject)
        .sort(compareKeys)
        .map((key) => ({
          target: { kind: "message", key },
          file,
          path: [key],
        }));
    },
    runtimeContent(data) {
      const obj = data as DataObject;
      const sorted: Record<string, DataValue> = {};
      for (const key of Object.keys(obj).sort(compareKeys)) {
        if (key === "__proto__") {
          Object.defineProperty(sorted, key, {
            value: obj[key],
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          sorted[key] = obj[key]!;
        }
      }
      return sorted;
    },
  };
}

/** Validates every scene/prefab `Text2D` (`message === true`) key & JSON `params` against the frozen i18n contract. */
export async function validateProjectSceneMessages(
  project: Project,
  target: Target | "dev",
  scenes: Readonly<Record<string, SceneData>>,
  precompiled?: CompiledProjectI18n,
): Promise<CheckResult[]> {
  if (!project.config.i18n) return [];
  const compiled = precompiled ?? (await compileProjectI18n(project, target));
  if (!compiled) return [];
  const missingPlaces = new Map<string, string[]>();
  const paramResults: CheckResult[] = [];
  for (const [file, { entities }] of Object.entries(scenes)) {
    for (const { id, components } of entities) {
      for (const [component, fields] of Object.entries(components)) {
        const { text, message, params } = fields;
        if (message !== true || typeof text !== "object" || text === null) continue;
        if (!("asset" in text) || text.asset !== "string") continue;
        const paramsJson =
          typeof params === "object" &&
          params !== null &&
          "asset" in params &&
          params.asset === "string"
            ? params.path
            : typeof params === "string"
              ? params
              : undefined;
        const place = `${file}, entity "${id}", ${component}.text`;
        for (const issue of validateSceneMessageParams(compiled.contract, text.path, paramsJson)) {
          if (issue.code === "missing-key") {
            missingPlaces.set(text.path, [...(missingPlaces.get(text.path) ?? []), place]);
          } else {
            paramResults.push({
              severity: "error",
              file,
              entity: id,
              message: `${file}, entity "${id}", ${component}: ${issue.message}`,
            });
          }
        }
      }
    }
  }
  const missingResults: CheckResult[] = [...missingPlaces].map(([key, places]) => ({
    severity: "error",
    message: `${compiled.sourceFile} has no message "${key}", used in:\n${places.map((p) => `  ${p}`).join("\n")}`,
  }));
  return [...missingResults, ...paramResults];
}
