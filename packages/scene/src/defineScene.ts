import type { BlueprintDef, BlueprintEntry, EntityId, World } from "@takten/ecs";
import { utf8ByteLength } from "@takten/ecs";
import type { App } from "@takten/core";
import { hashString } from "@takten/math";
import { Context } from "effect";

import type { CompiledPrefab, CompiledScene, SceneData } from "./load";
import { MAX_SCENE_PARAM_BYTES } from "./members";
import type { MountedUiOverlay, SceneContext, SceneResourceDef } from "./library";
import type { PrefabInstance, PrefabOverrides } from "./spawn";

/** Spatial `.scene` layout input accepted by `defineScene`. */
export type SceneLayout = string | SceneData | CompiledScene;

/** Type guard distinguishing a compiled `SceneData` JSON payload from a `CompiledScene`. */
export function isSceneDataLayout(layout: SceneLayout): layout is SceneData {
  return (
    typeof layout === "object" && layout !== null && "formatVersion" in layout && "fields" in layout
  );
}

/** Generic UI/TSX screen component function signature (decoupled from concrete UI packages). */
export type SceneScreenComponent<TScreenProps = Record<never, never>, TNode = unknown> = (
  props: TScreenProps,
) => TNode;

/** Typed scene lifecycle and screen-props context passed to `defineScene` hooks. */
export interface SceneHookContext<TParams = void> extends SceneContext {
  /** Scene identifier (`sceneDef.id` or `.scene` file). */
  readonly id: string;
  /** Typed scene parameters supplied at transition/entry time. */
  readonly params: TParams;
  /** Spawns a scene-owned (`SceneScoped`) entity, ECS blueprint, or compiled prefab. */
  spawn(): EntityId;
  spawn(blueprint: BlueprintDef, overrides?: readonly BlueprintEntry[]): EntityId;
  spawn<TShape>(
    prefab: CompiledPrefab<TShape>,
    overrides?: PrefabOverrides<NoInfer<TShape>>,
    parent?: EntityId,
  ): PrefabInstance<Extract<keyof TShape, string>>;
  /** Reads a scene-scoped resource, or sets it when a second argument is provided. */
  resource<TValue>(def: SceneResourceDef<string, TValue>): TValue;
  resource<TValue>(def: SceneResourceDef<string, TValue>, value: TValue): TValue;
}

/** Configuration accepted by `defineScene`. */
export interface SceneDefinitionConfig<
  TParams = void,
  TScreenProps = Record<never, never>,
  TNode = unknown,
> {
  readonly id: string;
  readonly layout?: SceneLayout;
  readonly screen?: SceneScreenComponent<TScreenProps, TNode>;
  readonly screenProps?: (ctx: SceneHookContext<TParams>) => TScreenProps;
  readonly onEnter?: (ctx: SceneHookContext<TParams>) => void;
  readonly onLeave?: (ctx: SceneHookContext<TParams>) => void;
}

const sceneDefBrand: unique symbol = Symbol("takten.scene.definition");

/** Strongly-typed TypeScript scene module produced by `defineScene`. */
export interface SceneDefinition<
  TParams = void,
  TScreenProps = Record<never, never>,
  TNode = unknown,
> {
  readonly [sceneDefBrand]: true;
  readonly id: string;
  readonly hash: number;
  readonly layout?: SceneLayout;
  readonly screen?: SceneScreenComponent<TScreenProps, TNode>;
  readonly screenProps?: (ctx: SceneHookContext<TParams>) => TScreenProps;
  readonly onEnter?: (ctx: SceneHookContext<TParams>) => void;
  readonly onLeave?: (ctx: SceneHookContext<TParams>) => void;
}

/** Any registered `SceneDefinition`, regardless of parameter or screen prop types. */
export type AnySceneDefinition = SceneDefinition<any, any, any>;

/** Conditional parameter tuple enforcing exact params typing on `enterScene`, `requestScene`, and `requestSceneChange`. */
export type SceneParamsArgs<TParams> = [TParams] extends [void]
  ? readonly [params?: undefined]
  : undefined extends TParams
    ? readonly [params?: TParams]
    : readonly [params: TParams];

