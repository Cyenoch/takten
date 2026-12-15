import { DataReader } from "@takten/assets";

import {
  createFormats,
  type DateStyle,
  type Formats,
  type NumberStyle,
  type PluralRule,
} from "./formats";
import type { ParamValue } from "./messageTypes";

export type CompactParts = readonly CompactPart[];
export type CompactBranch = readonly [selector: string, parts: CompactParts];

/**
 * Precompiled message part for the zero-parser device runtime:
 * - `string`: decoded literal text segment
 * - `[1, name]`: `{name}` text interpolation
 * - `[2, name, style?]`: `{name, number, ...}` or plural `#`
 * - `[3, name, style]`: `{name, date|time, ...}`
 * - `[4, name, branches]`: `{name, plural, ...}`
 * - `[5, name, branches]`: `{name, select, ...}`
 */
export type CompactPart =
  | string
  | readonly [tag: 1, name: string]
  | readonly [tag: 2, name: string, style?: NumberStyle]
  | readonly [tag: 3, name: string, style: DateStyle]
  | readonly [tag: 4, name: string, branches: readonly CompactBranch[]]
  | readonly [tag: 5, name: string, branches: readonly CompactBranch[]];

/** Plain string for parameterless decoded literals; tuple array when interpolation or branching is present. */
export type CompactMessage = string | CompactParts;

/** Precompiled catalog keyed by message key. */
export type CompactCatalog = Readonly<Record<string, CompactMessage>>;

export type CompactParamKind = "number" | "date" | "select" | "text";
export type CompactParamMap = ReadonlyMap<string, CompactParamKind>;
export type CompactCatalogContract = ReadonlyMap<string, CompactParamMap>;

export interface RuntimeCatalog<M = CompactMessage> {
  readonly formats: Formats;
  readonly messages: ReadonlyMap<string, M>;
}

const PLURAL_CATEGORIES = new Set(["zero", "one", "two", "few", "many", "other"]);
const DATE_STYLES = ["short", "medium", "long"] as const;
const TIME_STYLES = ["short", "medium"] as const;

function mergeCompactParamKind(
  a: CompactParamKind,
  b: CompactParamKind,
): CompactParamKind | undefined {
  if (a === b) return a;
  if (a === "text" && (b === "number" || b === "select")) return b;
  if (b === "text" && (a === "number" || a === "select")) return a;
  return undefined;
}

function isCompactParamAssignable(provided: CompactParamKind, expected: CompactParamKind): boolean {
  if (provided === expected) return true;
  return expected === "text" && (provided === "number" || provided === "select");
}

function paramMapsEqual(a: CompactParamMap, b: CompactParamMap): boolean {
  if (a.size !== b.size) return false;
  for (const [name, kind] of a) {
    if (b.get(name) !== kind) return false;
  }
  return true;
}

function describeParamMap(params: CompactParamMap): string {
  if (params.size === 0) return "(no params)";
  return `{ ${[...params.entries()].map(([k, v]) => `${k}: ${v}`).join(", ")} }`;
}

export function extractCompactParams(message: CompactMessage): Map<string, CompactParamKind> {
  const out = new Map<string, CompactParamKind>();
  if (typeof message === "string") return out;
  const visit = (parts: CompactParts): void => {
    for (const part of parts) {
      if (typeof part === "string") continue;
      let kind: CompactParamKind;
      switch (part[0]) {
        case 1:
          kind = "text";
          break;
        case 2:
        case 4:
          kind = "number";
          break;
        case 3:
          kind = "date";
          break;
        case 5:
          kind = "select";
          break;
      }
      const name = part[1];
      const prev = out.get(name);
      if (prev === undefined) {
        out.set(name, kind);
      } else {
        const merged = mergeCompactParamKind(prev, kind);
        if (merged === undefined) {
          throw new Error(`parameter "${name}" cannot be used as both ${prev} and ${kind}`);
        }
        out.set(name, merged);
      }
      if (part[0] === 4 || part[0] === 5) {
        for (const [, branch] of part[2]) visit(branch);
      }
    }
  };
  visit(message);
  return out;
}

