import type { AnyComponentDef, ExclusiveRelationDef } from "@takten/ecs";

import type { EntityDomain } from "./document";
import type { JsonValue } from "./json";
import type { SpatialSpawnValidator } from "./load";
import { KeepOnSceneSwitch } from "./members";
import type {
  ComponentAuthoring,
  ComponentRegistry,
  FieldHints,
  RelationAuthoring,
} from "./registry";
import type { ResolvedEntity } from "./resolve";
import type { TitleHint } from "./titles";

type FieldOf<TDef> = TDef extends { readonly schema: infer TSchema } ? keyof TSchema : never;

/** A component and some of its fields, written as documents write them: enum names and asset paths. */
export type PresetEntry<TDef> = readonly [
  def: TDef,
  fields: { readonly [K in FieldOf<TDef>]?: JsonValue },
];

type PresetEntries<TDefs extends readonly AnyComponentDef[]> = {
  readonly [I in keyof TDefs]: PresetEntry<TDefs[I]>;
};

export type PresetComponents = readonly (readonly [
  def: AnyComponentDef,
  fields: Readonly<Record<string, JsonValue>>,
])[];

/** A common combination of components for the add menu. The entities it creates do not remember it. */
export interface Preset {
  readonly domain?: "game" | "presentation";
  readonly presentation?: { readonly components: PresetComponents };
  readonly childDomains?: Readonly<Record<string, "game" | "presentation">>;
  /** `<package>/<name>`, e.g. `physics2d/character-body`. */
  readonly id: string;
  readonly title?: TitleHint;
  /** Group in the add menu; `Authoring.groups` names it. */
  readonly category: string;
  readonly components: PresetComponents;
  /** Entities parented to the new one, by the last part of their id. */
  readonly children: Readonly<Record<string, PresetComponents>>;
}

export function definePreset<
  const TDefs extends readonly AnyComponentDef[],
  const TVisual extends readonly AnyComponentDef[] = [],
  const TChildren extends Readonly<Record<string, readonly AnyComponentDef[]>> = {},
>(preset: {
  readonly id: string;
  readonly title?: TitleHint;
  readonly category: string;
  readonly components: PresetEntries<TDefs>;
  readonly domain?: "game" | "presentation";
  readonly presentation?: { readonly components: PresetEntries<TVisual> };
  readonly childDomains?: { readonly [K in keyof TChildren]?: "game" | "presentation" };
  readonly children?: { readonly [K in keyof TChildren]: PresetEntries<TChildren[K]> };
}): Preset {
  return { children: {}, ...preset } as unknown as Preset;
}

type AuthoringEntry<TDef extends AnyComponentDef> = readonly [
  def: TDef,
  authoring?: Omit<ComponentAuthoring, "fields"> & {
    readonly fields?: { readonly [K in FieldOf<TDef>]?: FieldHints };
  },
];

/** Titles for values that `enum` does not have are a type error. */
type CheckedHints<THints> = THints extends { readonly enum: infer E }
  ? {
      readonly [P in keyof THints]: P extends "enumTitles"
        ? { readonly [K in keyof THints[P]]: K extends keyof E ? TitleHint : never }
        : unknown;
    }
  : unknown;

type CheckedEntry<TEntry> = TEntry extends readonly [unknown, infer A]
  ? readonly [
      unknown,
      {
        readonly [P in keyof A]: P extends "fields"
          ? { readonly [K in keyof A[P]]: CheckedHints<A[P][K]> }
          : unknown;
      },
    ]
  : unknown;

type AuthoringEntries<TDefs extends readonly AnyComponentDef[]> = {
  readonly [I in keyof TDefs]: AuthoringEntry<TDefs[I]>;
};

/** Whether a component was registered by an engine built-in package or by the user project. */
export type ComponentSource = "builtin" | "project";

/** Specify the domain when both Worlds can own the same component on a mixed anchor. */
export type ReportResolvedIssue = (
  entity: string,
  component: string,
  field: string,
  message: string,
  domain?: EntityDomain,
) => void;

