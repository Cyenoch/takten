import { DataReader } from "@takten/assets";

import {
  renderCompactMessage,
  type CompactBranch,
  type CompactCatalog,
  type CompactMessage,
  type CompactPart,
  type CompactParts,
} from "./compact";
import { createFormats, type DateStyle, type Formats, type PluralRule } from "./formats";
import {
  extractParamContract,
  isParamKindAssignable,
  mapText,
  parseMessage,
  type Branches,
  type Message,
  type MessageParamContract,
  type ParamKind,
  type Part,
  type PluralCategory,
} from "./message";
import type { MessageText, ParamValue } from "./messageTypes";

export {
  extractParamContract,
  isParamKindAssignable,
  mapText,
  parseMessage,
  type Branches,
  type Message,
  type MessageParamContract,
  type ParamKind,
  type Part,
  type PluralCategory,
};

/** Raw messages by key, e.g. `{ "menu.start": "Start" }`. */
export type RawMessages = Readonly<Record<string, string>>;

/** Parameter contracts of a catalog, keyed by message key (sorted). */
export type CatalogContract = Readonly<Record<string, MessageParamContract>>;

/** Maximum finite ECMAScript Date millisecond timestamp (`±8.64e15`). */
export const MAX_DATE_MS = 8.64e15;

export interface I18nDiagnostic {
  readonly code:
    | "invalid-message"
    | "unknown-key"
    | "unknown-param"
    | "incompatible-param"
    | "overlay-unknown-locale"
    | "overlay-unknown-key"
    | "overlay-invalid-value"
    | "overlay-empty-value"
    | "overlay-contract-mismatch";
  readonly locale: string;
  readonly file?: string;
  readonly key?: string;
  readonly param?: string;
  readonly message: string;
}

export interface SceneMessageIssue {
  readonly code:
    | "missing-key"
    | "invalid-params-json"
    | "missing-param"
    | "unknown-param"
    | "invalid-param-value";
  readonly key: string;
  readonly param?: string;
  readonly message: string;
}

export interface CatalogReport {
  /** Keys without a translation; the game shows the fallback language. */
  readonly missing: readonly string[];
  /** Keys the source catalog does not have (any more). */
  readonly unknown: readonly string[];
  /** Translations that keep the whole file from loading. */
  readonly invalid: readonly { readonly key: string; readonly problem: string }[];
}

export type { MessageText };

const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const sortedKeys = (obj: Readonly<Record<string, unknown>>): string[] =>
  Object.keys(obj).sort(compareKeys);

/** Pure-TS deterministic 64-bit FNV-1a hex hash (browser- and Bun-safe, zero Node/Bun imports). */
function fnv1a64Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

function formatLocation(locale: string, file?: string): string {
  return file ? `${file} (${locale})` : locale;
}

/** Extracts the frozen public parameter contract from a base source catalog. */
export function extractCatalogContract(messages: RawMessages, locale?: string): CatalogContract {
  const contract = Object.create(null) as Record<string, MessageParamContract>;
  for (const key of sortedKeys(messages)) {
    const text = messages[key];
    if (typeof text !== "string") {
      throw new Error(`[i18n] message "${key}"${locale ? ` (${locale})` : ""}: expected a string`);
    }
    if (text === "") {
      throw new Error(
        `[i18n] message "${key}"${locale ? ` (${locale})` : ""}: source message cannot be empty`,
      );
    }
    try {
      const ast = parseMessage(text);
      contract[key] = extractParamContract(ast);
    } catch (cause) {
      throw new Error(
        `[i18n] message "${key}"${locale ? ` (${locale})` : ""}: ${(cause as Error).message}`,
        { cause },
      );
    }
  }
  return contract;
}

function contractsEqual(a: MessageParamContract, b: MessageParamContract): boolean {
  const aKeys = sortedKeys(a);
  const bKeys = sortedKeys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k, i) => k === bKeys[i] && a[k] === b[k]);
}

function describeContract(contract: MessageParamContract): string {
  const entries = sortedKeys(contract).map((k) => `${k}: ${contract[k]}`);
  return entries.length === 0 ? "(no params)" : `{ ${entries.join(", ")} }`;
}

export interface ValidateOverlayOptions {
  readonly locale: string;
  /** True when the overlay targets the base source locale (forbids any param contract change). */
  readonly isSourceLocale: boolean;
  readonly file?: string;
}