/** Extracts the runtime parameter contract map of a compact source catalog. */
export function extractCompactCatalogContract(
  catalog: RuntimeCatalog<CompactMessage>,
): CompactCatalogContract {
  const contract = new Map<string, CompactParamMap>();
  for (const [key, msg] of catalog.messages) {
    contract.set(key, extractCompactParams(msg));
  }
  return contract;
}

function hasPluralPart(parts: CompactParts): boolean {
  for (const part of parts) {
    if (typeof part === "string") continue;
    if (part[0] === 4) return true;
    if (part[0] === 5 && part[2].some(([, branch]) => hasPluralPart(branch))) return true;
  }
  return false;
}

function checkedCompact(catalog: RuntimeCatalog<CompactMessage>): RuntimeCatalog<CompactMessage> {
  for (const msg of catalog.messages.values()) {
    if (typeof msg !== "string" && hasPluralPart(msg)) {
      // Fail eagerly when the host has no Intl.PluralRules and no custom/built-in rule for this locale.
      catalog.formats.plural(1);
      break;
    }
  }
  return catalog;
}

function readNumberStyle(r: DataReader): NumberStyle {
  r.only("minDecimals", "maxDecimals", "percent", "grouping");
  const minDecimals = r.optional("minDecimals", (v) => v.integer(0, 20), undefined);
  const maxDecimals = r.optional("maxDecimals", (v) => v.integer(0, 20), undefined);
  if (minDecimals !== undefined && maxDecimals !== undefined && minDecimals > maxDecimals) {
    throw r.fail(`minDecimals (${minDecimals}) cannot exceed maxDecimals (${maxDecimals})`);
  }
  const percent = r.optional("percent", (v) => v.boolean(), undefined);
  const grouping = r.optional("grouping", (v) => v.boolean(), undefined);
  return {
    ...(minDecimals !== undefined && { minDecimals }),
    ...(maxDecimals !== undefined && { maxDecimals }),
    ...(percent !== undefined && { percent }),
    ...(grouping !== undefined && { grouping }),
  };
}

function readDateStyle(r: DataReader): DateStyle {
  r.only("date", "time", "utc");
  const date = r.optional("date", (v) => v.oneOf(DATE_STYLES), undefined);
  const time = r.optional("time", (v) => v.oneOf(TIME_STYLES), undefined);
  const utc = r.optional("utc", (v) => v.boolean(), undefined);
  if (date === undefined && time === undefined) {
    throw r.fail('expected "date" or "time" style');
  }
  return {
    ...(date !== undefined && { date }),
    ...(time !== undefined && { time }),
    ...(utc !== undefined && { utc }),
  };
}

function readCompactPart(r: DataReader): CompactPart {
  if (typeof r.value === "string") return r.value;
  const items = r.list();
  if (items.length < 2 || items.length > 3) throw r.fail("expected a compact message part tuple");
  const tag = items[0]!.integer(1, 5);
  const name = items[1]!.string();
  if (name === "") throw items[1]!.fail("parameter name cannot be empty");
  switch (tag) {
    case 1:
      if (items.length !== 2) throw r.fail("text part expects 2 elements");
      return [1, name];
    case 2:
      return items.length === 3 ? [2, name, readNumberStyle(items[2]!)] : [2, name];
    case 3:
      if (items.length !== 3) throw r.fail("date/time part expects 3 elements");
      return [3, name, readDateStyle(items[2]!)];
    case 4:
    case 5: {
      if (items.length !== 3) throw r.fail("branching part expects 3 elements");
      const branchEntries = items[2]!.list();
      const seen = new Set<string>();
      const branches: CompactBranch[] = [];
      for (const entry of branchEntries) {
        const pair = entry.list();
        if (pair.length !== 2) throw entry.fail("expected [selector, parts]");
        const selector = pair[0]!.string();
        if (tag === 4 && !PLURAL_CATEGORIES.has(selector) && !/^=\d+$/.test(selector)) {
          throw pair[0]!.fail(`invalid plural branch "${selector}"`);
        }
        if (seen.has(selector)) throw pair[0]!.fail(`duplicate branch "${selector}"`);
        seen.add(selector);
        branches.push([selector, readCompactParts(pair[1]!)]);
      }
      if (!seen.has("other")) throw items[2]!.fail('missing required "other" branch');
      return tag === 4 ? [4, name, branches] : [5, name, branches];
    }
    default:
      throw r.fail(`unknown part tag ${tag}`);
  }
}

