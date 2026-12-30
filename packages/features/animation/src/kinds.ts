import {
  findAssets,
  readerKind,
  isFileKind,
  type DataAsset,
  type DataKind,
  type DataRoot,
} from "@takten/commands";
import { isTargetPath } from "@takten/render";
import {
  DocumentError,
  jsonPointer,
  isObject,
  type JsonValue,
  type ScalarFieldType,
} from "@takten/scene";

import {
  normalizeClip,
  serializeClip,
  trackType,
  type AnimationSchema,
  type ClipDoc,
} from "./clipDoc";
import { CLIP_SUFFIX, MACHINE_SUFFIX, SKIN_SET_SUFFIX, SKIN_SUFFIX } from "./compile";
import { normalizeMachine, serializeMachine, type MachineDoc } from "./machineDoc";
import { normalizeSkin, serializeSkin, type SkinDoc } from "./skinDoc";
import { normalizeSkinSet, serializeSkinSet, type SkinSetDoc } from "./skinSetDoc";

import { serializeTimeline, timelineKeySource, validateTimeline } from "./editing/timelineDoc";
import { TIMELINE_SUFFIX, timelineCueSource, type TimelineDoc } from "./timeline";
import { editVfx, validateVfxEdit } from "./vfx/commands";
import { readComposition } from "./vfx/document";
import { readVfxLibrary, VFX_LIBRARY_SUFFIX, vfxAssets, type VfxLibrary } from "./vfx/library";
import { VFX_SUFFIX, type VfxDoc, type VfxField } from "./vfx/types";

export const vfxKind = readerKind({
  suffix: VFX_SUFFIX,
  checkEdit: validateVfxEdit,
  commands: [editVfx],
  read: readComposition,
  assets: (data) => vfxAssets(data as unknown as VfxDoc),
});

export const vfxLibraryKind = readerKind({
  suffix: VFX_LIBRARY_SUFFIX,
  checkEdit: validateVfxEdit,
  read: readVfxLibrary,
  assets: (data) => vfxAssets(data as unknown as VfxLibrary),
});

type Entries<T> = { readonly [id: string]: T };

/** `entries` with every value replaced; the same object if none changed. */
function mapEntries<T>(entries: Entries<T>, change: (value: T, id: string) => T): Entries<T> {
  const next = Object.entries(entries).map(([id, value]) => [id, change(value, id)] as const);
  return next.some(([id, value]) => value !== entries[id]) ? Object.fromEntries(next) : entries;
}

function renameValue(type: ScalarFieldType, value: JsonValue, from: string, to: string): JsonValue {
  if (type.kind !== "flags") return value === from ? to : value;
  const names = String(value).split(" ");
  return names.includes(from) ? names.map((name) => (name === from ? to : name)).join(" ") : value;
}

function renameInClip(
  doc: ClipDoc,
  { registry }: AnimationSchema,
  list: string,
  from: string,
  to: string,
): ClipDoc {
  let next = doc;
  if (doc.tracks) {
    const tracks = mapEntries(doc.tracks, (track, path) => {
      const type = trackType(registry, path);
      if ((type?.kind !== "enum" && type?.kind !== "flags") || type.names !== list) return track;
      const keys = mapEntries(track.keys as Entries<JsonValue>, (key) => {
        if (!isObject(key)) return renameValue(type, key, from, to);
        const value = renameValue(type, key["value"] as JsonValue, from, to);
        return value === key["value"] ? key : { ...key, value };
      });
      return keys === track.keys ? track : { ...track, keys: keys as typeof track.keys };
    });
    if (tracks !== doc.tracks) next = { ...next, tracks };
  }
  if (doc.sounds && list === "bus") {
    const sounds = mapEntries(doc.sounds, (track) =>
      (track.bus ?? "sfx") === from ? { ...track, bus: to } : track,
    );
    if (sounds !== doc.sounds) next = { ...next, sounds };
  }
  if (doc.effects && list === "layer") {
    const effects = mapEntries(doc.effects, (track) =>
      track.layer === from ? { ...track, layer: to } : track,
    );
    if (effects !== doc.effects) next = { ...next, effects };
  }
  return next;
}

function fileTrackKind({ registry }: AnimationSchema, property: string) {
  const type = trackType(registry, property);
  return type?.kind === "asset" && isFileKind(type.asset) ? type.asset : undefined;
}

function isFileValue(kind: string | undefined, value: unknown): value is string {
  return (
    kind !== undefined &&
    typeof value === "string" &&
    value !== "" &&
    !(kind === "texture" && isTargetPath(value))
  );
}

/** Keys of `fadeFrom` are clips too. A `sprites` track names sequences, which are no files. */
function assetsOfClip(data: DataRoot, schema: AnimationSchema): DataAsset[] {
  const named = findAssets(data, ([section, track = "", keys, , part], value) => {
    if (section === "model") return track === "source";
    if (keys !== "keys") return false;
    if (section === "effects" || section === "clips") return true;
    if (section === "sounds") return part === undefined || part === "sound";
    if (section !== "tracks" || (part !== undefined && part !== "value")) return false;
    return isFileValue(fileTrackKind(schema, track), value);
  });
  const fades = Object.keys((data as ClipDoc).fadeFrom ?? {}).map(
    (asset) => ({ path: ["fadeFrom", asset], asset, key: true }) as const,
  );
  return [...named, ...fades];
}

