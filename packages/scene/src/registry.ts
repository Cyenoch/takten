import {
  utf8ByteLength,
  type AnyComponentDef,
  type AnyDataComponentDef,
  type AnyScalarFieldDef,
  type ComponentSchema,
  type ExclusiveRelationDef,
  type FieldDef,
  type FieldRole,
  type TagDef,
} from "@takten/ecs";
import { colorText } from "@takten/math";

import type {
  Authoring,
  ComponentSource,
  Preset,
  PresetComponents,
  ReportResolvedIssue,
} from "./authoring";
import type { ResolvedEntity } from "./resolve";
import { derivedCount, fixedArrayEntries } from "./fixedArray";
import { isEntityPath, isLocalId, isReservedKey } from "./ids";
import {
  compareKeys,
  isObject,
  jsonEqual,
  own,
  sortedKeys,
  type JsonObject,
  type JsonValue,
} from "./json";
import { nameIndices, type NameList } from "./load";
import { fieldHints, mergeEntries, unitOf } from "./metadata";
import { FIELDS, GROUPS, VALUES, titleOf, type Title, type TitleHint } from "./titles";

export type ScalarFieldType =
  | {
      readonly kind: "number" | "integer";
      readonly default: number;
      readonly min: number;
      readonly max: number;
      readonly step?: number;
      readonly angle?: true;
    }
  | { readonly kind: "boolean"; readonly default: boolean }
  /** Documents store the name, the component stores the number or symbol string. */
  | {
      readonly kind: "enum";
      readonly default: string;
      readonly values: Readonly<Record<string, number>>;
      /** The project's list the names come from, e.g. `layer`. Such a value is never left out as a default. */
      readonly names?: string;
      /** True when backed by an ECS `enumField` whose runtime storage accepts symbol strings directly. */
      readonly symbols?: true;
      readonly deferred?: true;
    }
  /** A mask: documents store names separated by spaces, sorted; the component stores their bits. */
  | {
      readonly kind: "flags";
      readonly default: string;
      /** Name to bit index. */
      readonly values: Readonly<Record<string, number>>;
      readonly names: string;
    }
  /** Documents store "#rrggbb", or with alpha "#rrggbbaa"; the component stores 0xRRGGBB or 0xRRGGBBAA. */
  | { readonly kind: "color"; readonly default: string; readonly alpha: boolean }
  /** Documents store the path ("" = none) or inline short string; the component stores the handle or string. */
  | {
      readonly kind: "asset";
      readonly default: string;
      readonly asset: string;
      readonly inSteps?: true;
      /** Byte limit when backed by an ECS `shortString` field. */
      readonly maxBytes?: number;
    }
  /** Documents store the id of an entity, relative to the document that writes it. */
  | { readonly kind: "entity"; readonly default: null; readonly strictReference?: true };

/** An ECS `fixedArray`, keyed by explicit slot or by item ID in lexical order. */
export interface ListFieldType {
  readonly kind: "list";
  readonly default: JsonObject;
  readonly item: ScalarFieldType;
  readonly capacity: number;
}

export type FieldType = ScalarFieldType | ListFieldType;

/** A field with a file of a kind like `"texture"`; the kind is passed to the compiler's `resolveAsset`. */
interface FileHints {
  readonly asset: string;
  /**
   * Whether systems of the simulation read the file. Then a switch to a scene that names it is refused until it has
   * loaded. False for what is only seen or heard, and may arrive late.
   */
  readonly inSteps: boolean;
}

/** A text or the name of a part is no file; neither is what every other field holds. */
interface NoFileHints {
  readonly asset?: "string" | "part";
  readonly inSteps?: undefined;
}

export type FieldHints = CommonHints & (FileHints | NoFileHints);

/** A value of another field of the component: names of an enum, true and false, or whole numbers, e.g. a count. */
export interface FieldCondition {
  readonly field: string;
  readonly values: readonly (string | boolean | number)[];
}