/** Mount payload delivered to a `SceneScreenHost` when a scene with a typed `screen` component becomes active. */
export interface SceneScreenMountRequest<TScreenProps = unknown, TNode = unknown> {
  readonly scene: string;
  readonly switches: number;
  readonly context: SceneContext;
  readonly world: World;
  readonly screen: SceneScreenComponent<TScreenProps, TNode>;
  readonly props: TScreenProps;
}

/** Generic UI screen host adapter contract plugged into `scenesPlugin` via `SceneScreenHost` or `registerSceneScreenHost`. */
export interface SceneScreenHostApi<TNode = unknown> {
  mount<TScreenProps>(
    request: SceneScreenMountRequest<TScreenProps, TNode>,
  ): MountedUiOverlay | (() => void) | void;
}

/** Effect service key for providing a `SceneScreenHostApi` adapter to `scenesPlugin`. */
export class SceneScreenHost extends Context.Service<SceneScreenHost, SceneScreenHostApi>()(
  "@takten/scene/SceneScreenHost",
) {}

/** Canonical non-zero FNV-1a scene hash shared across `defineScene`, `SceneLibrary`, and `SceneState`. */
export const hashOf = (id: string): number => hashString(id) || 1;

/** Pure-TS scene hash guard. */
export function isSceneDefinition(value: unknown): value is AnySceneDefinition {
  return value !== null && typeof value === "object" && sceneDefBrand in value;
}

/** Defines a strongly-typed scene module with optional `.scene` layout, direct TSX screen binding, and lifecycle hooks. */
export function defineScene<TParams = void, TScreenProps = Record<never, never>, TNode = unknown>(
  config: SceneDefinitionConfig<TParams, TScreenProps, TNode>,
): SceneDefinition<TParams, TScreenProps, TNode> {
  if (!config.id || typeof config.id !== "string") {
    throw new Error("[scene] defineScene requires a non-empty string id");
  }
  if (config.screenProps !== undefined && config.screen === undefined) {
    throw new Error(`[scene] defineScene("${config.id}"): screenProps requires screen`);
  }
  return Object.freeze({
    [sceneDefBrand]: true as const,
    id: config.id,
    hash: hashOf(config.id),
    ...(config.layout !== undefined && { layout: config.layout }),
    ...(config.screen !== undefined && { screen: config.screen }),
    ...(config.screenProps !== undefined && { screenProps: config.screenProps }),
    ...(config.onEnter !== undefined && { onEnter: config.onEnter }),
    ...(config.onLeave !== undefined && { onLeave: config.onLeave }),
  });
}

const compareParamKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const EMPTY_PARAM_BYTES = new Uint8Array(0);

function canonicalParamJson(sceneId: string, value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`[scene] "${sceneId}": scene params must not contain non-finite numbers`);
    }
    return JSON.stringify(value);
  }
  if (typeof value !== "object") {
    throw new Error(
      `[scene] "${sceneId}": scene params must be JSON-serializable (got ${typeof value})`,
    );
  }
  if (seen.has(value)) {
    throw new Error(`[scene] "${sceneId}": scene params must not contain circular references`);
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map((item) =>
        item === undefined ? "null" : canonicalParamJson(sceneId, item, seen),
      );
      return `[${items.join(",")}]`;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      const ctor =
        (value as { readonly constructor?: { readonly name?: string } }).constructor?.name ??
        "object";
      throw new Error(
        `[scene] "${sceneId}": scene params only allow plain objects and arrays (got ${ctor})`,
      );
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort(compareParamKeys);
    const entries: string[] = [];
    for (const key of keys) {
      const prop = obj[key];
      if (prop === undefined) continue;
      entries.push(`${JSON.stringify(key)}:${canonicalParamJson(sceneId, prop, seen)}`);
    }
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function encodeUtf8(text: string, byteLength: number): Uint8Array {
  const out = new Uint8Array(byteLength);
  let pos = 0;
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp < 0x80) {
      out[pos++] = cp;
    } else if (cp < 0x800) {
      out[pos++] = 0xc0 | (cp >> 6);
      out[pos++] = 0x80 | (cp & 0x3f);
    } else if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + (((cp - 0xd800) << 10) | (next - 0xdc00));
        out[pos++] = 0xf0 | (cp >> 18);
        out[pos++] = 0x80 | ((cp >> 12) & 0x3f);
        out[pos++] = 0x80 | ((cp >> 6) & 0x3f);
        out[pos++] = 0x80 | (cp & 0x3f);
        i++;
      } else {
        out[pos++] = 0xef;
        out[pos++] = 0xbf;
        out[pos++] = 0xbd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      out[pos++] = 0xef;
      out[pos++] = 0xbf;
      out[pos++] = 0xbd;
    } else {
      out[pos++] = 0xe0 | (cp >> 12);
      out[pos++] = 0x80 | ((cp >> 6) & 0x3f);
      out[pos++] = 0x80 | (cp & 0x3f);
    }
  }
  return out;
}