/**
 * Validates a target overlay against the frozen base source contract:
 * - Forbids adding keys not present in the base source catalog.
 * - Forbids deleting/blanking keys (non-string or empty string `""`).
 * - For source-locale overlays, forbids changing parameter names or kinds.
 * - For target-locale overlays, enforces translation parameter compatibility.
 */
export function validateOverlay(
  baseContract: CatalogContract,
  overlay: Readonly<Record<string, unknown>>,
  { locale, isSourceLocale, file }: ValidateOverlayOptions,
): readonly I18nDiagnostic[] {
  const issues: I18nDiagnostic[] = [];
  const where = formatLocation(locale, file);
  for (const key of sortedKeys(overlay)) {
    if (!Object.hasOwn(baseContract, key)) {
      issues.push({
        code: "overlay-unknown-key",
        locale,
        ...(file && { file }),
        key,
        message: `[i18n] overlay ${where} cannot add key "${key}" not present in base source catalog`,
      });
      continue;
    }
    const value = overlay[key];
    if (typeof value !== "string") {
      issues.push({
        code: "overlay-invalid-value",
        locale,
        ...(file && { file }),
        key,
        message: `[i18n] overlay ${where} key "${key}" must be a non-empty string (cannot delete or set non-string value)`,
      });
      continue;
    }
    if (value === "") {
      issues.push({
        code: "overlay-empty-value",
        locale,
        ...(file && { file }),
        key,
        message: `[i18n] overlay ${where} cannot delete or empty key "${key}"`,
      });
      continue;
    }
    let ast: Message;
    try {
      ast = parseMessage(value);
    } catch (cause) {
      issues.push({
        code: "invalid-message",
        locale,
        ...(file && { file }),
        key,
        message: `[i18n] overlay ${where} key "${key}": ${(cause as Error).message}`,
      });
      continue;
    }
    const overlayParams = extractParamContract(ast);
    const sourceParams = baseContract[key]!;
    if (isSourceLocale) {
      if (!contractsEqual(sourceParams, overlayParams)) {
        issues.push({
          code: "overlay-contract-mismatch",
          locale,
          ...(file && { file }),
          key,
          message: `[i18n] overlay ${where} key "${key}" changes parameter contract from ${describeContract(sourceParams)} to ${describeContract(overlayParams)}`,
        });
      }
    } else {
      for (const name of sortedKeys(overlayParams)) {
        const expected = overlayParams[name]!;
        const provided = Object.hasOwn(sourceParams, name) ? sourceParams[name] : undefined;
        if (provided === undefined) {
          issues.push({
            code: "unknown-param",
            locale,
            ...(file && { file }),
            key,
            param: name,
            message: `[i18n] overlay ${where} key "${key}": source message has no parameter "${name}"`,
          });
        } else if (!isParamKindAssignable(provided, expected)) {
          issues.push({
            code: "incompatible-param",
            locale,
            ...(file && { file }),
            key,
            param: name,
            message: `[i18n] overlay ${where} key "${key}": parameter "${name}" is ${provided} in source, cannot be used as ${expected}`,
          });
        }
      }
    }
  }
  return issues;
}

export interface ValidateTranslationOptions {
  readonly locale: string;
  readonly file?: string;
}

/**
 * Validates a target locale translation catalog against the frozen base source contract:
 * - Forbids unknown keys not in base source.
 * - Skips empty strings `""` (untranslated entries fall back).
 * - Requires valid ICU syntax & `other` branches on `plural`/`select`.
 * - Allows omitting unused source params and using target locale CLDR plural categories.
 * - Forbids introducing unknown params or incompatible param kinds.
 */