interface CommonHints {
  /** An empty entity field is allowed. If a target is named it must resolve. */
  readonly strictReference?: true;
  readonly description?: string;
  readonly hidden?: boolean;
  /** Defaults to authored. A countOf field always derives its value from the list. */
  readonly role?: FieldRole;
  /** Opt system state into step overrides. */
  readonly debug?: boolean;
  /** An authored initial value that a system subsequently writes. */
  readonly initialOnly?: boolean;
  /** Keys that mean the same everywhere, like `alpha`, have a name already. */
  readonly title?: TitleHint;
  /** Fields with the same group stand together in the editor and the docs; `Authoring.groups` names it. */
  readonly group?: string;
  /**
   * What follows the number in the editor: a symbol such as "px/s", or a text per language such as
   * `{ en: "steps", "zh-CN": "步" }`. Angles have theirs.
   */
  readonly unit?: string | Title;
  /** Folded away in the editor until it is changed or searched for. */
  readonly advanced?: true;
  /** Only systems write it: shown in the running game, not while editing. */
  readonly state?: true;
  /** It counts the items of this list, `size` numbers each. The editor writes it together with the list. */
  readonly countOf?: { readonly field: string; readonly size: number };
  /** Enforced when a document is read or edited, and the range of the editor's slider. */
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  /**
   * The number is 0xRRGGBB, and documents store "#rrggbb": a colour picker in the editor, mixed by channel in
   * animations. `"alpha"`: it is 0xRRGGBBAA, and documents store "#rrggbbaa".
   */
  readonly color?: true | "alpha";
  /** Radians: degrees in the editor, turned the shorter way round when animations are mixed. */
  readonly angle?: true;
  /**
   * The number is an index into a list the project defines, e.g. `"layer"` for `Sprite.layer`; documents
   * store the name. With `bits` it is a mask, and documents store the names of the bits that are set.
   */
  readonly names?: string;
  readonly bits?: true;
  readonly enum?: Readonly<Record<string, number>>;
  /** Resolve project catalog entries after the document and its companion data are loaded. */
  readonly deferred?: true;
  /** Names of the values of `enum` or `names`. Values that mean the same everywhere, like `none`, have one already. */
  readonly enumTitles?: Readonly<Record<string, TitleHint>>;
  /**
   * The field has no effect unless the other one has one of these values, and applies itself. Only for display: the
   * value stays, and files and commands can set it. Ask `fieldApplies`.
   */
  readonly onlyFor?: FieldCondition;
}

/**
 * Rewrites the fields a document wrote from one version to the next. It gets whatever was written:
 * a component without its default values, or only the overridden fields.
 */
export type Migration = (
  fields: JsonObject,
  type: ComponentType,
  mode: "full" | "override",
) => JsonObject;

export interface ComponentAuthoring<TSchema extends ComponentSchema = ComponentSchema> {
  readonly domain?: "game" | "presentation";
  readonly title?: TitleHint;
  readonly fields?: { readonly [K in keyof TSchema]?: FieldHints };
  /** Raise it whenever a field is renamed, removed or changes meaning. Default 1. */
  readonly version?: number;
  /** `migrations[n]` goes from version `n` to `n + 1`; every step below `version` is required. */
  readonly migrations?: Readonly<Record<number, Migration>>;
  /** Relations an entity with this component must have. Register them first. */
  readonly needs?: readonly ExclusiveRelationDef[];
}

export interface RelationAuthoring {
  readonly domain?: "game" | "presentation";
  readonly title?: TitleHint;
  /** The target may be left out. */
  readonly optional?: true;
}

/** How the editor shows a field; see `FieldHints`. */
export interface FieldLabel {
  readonly title: Title;
  readonly group: string | null;
  readonly unit: Title | null;
  readonly advanced: boolean;
  readonly role: FieldRole;
  readonly hidden: boolean;
  readonly debug: boolean;
  readonly initialOnly?: boolean;
  readonly description: string | null;
  readonly countOf: { readonly field: string; readonly size: number } | null;
  /** For every value of an enum or mask, by the name that documents store; empty for other fields. */
  readonly enumTitles: ReadonlyMap<string, Title>;
  readonly onlyFor: FieldCondition | null;
}

function enumTitlesOf(where: string, type: FieldType, hints: FieldHints): Map<string, Title> {
  const item = type.kind === "list" ? type.item : type;
  const values = item.kind === "enum" || item.kind === "flags" ? item.values : {};
  const given = hints.enumTitles ?? {};
  for (const value of Object.keys(given)) {
    // A package may name what is in most projects' lists, like the layer `ui`.
    if (hints.names === undefined && !Object.hasOwn(values, value)) {
      throw new Error(
        `[scene] ${where} has a title for "${value}", which is not one of its values`,
      );
    }
  }
  return new Map(
    Object.keys(values).map((value) => {
      const hint = given[value];
      // The project chose the names of its lists, and code uses them.
      if (hints.names !== undefined && !hint) return [value, { en: value, "zh-CN": value }];
      return [value, titleOf(value, hint ?? VALUES.get(value))];
    }),
  );
}

const labelOf = (where: string, field: string, type: FieldType, hints: FieldHints): FieldLabel => ({
  title: titleOf(field, hints.title ?? FIELDS.get(field)),
  group: hints.group ?? null,
  unit: hints.unit === undefined ? null : unitOf(hints.unit),
  advanced: hints.advanced === true,
  role: hints.role ?? "authored",
  hidden: hints.hidden === true,
  debug: hints.debug === true,
  ...(hints.initialOnly && { initialOnly: true }),
  description: hints.description ?? null,
  countOf: hints.countOf ?? null,
  enumTitles: enumTitlesOf(where, type, hints),
  onlyFor: hints.onlyFor ?? null,
});

type Fields = Pick<ComponentType, "fields" | "labels">;