function decodeUtf8(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0) {
      const b1 = bytes[i++]! & 0x3f;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | b1);
    } else if ((b0 & 0xf0) === 0xe0) {
      const b1 = bytes[i++]! & 0x3f;
      const b2 = bytes[i++]! & 0x3f;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | (b1 << 6) | b2);
    } else {
      const b1 = bytes[i++]! & 0x3f;
      const b2 = bytes[i++]! & 0x3f;
      const b3 = bytes[i++]! & 0x3f;
      const cp = (((b0 & 0x07) << 18) | (b1 << 12) | (b2 << 6) | b3) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

/** @internal Encodes optional typed scene parameters into canonical UTF-8 JSON bytes for Arena storage. */
export function encodeSceneParams(sceneId: string, params: unknown): Uint8Array {
  if (params === undefined) return EMPTY_PARAM_BYTES;
  const json = canonicalParamJson(sceneId, params, new Set());
  const len = utf8ByteLength(json);
  if (len > MAX_SCENE_PARAM_BYTES) {
    throw new Error(
      `[scene] "${sceneId}": serialized scene params are ${len} UTF-8 bytes, exceeding limit ${MAX_SCENE_PARAM_BYTES}`,
    );
  }
  return encodeUtf8(json, len);
}

/** @internal Decodes UTF-8 JSON scene parameter bytes back to a typed value (empty -> `undefined`). */
export function decodeSceneParams(sceneId: string, bytes: Uint8Array): unknown {
  if (bytes.length === 0) return undefined;
  try {
    return JSON.parse(decodeUtf8(bytes));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`[scene] "${sceneId}": failed to decode scene params: ${reason}`, {
      cause: error,
    });
  }
}

/** @internal Writes `[u16 len][bytes...]` into `buffer` at `offset` and zeroes remaining param bytes. */
export function writeSceneParamsBuffer(
  buffer: Uint8Array,
  offset: number,
  bytes: Uint8Array,
): void {
  const maxLen = buffer.length - offset - 2;
  if (offset < 0 || maxLen < 0 || bytes.length > maxLen || bytes.length > 0xffff) {
    throw new Error(
      `[scene] scene params (${bytes.length} bytes) exceed Arena buffer capacity (${Math.max(0, maxLen)} bytes)`,
    );
  }
  buffer[offset] = bytes.length & 0xff;
  buffer[offset + 1] = (bytes.length >>> 8) & 0xff;
  buffer.fill(0, offset + 2);
  if (bytes.length > 0) buffer.set(bytes, offset + 2);
}

/** @internal Reads raw param byte slice from `[u16 len][bytes...]` at `offset`. */
export function readRawParamSlice(buffer: Uint8Array, offset: number): Uint8Array {
  const len = buffer[offset]! | (buffer[offset + 1]! << 8);
  if (len === 0) return EMPTY_PARAM_BYTES;
  if (offset + 2 + len > buffer.length) {
    throw new Error(`[scene] corrupted scene params length ${len} in Arena buffer`);
  }
  return buffer.slice(offset + 2, offset + 2 + len);
}

/** @internal Reads and decodes scene params from `[u16 len][bytes...]` at `offset`. */
export function readSceneParamsBuffer(
  sceneId: string,
  buffer: Uint8Array,
  offset: number,
): unknown {
  return decodeSceneParams(sceneId, readRawParamSlice(buffer, offset));
}

export type SceneTargetArg = World | Pick<App, "world">;
