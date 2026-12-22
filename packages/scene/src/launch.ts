import { decodeUtf8 } from "@takten/ecs";
import { Schema } from "effect";

import {
  encodeSceneParams,
  hashOf,
  isSceneDefinition,
  type AnySceneDefinition,
} from "./defineScene";

/** A path always means layout-only play, even if a definition uses it. */
export type SceneTarget = string | { readonly id: string; readonly params?: unknown };

/** Tools can also request the single mode associated with a layout. */
export type SceneSelection = SceneTarget | { readonly modeFor: string; readonly params?: unknown };

type Intent = "project" | "direct";

export type SceneLaunch =
  | { readonly intent: Intent; readonly kind: "layout"; readonly file: string }
  | {
      readonly intent: Intent;
      readonly kind: "definition";
      readonly id: string;
      readonly layout?: string;
      readonly embedded?: true;
      readonly params?: unknown;
      /** Canonical JSON whose UTF-8 bytes are stored in the Arena. */
      readonly paramsJson?: string;
      /** Original input when a schema transformed it. An empty string represents omitted input. */
      readonly inputJson?: string;
    };

/** Recover what a host must pass to configure and the decoder, including transformed arguments. */
export function sceneRequest(launch: SceneLaunch): SceneTarget | undefined {
  if (launch.intent === "project") return undefined;
  if (launch.kind === "layout") return launch.file;
  const { id, inputJson, paramsJson } = launch;
  const input = inputJson ?? paramsJson;
  const params: unknown =
    input === undefined ? launch.params : input === "" ? undefined : JSON.parse(input);
  return params === undefined ? { id } : { id, params };
}

export interface SceneCatalogEntry {
  readonly id: string;
  readonly layout?: string;
  readonly embedded?: true;
  readonly params?: ReturnType<typeof Schema.toJsonSchemaDocument>;
}

export function sceneLayout({ layout }: AnySceneDefinition): string | undefined {
  return typeof layout === "string" ? layout : layout?.file;
}

function origin(definition: AnySceneDefinition) {
  const layout = sceneLayout(definition);
  return layout === undefined
    ? {}
    : {
        layout,
        ...(typeof definition.layout === "object" && { embedded: true as const }),
      };
}

/** Check the single numeric key space used by SceneInput, SceneOrigin and SceneState. */
export function indexSceneDefinitions(
  definitions: readonly AnySceneDefinition[],
  files: Iterable<string>,
): Map<string, AnySceneDefinition> {
  if (!Array.isArray(definitions)) throw new Error("[scene] export scenes must be an array");
  const byId = new Map<string, AnySceneDefinition>();
  const keys = new Map<number, string>();
  function claim(key: number, source: string) {
    const other = keys.get(key);
    if (other && other !== source) {
      throw new Error(`[scene] ${other} and ${source} have the same hash; rename one`);
    }
    keys.set(key, source);
  }
  const layout = (file: string) => claim(hashOf(file), `layout "${file}"`);
  for (const file of files) layout(file);
  for (const [i, def] of definitions.entries()) {
    if (!isSceneDefinition(def))
      throw new Error(`[scene] scenes[${i}] must be a defineScene object`);
    if (byId.get(def.id) === def) continue;
    claim(def.hash, `scenes[${i}] definition "${def.id}"`);
    const file = sceneLayout(def);
    if (file !== undefined) layout(file);
    byId.set(def.id, def);
  }
  return byId;
}

/** Serializable tool metadata, derived without evaluating hooks or screens. */
export function sceneCatalog(
  definitions: readonly AnySceneDefinition[],
  files: Iterable<string>,
): SceneCatalogEntry[] {
  return [...indexSceneDefinitions(definitions, files).values()].map((def) => ({
    id: def.id,
    ...origin(def),
    ...(def.params && { params: Schema.toJsonSchemaDocument(def.params) }),
  }));
}

export function resolveSceneLaunch(
  definitions: readonly AnySceneDefinition[],
  files: Iterable<string>,
  target: SceneSelection,
  intent: Intent,
): SceneLaunch {
  const layouts = new Set(files);
  const byId = indexSceneDefinitions(definitions, layouts);
  const source = intent === "project" ? "takten.json /startScene" : "direct scene";
  const fail = (message: string): never => {
    throw new Error(`[scene] ${source}: ${message}`);
  };
  if (typeof target === "string") {
    if (!layouts.has(target)) fail(`layout "${target}" was not provided`);
    return { intent, kind: "layout", file: target };
  }
  let id: string;
  if ("modeFor" in target) {
    const { modeFor } = target;
    if (!layouts.has(modeFor)) fail(`layout "${modeFor}" was not provided`);
    const modes = [...byId.values()].filter((def) => sceneLayout(def) === modeFor);
    if (modes.length !== 1) {
      const choices = modes.map((def) => def.id).join(", ") || "no registered mode";
      fail(`"${modeFor}" has ${choices}. Choose a definition or layout-only "${modeFor}"`);
    }
    id = modes[0]!.id;
  } else {
    id = target.id;
  }
  const def = byId.get(id);
  if (!def) return fail(`definition "${id}" is missing from the game's scenes export`);
  if (typeof def.layout === "string" && !layouts.has(def.layout)) {
    fail(`definition "${id}" needs missing layout "${def.layout}"`);
  }
  const launch = { intent, kind: "definition" as const, id, ...origin(def) };
  if (!def.params) {
    if (target.params !== undefined) fail(`"${id}" does not accept params`);
    return launch;
  }
  try {
    const inputJson = decodeUtf8(encodeSceneParams(id, target.params));
    const params = Schema.decodeUnknownSync(def.params)(target.params, {
      onExcessProperty: "error",
      errors: "all",
    });
    const paramsJson = decodeUtf8(encodeSceneParams(id, params));
    return {
      ...launch,
      ...(paramsJson && { params: JSON.parse(paramsJson), paramsJson }),
      ...(inputJson !== paramsJson && { inputJson }),
    };
  } catch (cause) {
    throw new Error(
      `[scene] ${source} "${id}" /params: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}