function readCompactParts(r: DataReader): CompactParts {
  return r.list().map(readCompactPart);
}

function readValidatedMessage(entry: DataReader): {
  readonly message: CompactMessage;
  readonly params: CompactParamMap;
} {
  const message: CompactMessage =
    typeof entry.value === "string" ? entry.value : readCompactParts(entry);
  let params: CompactParamMap;
  try {
    params = extractCompactParams(message);
  } catch (cause) {
    throw entry.fail(cause instanceof Error ? cause.message : String(cause));
  }
  return { message, params };
}

/**
 * Validates and builds a compact source catalog (including per-App `sourceCatalog` override
 * and `replaceCatalog(source, ...)`). When `baseContract` is provided, enforces the frozen
 * public contract: all defined keys must remain present with identical parameter contracts,
 * and no unknown keys may be added.
 */
export function compactSourceCatalog(
  locale: string,
  catalog: CompactCatalog,
  plurals?: Readonly<Record<string, PluralRule>>,
  baseContract?: CompactCatalogContract,
  sourceLabel = `source (${locale})`,
): RuntimeCatalog<CompactMessage> {
  const root = new DataReader(catalog, sourceLabel);
  if (typeof catalog !== "object" || catalog === null || Array.isArray(catalog)) {
    throw root.fail("expected an object");
  }
  const messages = new Map<string, CompactMessage>();
  for (const key of Object.keys(catalog)) {
    const entry = root.at(key);
    const { message, params } = readValidatedMessage(entry);
    if (baseContract !== undefined) {
      const expected = baseContract.get(key);
      if (expected === undefined) {
        throw entry.fail(`unknown key "${key}" not present in defined source catalog`);
      }
      if (!paramMapsEqual(expected, params)) {
        throw entry.fail(
          `changes parameter contract from ${describeParamMap(expected)} to ${describeParamMap(params)}`,
        );
      }
    }
    messages.set(key, message);
  }
  if (baseContract !== undefined) {
    for (const key of baseContract.keys()) {
      if (!messages.has(key)) {
        throw root.fail(`missing defined source key "${key}"`);
      }
    }
  }
  return checkedCompact({ formats: createFormats(locale, plurals), messages });
}

/**
 * Validates and builds a translated `CompactCatalog` (from wire JSON, `localeCatalogs`, or
 * `replaceCatalog(locale, ...)`) against `baseContract` BEFORE entering cache or runtime state.
 */
export function validateCompactTranslationObject(
  locale: string,
  raw: unknown,
  label: string,
  baseContract: CompactCatalogContract,
  plurals?: Readonly<Record<string, PluralRule>>,
): RuntimeCatalog<CompactMessage> {
  const root = new DataReader(raw, label);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw root.fail("expected an object");
  }
  const messages = new Map<string, CompactMessage>();
  for (const key of Object.keys(raw as object)) {
    const sourceParams = baseContract.get(key);
    if (sourceParams === undefined) continue;
    const entry = root.at(key);
    if (typeof entry.value === "string") {
      if (entry.value === "") continue;
      messages.set(key, entry.value);
      continue;
    }
    const { message, params: transParams } = readValidatedMessage(entry);
    for (const [paramName, expected] of transParams) {
      const provided = sourceParams.get(paramName);
      if (provided === undefined) {
        throw entry.fail(`the source message has no parameter "${paramName}"`);
      }
      if (!isCompactParamAssignable(provided, expected)) {
        throw entry.fail(
          `parameter "${paramName}" is ${provided} in the source message, cannot be used as ${expected}`,
        );
      }
    }
    messages.set(key, message);
  }
  return checkedCompact({ formats: createFormats(locale, plurals), messages });
}