export function validateTranslationCatalog(
  baseContract: CatalogContract,
  messages: Readonly<Record<string, unknown>>,
  { locale, file }: ValidateTranslationOptions,
): readonly I18nDiagnostic[] {
  const issues: I18nDiagnostic[] = [];
  const where = formatLocation(locale, file);
  for (const key of sortedKeys(messages)) {
    const value = messages[key];
    // Empty strings in normal translation files represent omitted/untranslated entries (matching session normalization).
    if (value === "") continue;
    if (!Object.hasOwn(baseContract, key)) {
      issues.push({
        code: "unknown-key",
        locale,
        ...(file && { file }),
        key,
        message: `[i18n] ${where}: unknown message key "${key}" not in base source catalog`,
      });
      continue;
    }
    if (typeof value !== "string") {
      issues.push({
        code: "invalid-message",
        locale,
        ...(file && { file }),
        key,
        message: `[i18n] ${where} key "${key}": expected a string`,
      });
      continue;
    }
    let ast: Message;
    try {
      ast = parseMessage(value);
    } catch (cause) {
      issues.push({
        code: "invalid-message",
        locale,
        ...(file && { file }),
        key,
        message: `[i18n] ${where} key "${key}": ${(cause as Error).message}`,
      });
      continue;
    }
    const transParams = extractParamContract(ast);
    const sourceParams = baseContract[key]!;
    for (const name of sortedKeys(transParams)) {
      const expected = transParams[name]!;
      const provided = Object.hasOwn(sourceParams, name) ? sourceParams[name] : undefined;
      if (provided === undefined) {
        issues.push({
          code: "unknown-param",
          locale,
          ...(file && { file }),
          key,
          param: name,
          message: `[i18n] ${where} key "${key}": the source message has no parameter "${name}"`,
        });
      } else if (!isParamKindAssignable(provided, expected)) {
        issues.push({
          code: "incompatible-param",
          locale,
          ...(file && { file }),
          key,
          param: name,
          message: `[i18n] ${where} key "${key}": parameter "${name}" is ${provided} in source, cannot be used as ${expected}`,
        });
      }
    }
  }
  return issues;
}

/** Validates and merges a target overlay onto a base catalog, returning sorted entries. Throws on violation. */
export function mergeEffectiveCatalog(
  base: RawMessages,
  overlay: Readonly<Record<string, unknown>> | undefined,
  options: ValidateOverlayOptions & { readonly baseContract: CatalogContract },
): RawMessages {
  if (overlay !== undefined) {
    const issues = validateOverlay(options.baseContract, overlay, options);
    if (issues.length > 0) {
      throw new Error(issues.map((i) => i.message).join("\n"));
    }
  }
  const merged = Object.create(null) as Record<string, string>;
  const keys = new Set([...Object.keys(base), ...(overlay ? Object.keys(overlay) : [])]);
  for (const key of [...keys].sort(compareKeys)) {
    const overridden =
      overlay && Object.hasOwn(overlay, key) ? (overlay[key] as string) : undefined;
    const baseText = Object.hasOwn(base, key) ? base[key] : undefined;
    const text = overridden ?? baseText;
    if (text !== undefined && text !== "") {
      merged[key] = text;
    }
  }
  return merged;
}

export interface EffectiveLocalesInput {
  readonly source: string;
  readonly baseSource: RawMessages;
  readonly baseSourceFile?: string;
  readonly locales: Readonly<Record<string, RawMessages>>;
  readonly localeFiles?: Readonly<Record<string, string>>;
  /** Optional target overlay map for the current build target, keyed by locale (may include `source`). */
  readonly targetOverlay?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly targetOverlayFiles?: Readonly<Record<string, string>>;
}

export interface EffectiveLocalesResult {
  /** Frozen contract derived solely from `baseSource` (invariant across build targets). */
  readonly contract: CatalogContract;
  readonly source: string;
  readonly effectiveSource: RawMessages;
  readonly effectiveLocales: Readonly<Record<string, RawMessages>>;
}

/**
 * Resolves the frozen source contract and effective catalogs (merging `targetOverlay`) for a build target.
 * Throws if any base message, target translation, or overlay violates the contract.
 * Feeds compiled main/subpackage catalogs, `.takten/messages.ts`, and `messageTextsFromEffective` from one source.
 */