function checkCondition(component: string, field: string, { fields, labels }: Fields): void {
  const fail = (message: string) => {
    throw new Error(`[scene] ${component}.${field} is only for some values of ${message}`);
  };
  const seen = new Set([field]);
  let condition = labels.get(field)?.onlyFor;
  if (!condition) return;
  const type = fields.get(condition.field);
  if (type?.kind !== "enum" && type?.kind !== "boolean" && type?.kind !== "integer") {
    return fail(`"${condition.field}", which is not an enum, boolean or integer of the component`);
  }
  for (const value of condition.values) {
    const known =
      type.kind === "enum"
        ? typeof value === "string" && Object.hasOwn(type.values, value)
        : type.kind === "boolean"
          ? typeof value === "boolean"
          : Number.isInteger(value) && Number(value) >= type.min && Number(value) <= type.max;
    if (!known) fail(`"${condition.field}", which cannot be ${JSON.stringify(value)}`);
  }
  for (; condition; condition = labels.get(condition.field)?.onlyFor) {
    if (seen.has(condition.field)) return fail(`"${condition.field}", which depends on it as well`);
    seen.add(condition.field);
  }
}

/**
 * Whether a field has an effect next to these values of its component, written as in documents; what is left out has
 * its default.
 */
export function fieldApplies(
  type: Fields,
  field: string,
  values: Readonly<Record<string, JsonValue>>,
): boolean {
  const condition = type.labels.get(field)?.onlyFor;
  if (!condition) return true;
  const value = componentFieldValue(type, values, condition.field);
  return (
    condition.values.some((each) => each === value) && fieldApplies(type, condition.field, values)
  );
}

/** Effective value for a resolved component. Runtime inspection may supply the actual ECS count. */
export function componentFieldValue(type: Fields, values: JsonObject, field: string): JsonValue {
  const value = own(values, field);
  if (value !== undefined) return value;
  const count = type.labels.get(field)?.countOf;
  if (count) {
    const list = type.fields.get(count.field);
    const items = own(values, count.field);
    if (list?.kind === "list" && isObject(items)) {
      const size = derivedCount(fixedArrayEntries(list, items), count.size);
      if (typeof size === "number") return size;
    }
  }
  return type.fields.get(field)?.default ?? null;
}

/** Check the completed list, after a sparse override has been applied. */
export function validateList(
  type: ComponentType,
  field: string,
  list: ListFieldType,
  value: JsonObject,
  fail: (field: string, message: string) => void,
): void {
  const layout = fixedArrayEntries(list, value);
  if (typeof layout === "string") return fail(field, layout);
  for (const [key, { countOf }] of type.labels) {
    if (countOf?.field !== field) continue;
    const count = derivedCount(layout, countOf.size);
    if (typeof count === "string") fail(field, count);
    else normalizeField(type.fields.get(key)!, count, "full", (message) => fail(key, message));
  }
}

/**
 * Something documents can give an entity. A relation looks like a component there, with the other entity in its
 * only field `target`.
 */
export type ComponentType = {
  readonly domain?: "game" | "presentation";
  readonly name: string;
  readonly title: Title;
  readonly source: ComponentSource;
  readonly version: number;
  /** In schema order; empty for tags. */
  readonly fields: ReadonlyMap<string, FieldType>;
  /** For every field. */
  readonly labels: ReadonlyMap<string, FieldLabel>;
  readonly migrations: Readonly<Record<number, Migration>>;
  /** Names of the relations it needs. */
  readonly needs: readonly string[];
} & (
  | { readonly def: AnyComponentDef; readonly relation: null }
  | { readonly def: ExclusiveRelationDef; readonly relation: { readonly optional: boolean } }
);

export type FieldOperation = "source" | "initial" | "step" | "promotion";

/** A null result grants field access. The caller still checks the target entity and session mode. */
export function fieldWriteError(
  type: ComponentType,
  name: string,
  operation: FieldOperation,
): string | null {
  const label = type.labels.get(name);
  const field = type.fields.get(name);
  if (!field || !label) return `${type.name} has no field "${name}"`;
  const denied = `${type.name}.${name}: ${operation} write denied`;
  if (label.role === "derived") {
    return `${denied}, derived value${label.countOf ? `, edit ${label.countOf.field} instead` : ""}`;
  }
  if (label.role === "state" && !(operation === "step" && label.debug)) {
    return `${denied}, system-owned state`;
  }
  if (operation === "step" && label.initialOnly) return `${denied}, initial value only`;
  if (operation === "source" || operation === "promotion") return null;
  if (
    type.relation ||
    field.kind === "list" ||
    (field.kind === "asset" &&
      (field.inSteps ||
        field.asset === "part" ||
        (field.asset === "string" && field.maxBytes === undefined)))
  ) {
    return `${denied}, the live scalar writer cannot change this ${type.relation ? "relation" : field.kind}`;
  }
  return null;
}

/** Check imported and interactive edits in document notation before encoding ECS values. */
export function normalizePlayField(
  type: ComponentType,
  field: string,
  value: unknown,
  operation: "initial" | "step",
  where: string,
): JsonValue {
  const error = fieldWriteError(type, field, operation);
  if (error) throw new Error(`${where}: ${error}`);
  const fail = (message: string): never => {
    throw new Error(`${where}: ${type.name}.${field}: ${message}`);
  };
  const of = type.fields.get(field)!;
  const checked = normalizeField(of, value, "full", fail)!;
  const unknown = unknownNames(of, checked);
  if (unknown.length > 0) fail(`unknown names: ${unknown.join(", ")}`);
  return checked;
}