/** Reads and validates a precompiled `CompactCatalog` JSON payload (zero ICU parser). */
export function readCompactCatalog(
  locale: string,
  json: string,
  file: string,
  source: RuntimeCatalog<CompactMessage>,
  plurals?: Readonly<Record<string, PluralRule>>,
  baseContract?: CompactCatalogContract,
): RuntimeCatalog<CompactMessage> {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (cause) {
    throw new Error(`"${file}": not valid JSON: ${String(cause)}`, { cause });
  }
  const contract = baseContract ?? extractCompactCatalogContract(source);
  return validateCompactTranslationObject(locale, raw, `"${file}"`, contract, plurals);
}

const ACCENTS: ReadonlyMap<string, string> = new Map(
  [..."aàbƀcçdðeéfƒgĝhĥiîjĵkķlļnñoôpþrŕsštţuûwŵyýzž"].reduce<[string, string][]>((all, c, i, s) => {
    if (i % 2 === 0)
      all.push([c, s[i + 1] as string], [c.toUpperCase(), (s[i + 1] as string).toUpperCase()]);
    return all;
  }, []),
);

function pseudoText(text: string): string {
  const accented = [...text].map((c) => ACCENTS.get(c) ?? c).join("");
  return accented + "~".repeat(Math.ceil(text.trim().length * 0.4));
}

function mapCompactText(parts: CompactParts, change: (text: string) => string): CompactParts {
  return parts.map((part) => {
    if (typeof part === "string") return change(part);
    if (part[0] === 4) {
      return [4, part[1], part[2].map(([k, v]) => [k, mapCompactText(v, change)] as const)];
    }
    if (part[0] === 5) {
      return [5, part[1], part[2].map(([k, v]) => [k, mapCompactText(v, change)] as const)];
    }
    return part;
  });
}

/**
 * Pseudo-localizes a precompiled source catalog (`PSEUDO_LOCALE = "en-XA"`):
 * accents literal segments, extends them by 40%, and wraps every message in `[...]`.
 */
export function pseudoCompactCatalog(
  source: RuntimeCatalog<CompactMessage>,
): RuntimeCatalog<CompactMessage> {
  const messages = new Map<string, CompactMessage>();
  for (const [key, message] of source.messages) {
    if (typeof message === "string") {
      messages.set(key, `[${pseudoText(message)}]`);
    } else {
      messages.set(key, ["[", ...mapCompactText(message, pseudoText), "]"]);
    }
  }
  return { formats: source.formats, messages };
}

function findBranch(branches: readonly CompactBranch[], key: string): CompactParts | undefined {
  for (const [selector, parts] of branches) {
    if (selector === key) return parts;
  }
  return undefined;
}

function renderCompactParts(
  parts: CompactParts,
  params: Readonly<Record<string, ParamValue>>,
  formats: Formats,
): string {
  let out = "";
  for (const part of parts) {
    if (typeof part === "string") {
      out += part;
      continue;
    }
    const name = part[1];
    const value = Object.hasOwn(params, name) ? params[name] : undefined;
    if (value === undefined) throw new Error(`parameter "${name}" is missing`);
    switch (part[0]) {
      case 1:
        out += String(value);
        break;
      case 2:
        out += formats.number(value as number, part[2]);
        break;
      case 3:
        out += formats.date(value as Date | number, part[2]);
        break;
      case 4: {
        const branches = part[2];
        const branch =
          findBranch(branches, `=${value}`) ??
          findBranch(branches, formats.plural(value as number)) ??
          (findBranch(branches, "other") as CompactParts);
        out += renderCompactParts(branch, params, formats);
        break;
      }
      case 5: {
        const branches = part[2];
        const branch =
          findBranch(branches, String(value)) ?? (findBranch(branches, "other") as CompactParts);
        out += renderCompactParts(branch, params, formats);
        break;
      }
    }
  }
  return out;
}

/** Renders a precompiled `CompactMessage` with zero ICU syntax parsing. */
export function renderCompactMessage(
  message: CompactMessage,
  params: Readonly<Record<string, ParamValue>>,
  formats: Formats,
): string {
  if (typeof message === "string") return message;
  return renderCompactParts(message, params, formats);
}