export function resolveEffectiveLocales(input: EffectiveLocalesInput): EffectiveLocalesResult {
  const { source, baseSource, locales, localeFiles, targetOverlay, targetOverlayFiles } = input;
  const contract = extractCatalogContract(baseSource, source);
  const issues: I18nDiagnostic[] = [];

  if (targetOverlay) {
    for (const locale of sortedKeys(targetOverlay)) {
      if (locale !== source && !Object.hasOwn(locales, locale)) {
        const file = targetOverlayFiles?.[locale];
        issues.push({
          code: "overlay-unknown-locale",
          locale,
          ...(file && { file }),
          message: `[i18n] overlay ${formatLocation(locale, file)} targets unknown locale "${locale}"`,
        });
      }
    }
    const sourceOverlay = Object.hasOwn(targetOverlay, source) ? targetOverlay[source] : undefined;
    if (sourceOverlay !== undefined) {
      issues.push(
        ...validateOverlay(contract, sourceOverlay, {
          locale: source,
          isSourceLocale: true,
          file:
            targetOverlayFiles && Object.hasOwn(targetOverlayFiles, source)
              ? targetOverlayFiles[source]
              : undefined,
        }),
      );
    }
  }

  for (const locale of sortedKeys(locales)) {
    const msgs = locales[locale]!;
    issues.push(
      ...validateTranslationCatalog(contract, msgs, {
        locale,
        file: localeFiles && Object.hasOwn(localeFiles, locale) ? localeFiles[locale] : undefined,
      }),
    );
    const overlay =
      targetOverlay && Object.hasOwn(targetOverlay, locale) ? targetOverlay[locale] : undefined;
    if (overlay !== undefined) {
      issues.push(
        ...validateOverlay(contract, overlay, {
          locale,
          isSourceLocale: false,
          file:
            targetOverlayFiles && Object.hasOwn(targetOverlayFiles, locale)
              ? targetOverlayFiles[locale]
              : undefined,
        }),
      );
    }
  }

  if (issues.length > 0) {
    throw new Error(issues.map((i) => i.message).join("\n"));
  }

  const effectiveSource = mergeEffectiveCatalog(
    baseSource,
    targetOverlay && Object.hasOwn(targetOverlay, source) ? targetOverlay[source] : undefined,
    {
      baseContract: contract,
      locale: source,
      isSourceLocale: true,
      file:
        targetOverlayFiles && Object.hasOwn(targetOverlayFiles, source)
          ? targetOverlayFiles[source]
          : undefined,
    },
  );

  const effectiveLocales = Object.create(null) as Record<string, RawMessages>;
  for (const locale of sortedKeys(locales)) {
    effectiveLocales[locale] = mergeEffectiveCatalog(
      locales[locale]!,
      targetOverlay && Object.hasOwn(targetOverlay, locale) ? targetOverlay[locale] : undefined,
      {
        baseContract: contract,
        locale,
        isSourceLocale: false,
        file:
          targetOverlayFiles && Object.hasOwn(targetOverlayFiles, locale)
            ? targetOverlayFiles[locale]
            : undefined,
      },
    );
  }

  return { contract, source, effectiveSource, effectiveLocales };
}

function compilePart(part: Part): CompactPart {
  if (typeof part === "string") return part;
  switch (part.kind) {
    case "text":
      return [1, part.name];
    case "count":
      return [2, part.name];
    case "number":
      if (part.style === "percent") return [2, part.name, { percent: true }];
      if (part.style === "integer") return [2, part.name, { maxDecimals: 0 }];
      return [2, part.name];
    case "date":
      return [3, part.name, { date: (part.style || "medium") as "short" | "medium" | "long" }];
    case "time":
      return [3, part.name, { time: (part.style || "short") as "short" | "medium" }];
    case "plural": {
      const branches: CompactBranch[] = [...part.branches].map(([k, v]) => [k, compileParts(v)]);
      return [4, part.name, branches];
    }
    case "select": {
      const branches: CompactBranch[] = [...part.branches].map(([k, v]) => [k, compileParts(v)]);
      return [5, part.name, branches];
    }
  }
}

function compileParts(message: Message): CompactParts {
  return message.map(compilePart);
}

/**
 * Compiles one ICU message into a compact runtime representation:
 * plain text messages store the `parseMessage`-decoded literal (e.g. `'{'` → `"{"`), stripping raw ICU syntax.
 */
export function compileMessage(text: string): CompactMessage {
  const ast = parseMessage(text);
  if (ast.length === 0) return "";
  if (ast.length === 1 && typeof ast[0] === "string") return ast[0];
  return compileParts(ast);
}

export interface CompileCatalogOptions {
  readonly locale?: string;
  /** Omit empty string entries (for target locales that fall back to source). Default false. */
  readonly stripEmpty?: boolean;
}

/** Compiles a sorted catalog of raw ICU messages into a zero-parser `CompactCatalog`. */
export function compileCatalog(
  messages: RawMessages,
  { locale, stripEmpty = false }: CompileCatalogOptions = {},
): CompactCatalog {
  const out = Object.create(null) as Record<string, CompactMessage>;
  for (const key of sortedKeys(messages)) {
    const text = messages[key]!;
    if (stripEmpty && text === "") continue;
    try {
      out[key] = compileMessage(text);
    } catch (cause) {
      throw new Error(
        `[i18n] message "${key}"${locale ? ` (${locale})` : ""}: ${(cause as Error).message}`,
        { cause },
      );
    }
  }
  return out;
}

function canonicalParamSignature(params?: MessageParamContract): string {
  if (!params) return "";
  return sortedKeys(params)
    .map((k) => `${k}:${params[k]}`)
    .join(",");
}