export const F32_MAX = 3.4028234663852886e38;

/** Where alpha is possible, a colour without the last two digits is opaque. */
export const colorPattern = (alpha: boolean): string =>
  `^#[0-9a-fA-F]{6}${alpha ? "([0-9a-fA-F]{2})?" : ""}$`;
const RGB = new RegExp(colorPattern(false));
const RGBA = new RegExp(colorPattern(true));

const NUMBER_RANGES = {
  f32: { kind: "number", min: -F32_MAX, max: F32_MAX },
  f64: { kind: "number", min: -Number.MAX_VALUE, max: Number.MAX_VALUE },
  i32: { kind: "integer", min: -0x80000000, max: 0x7fffffff },
  u32: { kind: "integer", min: 0, max: 0xffffffff },
  i16: { kind: "integer", min: -0x8000, max: 0x7fff },
  u16: { kind: "integer", min: 0, max: 0xffff },
  i8: { kind: "integer", min: -0x80, max: 0x7f },
  u8: { kind: "integer", min: 0, max: 0xff },
} as const;

const BITS: Readonly<Record<string, number>> = { u8: 8, i8: 8, u16: 16, i16: 16, u32: 32, i32: 32 };

function namedType(
  where: string,
  def: AnyScalarFieldDef,
  list: string,
  lists: ReadonlyMap<string, ReadonlyMap<string, number>>,
  bits: boolean,
): ScalarFieldType {
  const indices = lists.get(list);
  if (!indices) {
    throw new Error(
      `[scene] ${where} stores a ${list}; give the names to the registry: new ComponentRegistry({ names: { ${list}: [...] } })`,
    );
  }
  const width = BITS[def.kind];
  const stored = Number(def.defaultValue);
  const values = Object.fromEntries(indices);
  if (width === undefined) throw new Error(`[scene] ${where}: names need an integer field`);
  if (bits) {
    const tooHigh = [...indices].find(([, i]) => i >= width);
    if (tooHigh) {
      throw new Error(
        `[scene] ${where} holds ${width} bits, but ${list} "${tooHigh[0]}" is bit ${tooHigh[1]}`,
      );
    }
    const set = [...indices].filter(([, i]) => (stored >>> i) & 1).map(([name]) => name);
    return { kind: "flags", default: set.sort(compareKeys).join(" "), values, names: list };
  }
  const name = [...indices].find(([, i]) => i === stored)?.[0];
  if (name === undefined) {
    throw new Error(
      `[scene] ${where} defaults to ${stored}, but ${list} has no name with that index`,
    );
  }
  return { kind: "enum", default: name, values, names: list };
}

function scalarType(
  where: string,
  def: AnyScalarFieldDef,
  hints: FieldHints,
  lists: ReadonlyMap<string, ReadonlyMap<string, number>>,
): ScalarFieldType {
  if (hints.strictReference && def.kind !== "eid")
    throw new Error(`[scene] ${where}: strictReference requires an entity field`);
  if (def.symbols !== undefined) {
    if (
      hints.names !== undefined ||
      hints.bits ||
      hints.color !== undefined ||
      hints.asset !== undefined ||
      hints.enum !== undefined ||
      hints.min !== undefined ||
      hints.max !== undefined ||
      hints.step !== undefined ||
      hints.angle
    ) {
      throw new Error(
        `[scene] ${where}: enumField already defines its values and only supports title/group/enumTitles/advanced/state/onlyFor hints`,
      );
    }
    const values = Object.fromEntries(def.symbols.map((name, i) => [name, i]));
    return { kind: "enum", default: String(def.defaultValue), values, symbols: true };
  }
  if (def.stringBytes !== undefined) {
    if (
      hints.names !== undefined ||
      hints.bits ||
      hints.color !== undefined ||
      hints.asset !== undefined ||
      hints.enum !== undefined ||
      hints.enumTitles !== undefined ||
      hints.min !== undefined ||
      hints.max !== undefined ||
      hints.step !== undefined ||
      hints.angle
    ) {
      throw new Error(
        `[scene] ${where}: shortString only supports title/group/advanced/state/onlyFor hints`,
      );
    }
    return {
      kind: "asset",
      default: String(def.defaultValue),
      asset: "string",
      maxBytes: def.stringBytes,
    };
  }
  if (hints.names !== undefined)
    return namedType(where, def, hints.names, lists, hints.bits === true);
  if (hints.bits) throw new Error(`[scene] ${where}: "bits" needs "names", the list of the bits`);
  if (def.kind === "bool") return { kind: "boolean", default: def.defaultValue === true };
  if (def.kind === "eid")
    return {
      kind: "entity",
      default: null,
      ...(hints.strictReference && { strictReference: true }),
    };
  const stored = Number(def.defaultValue);
  if (hints.asset !== undefined) {
    if (stored !== 0) throw new Error(`[scene] ${where}: an asset field must default to 0 (none)`);
    return {
      kind: "asset",
      default: "",
      asset: hints.asset,
      ...(hints.inSteps && { inSteps: true }),
    };
  }
  if (hints.enum !== undefined) {
    const name = Object.keys(hints.enum).find((key) => hints.enum?.[key] === stored);
    if (name === undefined) {
      throw new Error(`[scene] ${where}: no enum name stands for the default value ${stored}`);
    }
    return {
      kind: "enum",
      default: name,
      values: hints.enum,
      ...(hints.deferred && { deferred: true }),
    };
  }
  if (hints.color !== undefined) {
    const alpha = hints.color === "alpha";
    if (def.kind !== "u32") throw new Error(`[scene] ${where}: a colour needs a u32`);
    if (!alpha && stored > 0xffffff) {
      throw new Error(`[scene] ${where}: default ${stored} is not 0xRRGGBB`);
    }
    return { kind: "color", default: colorText(stored, alpha), alpha };
  }
  const range = NUMBER_RANGES[def.kind];
  const min = Math.max(range.min, hints.min ?? range.min);
  const max = Math.min(range.max, hints.max ?? range.max);
  if (!(stored >= min && stored <= max)) {
    throw new Error(`[scene] ${where}: default ${stored} is outside [${min}, ${max}]`);
  }
  return {
    kind: range.kind,
    default: stored,
    min,
    max,
    ...(hints.step !== undefined && { step: hints.step }),
    ...(hints.angle && { angle: hints.angle }),
  };
}