/** The physics authoring package also supplies the shapes for viewport inspection. */
export interface GeometryAuthoring3D {
  readonly fingerprint: string;
  readonly names: readonly string[];
}

/** What a package tells the editor: exported as `authoring` from its `./authoring` entry. */
export interface Authoring {
  readonly validateSpatialSpawn?: SpatialSpawnValidator;
  /** Check constraints across components and occurrences after hierarchy and relation resolution. */
  readonly validateResolved?: (
    entities: ReadonlyMap<string, ResolvedEntity>,
    registry: ComponentRegistry,
    report: ReportResolvedIssue,
  ) => void;
  /** Collision catalog used to encode authored shape names. */
  readonly geometry3D?: GeometryAuthoring3D;
  readonly relations: readonly (readonly [
    def: ExclusiveRelationDef,
    authoring?: RelationAuthoring,
  ])[];
  readonly components: readonly (readonly [def: AnyComponentDef, authoring?: ComponentAuthoring])[];
  readonly presets: readonly Preset[];
  /** Names of the categories and field groups that the engine does not have yet, by key. */
  readonly groups: Readonly<Record<string, TitleHint>>;
  /** Names of the package's components that only code creates; a document cannot have them. */
  readonly internal: readonly string[];
  /** Authoritative provenance set by `defineAuthoring` ("project") or `defineBuiltinAuthoring` ("builtin"). */
  readonly source?: ComponentSource;
}

type AuthoringInput<
  TDefs extends readonly AnyComponentDef[],
  TEntries extends AuthoringEntries<TDefs>,
> = {
  /** Except `ChildOf`, which documents write as `parent`. */
  readonly relations?: Authoring["relations"];
  readonly components: TEntries &
    AuthoringEntries<TDefs> & { readonly [I in keyof TEntries]: CheckedEntry<TEntries[I]> };
  readonly presets?: readonly Preset[];
  readonly groups?: Authoring["groups"];
  readonly internal?: readonly string[];
  readonly validateResolved?: Authoring["validateResolved"];
  readonly validateSpatialSpawn?: SpatialSpawnValidator;
  readonly geometry3D?: Authoring["geometry3D"];
};

function createAuthoring<
  const TDefs extends readonly AnyComponentDef[],
  const TEntries extends AuthoringEntries<TDefs>,
>(authoring: AuthoringInput<TDefs, TEntries>, source: ComponentSource): Authoring {
  const { relations = [], components, presets = [], groups = {}, internal = [] } = authoring;
  return {
    ...(authoring.validateResolved && { validateResolved: authoring.validateResolved }),
    ...(authoring.validateSpatialSpawn && { validateSpatialSpawn: authoring.validateSpatialSpawn }),
    ...(authoring.geometry3D && { geometry3D: authoring.geometry3D }),
    relations,
    components: components as unknown as Authoring["components"],
    presets,
    groups,
    internal,
    source,
  };
}

export function defineAuthoring<
  const TDefs extends readonly AnyComponentDef[],
  const TEntries extends AuthoringEntries<TDefs>,
>(authoring: AuthoringInput<TDefs, TEntries>): Authoring {
  return createAuthoring(authoring, "project");
}

/** Used by built-in engine packages so the editor separates engine components from project ones reliably. */
export function defineBuiltinAuthoring<
  const TDefs extends readonly AnyComponentDef[],
  const TEntries extends AuthoringEntries<TDefs>,
>(authoring: AuthoringInput<TDefs, TEntries>): Authoring {
  return createAuthoring(authoring, "builtin");
}

export const authoring = defineBuiltinAuthoring({
  // Every entity of a scene gets them when it is spawned.
  internal: ["SceneScoped", "SceneOrigin", "PrefabSource"],
  components: [[KeepOnSceneSwitch, { title: { "zh-CN": "切换场景时保留" } }]],
});