/** Deterministic export constant name for a readonly message-key group matching `params`. */
export function messageKeyGroupName(params?: MessageParamContract): string {
  const sig = canonicalParamSignature(params);
  if (sig === "") return "MESSAGE_KEYS_NO_PARAM";
  const readable = sortedKeys(params!)
    .map((k) => `${k.replaceAll(/[^A-Za-z0-9]+/g, "_")}_${params![k]}`)
    .join("_")
    .toUpperCase()
    .replaceAll(/^_+|_+$/g, "");
  const hash = fnv1a64Hex(sig).slice(0, 8);
  return readable ? `MESSAGE_KEYS_${readable}_${hash}` : `MESSAGE_KEYS_${hash}`;
}

/**
 * Returns all source keys (sorted) whose contract satisfies a caller providing `params`,
 * matching TypeScript `MessageKeyFor<Params>` semantics exactly.
 */
export function matchingKeysForContract(
  contract: CatalogContract,
  params?: MessageParamContract,
): readonly string[] {
  const reqKeys = params ? sortedKeys(params) : [];
  const out: string[] = [];
  for (const key of sortedKeys(contract)) {
    const msgParams = contract[key]!;
    const msgKeys = sortedKeys(msgParams);
    if (reqKeys.length === 0) {
      if (msgKeys.length === 0) out.push(key);
      continue;
    }
    if (msgKeys.length !== reqKeys.length) continue;
    const matches = reqKeys.every(
      (name, i) => name === msgKeys[i] && isParamKindAssignable(params![name]!, msgParams[name]!),
    );
    if (matches) out.push(key);
  }
  return out;
}

export interface MessagesBridgeContractOptions {
  readonly source: string;
  readonly contract: CatalogContract;
  readonly locales?: readonly string[];
  readonly localePaths?: Readonly<Record<string, string>>;
  readonly localeSubpackages?: Readonly<Record<string, string>>;
}

/**
 * Deterministic canonical digest input for `bridgeContractHash`.
 * Covers source locale, target locales & logical paths, locale subpackage mapping, and the frozen
 * `MessageParamsMap` key/parameter contract — intentionally excludes display text and translations.
 */
export function messagesBridgeContractInput({
  source,
  contract,
  locales = [],
  localePaths,
  localeSubpackages = {},
}: MessagesBridgeContractOptions): string {
  const sortedLocales = [...new Set(locales)].sort(compareKeys);
  const paths = Object.create(null) as Record<string, string>;
  for (const locale of sortedLocales) {
    paths[locale] =
      localePaths && Object.hasOwn(localePaths, locale)
        ? localePaths[locale]!
        : `@locale/${locale}.json`;
  }
  const subpackages = Object.create(null) as Record<string, string>;
  for (const locale of sortedKeys(localeSubpackages)) {
    subpackages[locale] = localeSubpackages[locale]!;
  }
  const normalizedContract = Object.create(null) as Record<string, MessageParamContract>;
  for (const key of sortedKeys(contract)) {
    const params = contract[key]!;
    const sortedParams = Object.create(null) as Record<string, ParamKind>;
    for (const p of sortedKeys(params)) {
      sortedParams[p] = params[p]!;
    }
    normalizedContract[key] = sortedParams;
  }
  return JSON.stringify({
    v: 1,
    source,
    locales: sortedLocales,
    localePaths: paths,
    localeSubpackages: subpackages,
    contract: normalizedContract,
  });
}

/** Deterministic hex hash of `messagesBridgeContractInput`. */
export function messagesBridgeContractHash(options: MessagesBridgeContractOptions): string {
  return fnv1a64Hex(messagesBridgeContractInput(options));
}

function tsTypeOfParamKind(kind: ParamKind): string {
  switch (kind) {
    case "number":
      return "number";
    case "date":
      return "Date | number";
    case "select":
      return "string";
    case "text":
      return "string | number";
  }
}

function tsTypeOfContract(params: MessageParamContract): string {
  const keys = sortedKeys(params);
  if (keys.length === 0) return "never";
  const fields = keys.map((k) => `readonly ${JSON.stringify(k)}: ${tsTypeOfParamKind(params[k]!)}`);
  return `{ ${fields.join("; ")} }`;
}

function emitJsKey(key: string): string {
  // In JS object literals, `"__proto__": v` sets the prototype instead of defining an own property.
  return key === "__proto__" ? '["__proto__"]' : JSON.stringify(key);
}