function fieldType(
  where: string,
  def: FieldDef,
  hints: FieldHints,
  lists: ReadonlyMap<string, ReadonlyMap<string, number>>,
): FieldType {
  if (!def.isFixedArray) return scalarType(where, def, hints, lists);
  const item = scalarType(where, def.element, hints, lists);
  return { kind: "list", default: {}, item, capacity: def.length };
}

/** A preset with checked values: component name to fields. */
export interface PresetType {
  readonly domain?: "game" | "presentation";
  readonly presentation?: Readonly<Record<string, JsonObject>>;
  readonly childDomains?: Readonly<Record<string, "game" | "presentation">>;
  readonly id: string;
  readonly title: Title;
  readonly category: string;
  readonly components: Readonly<Record<string, JsonObject>>;
  /** By the last part of the id: `shape` becomes `player-shape` next to a new `player`. */
  readonly children: Readonly<Record<string, Readonly<Record<string, JsonObject>>>>;
}

export interface RegistryOptions {
  /**
   * The lists that fields with a `names` hint refer to, from the values the game uses, e.g.
   * `{ layer: layers.defs.map((l) => l.name), bus: buses }`. Documents store the names, so reordering
   * a list changes no document.
   */
  readonly names?: Readonly<Record<string, NameList>>;
}

/** Which components and relations may appear in documents, how their fields are written there, and the presets. */
export class ComponentRegistry {
  private readonly resolvedChecks: NonNullable<Authoring["validateResolved"]>[] = [];
  private geometry: Authoring | undefined;
  private spatialSpawn: Authoring["validateSpatialSpawn"];

  get validateSpatialSpawn(): Authoring["validateSpatialSpawn"] {
    return this.spatialSpawn;
  }

  get geometry3D(): Authoring["geometry3D"] {
    return this.geometry?.geometry3D;
  }

  /** Fork the editor registry for a placement revision. Keep all other project registrations. */
  withGeometry3D(authoring: Authoring): ComponentRegistry {
    if (!this.geometry || !authoring.geometry3D)
      throw new Error("[scene] missing geometry catalog");
    const next = new ComponentRegistry({ names: this.nameLists });
    next.geometry = authoring;
    next.spatialSpawn = authoring.validateSpatialSpawn;
    for (const check of this.resolvedChecks) {
      if (check !== this.geometry.validateResolved) next.resolvedChecks.push(check);
      else if (authoring.validateResolved) next.resolvedChecks.push(authoring.validateResolved);
    }
    for (const [name, type] of this.types) next.types.set(name, type);
    for (const [name, entry] of this.entries) next.entries.set(name, entry);
    for (const name of this.internal) next.internal.add(name);
    for (const [name, preset] of this.presetTypes) next.presetTypes.set(name, preset);
    for (const [name, group] of this.groups) next.groups.set(name, group);
    for (const [def, entry] of authoring.components) {
      const catalogFields = Object.entries(entry?.fields ?? {}).filter(
        ([, field]) => field?.deferred,
      );
      if (!catalogFields.length) continue;
      const existing = this.entries.get(def.name);
      const fields = { ...existing?.fields };
      for (const [key, field] of catalogFields) fields[key] = { ...fields[key], enum: field!.enum };
      next.entries.delete(def.name);
      next.registerComponent(def, { ...existing, fields }, authoring.source ?? "project");
    }
    return next;
  }

  /** @internal Run cross-entity checks against the final prefab occurrences. */
  validateResolved(
    entities: ReadonlyMap<string, ResolvedEntity>,
    report: ReportResolvedIssue,
  ): void {
    for (const check of this.resolvedChecks) check(entities, this, report);
  }