function timelineAssets(data: DataRoot, schema: AnimationSchema): DataAsset[] {
  const { spatial, tracks, cues, subclips } = data as TimelineDoc;
  const files: DataAsset[] = [];
  if (typeof spatial?.scene === "string")
    files.push({ path: ["spatial", "scene"], asset: spatial.scene, projectFile: "scene" });
  for (const [i, { target, keys }] of (tracks ?? []).entries()) {
    // Only clip paths allow a part prefix. Timeline entities are identified by target.id.
    if (target.kind !== "entity" || target.property.includes(":")) continue;
    const kind = fileTrackKind(schema, target.property);
    if (!kind) continue;
    for (const [time, key] of Object.entries(keys)) {
      const { path, value } = timelineKeySource(i, time, key);
      if (isFileValue(kind, value)) files.push({ path, asset: value });
    }
  }
  for (const [i, cue] of (cues ?? []).entries()) {
    if (cue.target.kind !== "audio") continue;
    const { path, sound } = timelineCueSource(cue);
    files.push({ path: ["cues", String(i), ...path], asset: sound });
  }
  for (const [i, { target, clip }] of (subclips ?? []).entries()) {
    if (target.kind === "audio" || (target.kind === "subclip" && clip.endsWith(TIMELINE_SUFFIX)))
      files.push({ path: ["subclips", String(i), "clip"], asset: clip });
  }
  return files;
}

interface VfxContract {
  readonly shaders?: Readonly<Record<string, "planar" | "spatial" | "shared">>;
  readonly parameters?: Readonly<Record<string, VfxField["type"]>>;
  readonly events?: Readonly<Record<string, Readonly<Record<string, VfxField["type"]>>>>;
}

/** Project code names these inputs independently of the expressions that currently use them. */
function validateContract(doc: VfxDoc, file: string, contract: VfxContract) {
  function fail(keys: string[], message: string): never {
    throw new DocumentError({ issues: [{ file, path: jsonPointer(keys), message }] });
  }
  function expected(keys: string[], type: string, actual?: string) {
    if (actual !== type)
      fail(keys, "game requires " + type + ", received " + (actual ?? "missing"));
  }
  for (const [name, target] of Object.entries(contract.shaders ?? {})) {
    const graph = doc.definitions?.[name];
    expected(
      ["definitions", name, "shader"],
      target,
      graph?.kind === "material" ? graph.shader : undefined,
    );
  }
  for (const [name, type] of Object.entries(contract.parameters ?? {}))
    expected(["parameters", name, "type"], type, doc.parameters?.[name]?.type);
  for (const [name, fields] of Object.entries(contract.events ?? {})) {
    const event = doc.events?.[name];
    if (!event) fail(["events", name], "game requires event " + name);
    for (const [field, type] of Object.entries(fields))
      expected(["events", name, "fields", field, "type"], type, event.fields[field]?.type);
    // An occurrence supplies every field. Adding a required field also invalidates the sender.
    for (const field of Object.keys(event.fields))
      if (!Object.hasOwn(fields, field))
        fail(["events", name, "fields", field], "game does not send this field");
  }
}

/** Makes clips, state machines, skins and skin sets editable: spread it into the `dataKinds` of the project. */
export function animationKinds(
  schema: AnimationSchema & { readonly vfx?: Readonly<Record<string, VfxContract>> },
): readonly DataKind[] {
  return [
    {
      suffix: CLIP_SUFFIX,
      normalize: (raw, file, previous) =>
        normalizeClip(raw, file, schema, previous as ClipDoc | undefined) as DataRoot,
      serialize: (data) => serializeClip(data as ClipDoc, "the clip", schema),
      renameName: (data, names, from, to) =>
        renameInClip(data as ClipDoc, schema, names, from, to) as DataRoot,
      assets: (data) => assetsOfClip(data, schema),
    },
    {
      suffix: MACHINE_SUFFIX,
      normalize: (raw, file) => normalizeMachine(raw, file) as unknown as DataRoot,
      serialize: (data) => serializeMachine(data as unknown as MachineDoc, "the state machine"),
      assets: (data) =>
        findAssets(data, (path) => {
          const key = path.at(-1);
          return path[0] === "layers"
            ? path.length === 3 && key === "machine"
            : path[0] === "states" &&
                (key === "clip" ||
                  key === "machine" ||
                  (path.at(-2) === "clip" && key === "library"));
        }),
    },
    {
      suffix: SKIN_SUFFIX,
      normalize: (raw, file) => normalizeSkin(raw, file) as unknown as DataRoot,
      serialize: (data) => serializeSkin(data as unknown as SkinDoc, "the skin"),
      assets: (data) =>
        findAssets(data, (path) => path[0] === "binding" && path.at(-1) === "texture"),
    },
    {
      suffix: SKIN_SET_SUFFIX,
      normalize: (raw, file) => normalizeSkinSet(raw, file) as unknown as DataRoot,
      serialize: (data) => serializeSkinSet(data as unknown as SkinSetDoc, "the skin set"),
      assets: (data) => findAssets(data, ([, , field]) => field === "texture" || field === "skin"),
    },
    {
      suffix: TIMELINE_SUFFIX,
      normalize: (raw, file) => validateTimeline(raw, file) as DataRoot,
      serialize: (data) => serializeTimeline(data as TimelineDoc),
      assets: (data) => timelineAssets(data, schema),
    },
    schema.vfx
      ? {
          ...vfxKind,
          normalize(raw, file, previous) {
            const data = vfxKind.normalize(raw, file, previous);
            const contract = schema.vfx?.[file];
            if (contract) validateContract(data as unknown as VfxDoc, file, contract);
            return data;
          },
        }
      : vfxKind,
    vfxLibraryKind,
  ];
}