function emitJsObjectLiteral(obj: Readonly<Record<string, unknown>>, indent = 0): string {
  const keys = Object.keys(obj);
  if (keys.length === 0) return "{}";
  const pad = " ".repeat(indent + 2);
  const closePad = " ".repeat(indent);
  const entries = keys.map((key) => {
    const val = obj[key];
    const formatted =
      typeof val === "object" && val !== null && !Array.isArray(val)
        ? emitJsObjectLiteral(val as Readonly<Record<string, unknown>>, indent + 2)
        : JSON.stringify(val, null, 2).replaceAll("\n", `\n${pad}`);
    return `${pad}${emitJsKey(key)}: ${formatted},`;
  });
  return `{\n${entries.join("\n")}\n${closePad}}`;
}

export interface GenerateMessagesModuleOptions {
  /** Frozen parameter contract derived from the base source catalog. */
  readonly contract: CatalogContract;
  /** Effective source catalog (base source merged with current target overlay). */
  readonly effectiveSource: RawMessages;
  /** Target locale codes (excluding source), e.g. `["en", "ja"]`. */
  readonly locales?: readonly string[];
  /** Logical path per target locale; defaults to `@locale/<locale>.json`. */
  readonly localePaths?: Readonly<Record<string, string>>;
  /** Subpackage name per target locale, e.g. `{ en: "i18n-en" }`. */
  readonly localeSubpackages?: Readonly<Record<string, string>>;
  /** Extra parameter contracts (e.g. from `col.message({ params })`) to export as `MESSAGE_KEYS_*`. */
  readonly paramGroups?: readonly MessageParamContract[];
  /** Source file description for the generated header comment. */
  readonly generatedFrom?: string;
}

/**
 * Generates `.takten/messages.ts` (`@project/messages`):
 * - `MessageParamsMap` & `MessageKey` & `MessageKeyFor<Params>` (frozen across build targets)
 * - Grouped readonly key sets (`MESSAGE_KEYS_NO_PARAM`, plus parameterized groups for `DataReader.oneOf`)
 * - `localePaths` & `localeSubpackages`
 * - Precompiled `sourceCatalog: CompactCatalog` (decoded literals, zero raw ICU syntax)
 */
export function generateMessagesModule({
  contract,
  effectiveSource,
  locales = [],
  localePaths,
  localeSubpackages = {},
  paramGroups = [],
  generatedFrom,
}: GenerateMessagesModuleOptions): string {
  const keys = sortedKeys(contract);
  for (const key of keys) {
    if (!Object.hasOwn(effectiveSource, key)) {
      throw new Error(`[i18n] effectiveSource is missing source contract key "${key}"`);
    }
  }
  for (const key of sortedKeys(effectiveSource)) {
    if (!Object.hasOwn(contract, key)) {
      throw new Error(`[i18n] effectiveSource contains unknown key "${key}" not in contract`);
    }
  }

  const mapLines = keys.map(
    (key) => `  readonly ${JSON.stringify(key)}: ${tsTypeOfContract(contract[key]!)};`,
  );

  // Collect all unique parameter groups: always zero-param, plus every contract present in source or requested.
  const groupsByName = new Map<string, MessageParamContract>();
  groupsByName.set("MESSAGE_KEYS_NO_PARAM", {});
  for (const key of keys) {
    const params = contract[key]!;
    groupsByName.set(messageKeyGroupName(params), params);
  }
  for (const params of paramGroups) {
    groupsByName.set(messageKeyGroupName(params), params);
  }

  const groupNames = [...groupsByName.keys()].sort((a, b) => {
    if (a === "MESSAGE_KEYS_NO_PARAM") return -1;
    if (b === "MESSAGE_KEYS_NO_PARAM") return 1;
    return compareKeys(a, b);
  });

  const groupExports = groupNames.map((name) => {
    const params = groupsByName.get(name)!;
    const matched = matchingKeysForContract(contract, params);
    const tsParam = tsTypeOfContract(params);
    return `export const ${name} = ${JSON.stringify(matched, null, 2)} as const satisfies readonly MessageKeyFor<${tsParam}>[];`;
  });

  const sortedLocales = [...new Set(locales)].sort(compareKeys);
  const pathsObj = Object.create(null) as Record<string, string>;
  for (const locale of sortedLocales) {
    pathsObj[locale] =
      localePaths && Object.hasOwn(localePaths, locale)
        ? localePaths[locale]!
        : `@locale/${locale}.json`;
  }
  const subpkgObj = Object.create(null) as Record<string, string>;
  for (const locale of sortedKeys(localeSubpackages)) {
    subpkgObj[locale] = localeSubpackages[locale]!;
  }

  const compiledSource = compileCatalog(effectiveSource);
  const header = generatedFrom
    ? `// Generated from ${generatedFrom}. Do not edit.`
    : "// Generated by @takten/i18n/compiler. Do not edit.";

  return `${header}
import type { CompactCatalog, MessageKeyFor as EngineMessageKeyFor } from "@takten/i18n";

export interface MessageParamsMap {
${mapLines.join("\n")}
}

export type MessageKey = keyof MessageParamsMap;

export type MessageKeyFor<Params = never> = EngineMessageKeyFor<MessageParamsMap, Params>;

${groupExports.join("\n\n")}

export const localePaths = ${emitJsObjectLiteral(pathsObj)} as const;

export const localeSubpackages = ${emitJsObjectLiteral(subpkgObj)} as const;

export const sourceCatalog: CompactCatalog = ${emitJsObjectLiteral(compiledSource)};
`;
}