  private readonly types = new Map<string, ComponentType>();
  private readonly entries = new Map<string, ComponentAuthoring>();
  private readonly internal = new Set<string>();
  private readonly presetTypes = new Map<string, PresetType>();
  private readonly groups = new Map(Object.entries(GROUPS));
  private readonly lists: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** As given, for `loadScene`. */
  readonly nameLists: Readonly<Record<string, NameList>>;

  constructor(options: RegistryOptions = {}) {
    this.nameLists = options.names ?? {};
    this.lists = new Map(Object.entries(this.nameLists).map(([n, l]) => [n, nameIndices(n, l)]));
  }

  /** The names of a list in index order, e.g. the layers back to front. */
  names(list: string): string[] {
    const indices = this.lists.get(list);
    if (!indices) throw new Error(`[scene] the registry has no names "${list}"`);
    return [...indices].sort((a, b) => a[1] - b[1]).map(([name]) => name);
  }

  /** Registers packages, in any order: presets are checked after all components are there. */
  use(...packages: readonly Authoring[]): this {
    for (const authoring of packages) {
      const { validateResolved, validateSpatialSpawn, geometry3D } = authoring;
      if (validateResolved) this.resolvedChecks.push(validateResolved);
      if (validateSpatialSpawn) {
        if (this.spatialSpawn) throw new Error("[scene] duplicate spatial spawn validator");
        this.spatialSpawn = validateSpatialSpawn;
      }
      if (geometry3D) {
        if (this.geometry) throw new Error("[scene] duplicate collision geometry catalog");
        this.geometry = authoring;
      }
    }
    for (const { internal } of packages) {
      for (const name of internal) {
        if (this.entries.has(name) || this.types.get(name)?.relation) {
          throw new Error(`[scene] "${name}" is both internal and registered`);
        }
        this.internal.add(name);
        this.types.delete(name);
      }
    }
    for (const { relations, source = "project" } of packages) {
      for (const [def, authoring] of relations) this.registerRelation(def, authoring, source);
    }
    for (const { components, source = "project" } of packages) {
      for (const [def, authoring] of components) {
        this.registerComponent(def, authoring, source);
      }
    }
    for (const { groups } of packages) {
      for (const [key, title] of Object.entries(groups)) {
        if (this.groups.has(key)) throw new Error(`[scene] group "${key}" already has a name`);
        this.groups.set(key, title);
      }
    }
    for (const { presets } of packages) for (const preset of presets) this.addPreset(preset);
    return this;
  }

  /** The name of a preset's category or a field's group. */
  groupTitle(key: string): Title {
    return titleOf(key, this.groups.get(key));
  }

  private addPreset({
    id,
    title,
    category,
    components,
    children,
    domain,
    presentation,
    childDomains,
  }: Preset): void {
    if (this.presetTypes.has(id)) throw new Error(`[scene] preset "${id}" is already registered`);
    const check = (where: string, entries: PresetComponents) => {
      const out: Record<string, JsonObject> = {};
      for (const [def, fields] of entries) {
        const type = this.types.get(def.name);
        if (type?.def !== def) {
          throw new Error(
            `[scene] ${where} uses ${def.name}, which is not registered; add the authoring of its package`,
          );
        }
        if (out[def.name]) throw new Error(`[scene] ${where} lists ${def.name} twice`);
        out[def.name] = this.presetFields(`${where}, ${def.name}`, type, fields);
      }
      return out;
    };
    const checkedChildren: Record<string, Readonly<Record<string, JsonObject>>> = {};
    for (const [child, entries] of Object.entries(children)) {
      if (!isLocalId(child))
        throw new Error(`[scene] preset "${id}": "${child}" is not a valid id`);
      checkedChildren[child] = check(`preset "${id}", child "${child}"`, entries);
    }
    if (
      presentation &&
      (domain === "presentation" || !components.some(([entry]) => entry.name === "Transform3D"))
    )
      throw new Error("[scene] " + id + " needs a game Transform3D for presentation");
    this.presetTypes.set(id, {
      ...(domain && { domain }),
      ...(childDomains && { childDomains }),
      ...(presentation && { presentation: check(id + " presentation", presentation.components) }),
      id,
      title: titleOf(id, title),
      category,
      components: check(`preset "${id}"`, components),
      children: checkedChildren,
    });
  }

  private presetFields(
    where: string,
    type: ComponentType,
    fields: Readonly<Record<string, JsonValue>>,
  ): JsonObject {
    const out: Record<string, JsonValue> = {};
    for (const [name, value] of Object.entries(fields)) {
      const fail = (message: string) => {
        throw new Error(`[scene] ${where}.${name}: ${message}`);
      };
      const field = type.fields.get(name);
      if (!field) return fail("no such field");
      const denied = fieldWriteError(type, name, "source");
      if (denied) return fail(denied);
      if (field.kind === "entity") fail("a preset cannot refer to entities");
      const checked = normalizeField(field, value, "full", fail);
      if (checked === undefined) continue;
      if (field.kind === "list" && isObject(checked)) {
        validateList(type, name, field, checked, (field, reason) => {
          throw new Error(`[scene] ${where}.${field}: ${reason}`);
        });
      }
      const unknown = unknownNames(field, checked);
      if (unknown.length > 0) fail(`there is no ${unknown.map((n) => `"${n}"`).join(", ")}`);
      out[name] = checked;
    }
    return out;
  }

  preset(id: string): PresetType | undefined {
    return this.presetTypes.get(id);
  }

  /** Every preset, by category and id. */
  presets(): PresetType[] {
    return [...this.presetTypes.values()].sort(
      (a, b) => compareKeys(a.category, b.category) || compareKeys(a.id, b.id),
    );
  }

  register(def: TagDef, authoring?: Pick<ComponentAuthoring, "title">): this;
  register<TSchema extends ComponentSchema>(
    def: AnyDataComponentDef<TSchema>,
    authoring?: ComponentAuthoring<TSchema>,
  ): this;
  register(def: AnyComponentDef, authoring: ComponentAuthoring = {}): this {
    return this.registerComponent(def, authoring, "project");
  }

  /** Discovery supplies the definition itself. Explicit entries may enrich it in either order. */
  discover(def: AnyComponentDef): void {
    if (this.internal.has(def.name) || def.authoring?.hidden) return;
    if (this.types.get(def.name)?.def === def) return;
    this.registerComponent(def, {}, "project", true);
  }

  private registerComponent(
    def: AnyComponentDef,
    authoring: ComponentAuthoring = {},
    source: ComponentSource = "project",
    discovered = false,
  ): this {
    const { name } = def;
    const previous = this.types.get(name);
    if (previous?.def !== def) this.assertFree(name);
    const entry = this.entries.get(name);
    if (entry) authoring = mergeEntries(name, entry, authoring);
    const version = authoring.version ?? 1;
    const migrations = authoring.migrations ?? {};
    for (let from = 1; from < version; from++) {
      if (!migrations[from]) {
        throw new Error(`[scene] component "${name}" has no migration from version ${from}`);
      }
    }
    const schema: ComponentSchema = def.storage === "tag" ? {} : def.schema;
    for (const field of Object.keys(authoring.fields ?? {})) {
      if (!Object.hasOwn(schema, field)) {
        throw new Error(`[scene] component "${name}" has no field "${field}" to give hints for`);
      }
    }
    const fields = new Map<string, FieldType>();
    const labels = new Map<string, FieldLabel>();
    for (const [field, fieldDef] of Object.entries(schema)) {
      if (!isLocalId(field))
        throw new Error(`[scene] ${name}.${field} is not a valid document key`);
      const hints = fieldHints(name, field, fieldDef, authoring.fields?.[field] ?? {});
      const where = `${name}.${field}`;
      const type = fieldType(where, fieldDef, hints, this.lists);
      fields.set(field, type);
      labels.set(field, labelOf(where, field, type, hints));
      const { countOf } = hints;
      if (countOf && !schema[countOf.field]?.isFixedArray) {
        throw new Error(`[scene] ${name}.${field} counts "${countOf.field}", which is not a list`);
      }
      if (
        countOf &&
        (type.kind !== "integer" ||
          type.default !== 0 ||
          !Number.isSafeInteger(countOf.size) ||
          countOf.size <= 0)
      ) {
        throw new Error(
          `[scene] ${where}: a count needs an integer defaulting to 0 and a positive integer item size`,
        );
      }
    }
    for (const field of fields.keys()) checkCondition(name, field, { fields, labels });
    const needs = (authoring.needs ?? []).map((relation) => {
      if (this.types.get(relation.name)?.def === relation) return relation.name;
      throw new Error(
        `[scene] component "${name}" needs ${relation.name}, which is not registered`,
      );
    });
    const title = titleOf(name, {
      ...(def.authoring?.label && { en: def.authoring.label }),
      ...authoring.title,
    });
    if (!discovered) this.entries.set(name, authoring);
    if (previous?.source === "builtin") source = "builtin";
    const own = {
      source,
      version,
      fields,
      labels,
      migrations,
      needs,
      ...(authoring.domain && { domain: authoring.domain }),
    };
    this.types.set(name, { name, title, def, relation: null, ...own });
    return this;
  }

  relation(def: ExclusiveRelationDef, authoring: RelationAuthoring = {}): this {
    return this.registerRelation(def, authoring, "project");
  }

  private registerRelation(
    def: ExclusiveRelationDef,
    { optional, title, domain }: RelationAuthoring = {},
    source: ComponentSource = "project",
  ): this {
    const { name } = def;
    this.assertFree(name);
    const target: FieldType = { kind: "entity", default: null };
    this.types.set(name, {
      name,
      title: titleOf(name, title),
      source,
      def,
      relation: { optional: optional === true },
      ...(domain && { domain }),
      version: 1,
      fields: new Map([["target", target]]),
      labels: new Map([["target", labelOf(`${name}.target`, "target", target, {})]]),
      migrations: {},
      needs: [],
    });
    return this;
  }