/**
 * Statically validates a scene/prefab `Text2D` (`message === true`) key and JSON `params` string
 * against the frozen source `CatalogContract`, including finite ECMAScript Date range `|v| <= 8.64e15`.
 */
export function validateSceneMessageParams(
  contract: CatalogContract,
  key: string,
  paramsJson?: string,
): readonly SceneMessageIssue[] {
  if (!Object.hasOwn(contract, key)) {
    return [
      {
        code: "missing-key",
        key,
        message: `unknown message key "${key}"`,
      },
    ];
  }
  const raw = paramsJson ?? "";
  let parsed: Record<string, unknown>;
  if (raw === "") {
    parsed = {};
  } else {
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch (cause) {
      return [
        {
          code: "invalid-params-json",
          key,
          message: `message "${key}": invalid params JSON: ${(cause as Error).message}`,
        },
      ];
    }
    if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
      return [
        {
          code: "invalid-params-json",
          key,
          message: `message "${key}": params must be a flat JSON object`,
        },
      ];
    }
    parsed = decoded as Record<string, unknown>;
  }

  const expected = contract[key]!;
  const issues: SceneMessageIssue[] = [];

  for (const name of sortedKeys(expected)) {
    if (!Object.hasOwn(parsed, name)) {
      issues.push({
        code: "missing-param",
        key,
        param: name,
        message: `message "${key}": missing required parameter "${name}" (${expected[name]})`,
      });
      continue;
    }
    const v = parsed[name];
    const kind = expected[name]!;
    switch (kind) {
      case "number":
        if (typeof v !== "number" || !Number.isFinite(v)) {
          issues.push({
            code: "invalid-param-value",
            key,
            param: name,
            message: `message "${key}": parameter "${name}" must be a finite number`,
          });
        }
        break;
      case "date":
        if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > MAX_DATE_MS) {
          issues.push({
            code: "invalid-param-value",
            key,
            param: name,
            message: `message "${key}": date parameter "${name}" must be a finite millisecond timestamp within ±8.64e15`,
          });
        }
        break;
      case "select":
        if (typeof v !== "string") {
          issues.push({
            code: "invalid-param-value",
            key,
            param: name,
            message: `message "${key}": select parameter "${name}" must be a string`,
          });
        }
        break;
      case "text":
        if (typeof v !== "string" && (typeof v !== "number" || !Number.isFinite(v))) {
          issues.push({
            code: "invalid-param-value",
            key,
            param: name,
            message: `message "${key}": parameter "${name}" must be a string or finite number`,
          });
        }
        break;
    }
  }

  for (const name of sortedKeys(parsed)) {
    if (!Object.hasOwn(expected, name)) {
      issues.push({
        code: "unknown-param",
        key,
        param: name,
        message: `message "${key}": unknown excess parameter "${name}"`,
      });
    }
  }

  return issues;
}

function readJsonMessages(json: string, file: string): [string, DataReader][] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (cause) {
    throw new Error(`"${file}": not valid JSON: ${String(cause)}`, { cause });
  }
  const r = new DataReader(raw, `"${file}"`);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) r.fail("expected an object");
  return Object.keys(raw as object).map((key) => [key, r.at(key)]);
}

/** Compares a raw translation JSON file against a base source catalog, using the unified parameter contract. */
export function reportCatalog(source: RawMessages, json: string, file: string): CatalogReport {
  const contract = extractCatalogContract(source);
  const translated = readJsonMessages(json, file);
  const done = new Set<string>();
  const unknown: string[] = [];
  const invalid: { key: string; problem: string }[] = [];
  for (const [key, r] of translated) {
    if (r.value === "") continue;
    const sourceParams = Object.hasOwn(contract, key) ? contract[key] : undefined;
    if (sourceParams === undefined) {
      unknown.push(key);
      continue;
    }
    done.add(key);
    try {
      r.parsed((text) => {
        const ast = parseMessage(text);
        const transParams = extractParamContract(ast);
        for (const name of sortedKeys(transParams)) {
          const expected = transParams[name]!;
          const provided = Object.hasOwn(sourceParams, name) ? sourceParams[name] : undefined;
          if (provided === undefined) {
            throw new Error(`the source message has no parameter "${name}"`);
          }
          if (!isParamKindAssignable(provided, expected)) {
            throw new Error(`"${name}" is not a ${expected} in the source message`);
          }
        }
        return ast;
      });
    } catch (error) {
      invalid.push({ key, problem: (error as Error).message });
    }
  }
  return { missing: Object.keys(source).filter((key) => !done.has(key)), unknown, invalid };
}

/** Every month, every hour (some languages name parts of the day) and every digit, also in other calendars. */
const DATES = Array.from({ length: 34 }, (_, i) =>
  Date.UTC(2026, 0, 1 + i * 11, i % 24, (i * 7) % 60, (i * 13) % 60),
);

const dateText = (formats: Formats, style: DateStyle): string =>
  DATES.map((date) => formats.date(date, { ...style, utc: true })).join("");

const numberText = (formats: Formats, percent: boolean): string =>
  formats.number(-1234567890.123, { percent, maxDecimals: 3 });

function partText(formats: Formats, part: Part): string {
  if (typeof part === "string") return part;
  switch (part.kind) {
    case "text":
      return "";
    case "count":
      return numberText(formats, false);
    case "number":
      return numberText(formats, part.style === "percent");
    case "date":
      return dateText(formats, {
        date: (part.style || "medium") as "short" | "medium" | "long",
      });
    case "time":
      return dateText(formats, { time: (part.style || "short") as "short" | "medium" });
    case "plural":
    case "select":
      return [...part.branches.values()].map((branch) => messageText(formats, branch)).join("");
  }
}

const messageText = (formats: Formats, message: Message): string =>
  message.map((part) => partText(formats, part)).join("");

function catalogMessageTexts(
  messages: RawMessages,
  locale: string,
  plurals?: Readonly<Record<string, PluralRule>>,
  file?: string,
): MessageText[] {
  const formats = createFormats(locale, plurals);
  const where = file === undefined ? { locale } : { locale, file };
  const anyFormat = [
    numberText(formats, true),
    ...(["short", "medium", "long"] as const).flatMap((date) => [
      dateText(formats, { date }),
      dateText(formats, { date, time: "medium" }),
    ]),
    dateText(formats, { time: "medium" }),
  ];
  const entries: MessageText[] = [];
  for (const key of sortedKeys(messages)) {
    const raw = messages[key]!;
    if (raw === "") continue;
    entries.push({ ...where, key, text: messageText(formats, parseMessage(raw)) });
  }
  entries.push({ ...where, text: anyFormat.join("") });
  return entries;
}

export interface EffectiveMessageTextsOptions {
  readonly sourceFile?: string;
  readonly localeFiles?: Readonly<Record<string, string>>;
  readonly plurals?: Readonly<Record<string, PluralRule>>;
}

/**
 * Extracts all display characters (including date/number formats and every branch) from resolved
 * effective catalogs (with `targetOverlays` already merged), keeping font subsetting and compiled
 * catalogs on the exact same source of truth.
 */
export function messageTextsFromEffective(
  effective: EffectiveLocalesResult,
  { sourceFile, localeFiles, plurals }: EffectiveMessageTextsOptions = {},
): MessageText[] {
  const out = catalogMessageTexts(effective.effectiveSource, effective.source, plurals, sourceFile);
  for (const locale of sortedKeys(effective.effectiveLocales)) {
    out.push(
      ...catalogMessageTexts(
        effective.effectiveLocales[locale]!,
        locale,
        plurals,
        localeFiles?.[locale],
      ),
    );
  }
  return out;
}

/** Renders a raw ICU message on the fly for editor preview bars using the exact compiler + compact runtime. */
export function previewMessage(
  text: string,
  locale: string,
  params: Readonly<Record<string, ParamValue>> = {},
  plurals?: Readonly<Record<string, PluralRule>>,
): string {
  const compiled = compileMessage(text);
  return renderCompactMessage(compiled, params, createFormats(locale, plurals));
}