  private assertFree(name: string): void {
    if (!isLocalId(name) || isReservedKey(name)) {
      throw new Error(`[scene] "${name}" cannot be used as a document key`);
    }
    if (this.internal.has(name)) throw new Error(`[scene] "${name}" is internal`);
    if (this.types.has(name)) throw new Error(`[scene] "${name}" is already registered`);
  }

  get(name: string): ComponentType | undefined {
    return this.types.get(name);
  }

  /** Every registered component and relation, by name. */
  list(): ComponentType[] {
    return [...this.types.values()].sort((a, b) => compareKeys(a.name, b.name));
  }
}

function checkScalar(type: ScalarFieldType, value: unknown): string | null {
  switch (type.kind) {
    case "boolean":
      return typeof value === "boolean" ? null : "expected true or false";
    case "asset":
      if (typeof value !== "string") return `expected a ${type.asset} path`;
      if (type.maxBytes !== undefined && utf8ByteLength(value) > type.maxBytes) {
        return `expected at most ${type.maxBytes} UTF-8 bytes (maxBytes)`;
      }
      return null;
    case "entity":
      return value === null || (typeof value === "string" && isEntityPath(value))
        ? null
        : "expected an entity id or null";
    case "enum":
      // An unknown name of a project list is kept and reported by `resolveDocument`: renaming a layer in
      // code must not make the documents that still use the old name unreadable.
      if (type.names !== undefined) {
        return typeof value === "string" && value !== "" ? null : `expected a ${type.names} name`;
      }
      return typeof value === "string" && (type.deferred || Object.hasOwn(type.values, value))
        ? null
        : `expected one of ${sortedKeys(type.values)
            .map((name) => name || '""')
            .join(", ")}`;
    case "flags":
      return typeof value === "string" ? null : `expected ${type.names} names separated by spaces`;
    case "color":
      return typeof value === "string" && (type.alpha ? RGBA : RGB).test(value)
        ? null
        : `expected a color like "#ff8800"${type.alpha ? ' or "#ff880080"' : ""}`;
    default:
      if (typeof value !== "number" || !Number.isFinite(value)) return "expected a finite number";
      if (type.kind === "integer" && !Number.isInteger(value)) return "expected an integer";
      return value >= type.min && value <= type.max
        ? null
        : `expected a number between ${type.min} and ${type.max}`;
  }
}

/**
 * Checks one field value and returns its canonical form (`-0` becomes `0`).
 * In an override a list holds only the changed items, and `null` removes an item.
 */
export function normalizeField(
  type: FieldType,
  value: unknown,
  mode: "full" | "override",
  fail: (message: string, itemId?: string) => void,
): JsonValue | undefined {
  if (type.kind !== "list") {
    const error = checkScalar(type, value);
    if (error !== null) {
      fail(`${error}, got ${JSON.stringify(value)}`);
      return undefined;
    }
    return canonicalScalar(type, value as JsonValue);
  }
  if (!isObject(value)) {
    fail("expected an object keyed by item id (documents have no arrays)");
    return undefined;
  }
  const items: Record<string, JsonValue> = {};
  let count = 0;
  for (const id of Object.keys(value)) {
    const item = value[id];
    if (!isLocalId(id)) {
      fail(`"${id}" is not a valid item id`);
    } else if (mode === "override" && item === null) {
      items[id] = null;
    } else {
      const error = checkScalar(type.item, item);
      if (error !== null) fail(`${error}, got ${JSON.stringify(item)}`, id);
      else items[id] = canonicalScalar(type.item, item as JsonValue);
      count++;
    }
  }
  if (count > type.capacity) fail(`holds ${count} items, at most ${type.capacity} fit`);
  return items;
}

function canonicalScalar(type: ScalarFieldType, value: JsonValue): JsonValue {
  if (type.kind === "flags")
    return [...new Set((value as string).split(" "))]
      .filter((n) => n !== "")
      .sort(compareKeys)
      .join(" ");
  if (type.kind === "color") {
    return (value as string).toLowerCase().padEnd(type.alpha ? 9 : 7, "f");
  }
  return value === 0 ? 0 : value;
}

/** Names a value uses that the project's list does not have. */
export function unknownNames(type: FieldType, value: JsonValue): string[] {
  if (type.kind === "list") {
    return isObject(value)
      ? Object.values(value).flatMap((item) => unknownNames(type.item, item))
      : [];
  }
  if (type.kind !== "flags" && (type.kind !== "enum" || type.names === undefined)) return [];
  const names =
    typeof value === "string" ? (type.kind === "flags" ? value.split(" ") : [value]) : [];
  return names.filter((name) => name !== "" && !Object.hasOwn(type.values, name));
}

/** A value a full component may leave out. Named values never are: their default moves when the list is reordered. */
export function isOmittable(type: FieldType, value: JsonValue): boolean {
  if (type.kind === "flags" || (type.kind === "enum" && type.names !== undefined)) return false;
  return jsonEqual(value, type.default);
}
