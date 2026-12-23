import {
  findAssets,
  readerKind,
  isFileKind,
  type DataAsset,
  type DataKind,
  type DataRoot,
} from "@takten/commands";
import { isObject, type JsonValue, type ScalarFieldType } from "@takten/scene";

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

import { readComposition } from "./vfx/document";
import { VFX_SUFFIX } from "./vfx/types";

export const vfxKind = readerKind({
  suffix: VFX_SUFFIX,
  read: readComposition,
  assets: (data) =>
    findAssets(
      data,
      ([root, , section, field]) =>
        root === "layers" &&
        section === "source" &&
        ["particle", "plane", "billboard", "model", "texture"].includes(String(field)),
    ),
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

/** Keys of `fadeFrom` are clips too. A `sprites` track names sequences, which are no files. */
function assetsOfClip(data: DataRoot, { registry }: AnimationSchema): DataAsset[] {
  const named = findAssets(data, ([section, track = "", keys, , part]) => {
    if (section === "model") return track === "source";
    if (keys !== "keys") return false;
    if (section === "effects" || section === "clips") return true;
    if (section === "sounds") return part === undefined || part === "sound";
    if (section !== "tracks" || (part !== undefined && part !== "value")) return false;
    const type = trackType(registry, track);
    return type?.kind === "asset" && isFileKind(type.asset);
  });
  const fades = Object.keys((data as ClipDoc).fadeFrom ?? {}).map(
    (asset) => ({ path: ["fadeFrom", asset], asset, key: true }) as const,
  );
  return [...named, ...fades];
}

/** Makes clips, state machines, skins and skin sets editable: spread it into the `dataKinds` of the project. */
export function animationKinds(schema: AnimationSchema): readonly DataKind[] {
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
          return path[0] === "states" && (key === "clip" || key === "machine");
        }),
    },
    {
      suffix: SKIN_SUFFIX,
      normalize: (raw, file) => normalizeSkin(raw, file) as unknown as DataRoot,
      serialize: (data) => serializeSkin(data as unknown as SkinDoc, "the skin"),
    },
    {
      suffix: SKIN_SET_SUFFIX,
      normalize: (raw, file) => normalizeSkinSet(raw, file) as unknown as DataRoot,
      serialize: (data) => serializeSkinSet(data as unknown as SkinSetDoc, "the skin set"),
      assets: (data) => findAssets(data, ([, , field]) => field === "texture" || field === "skin"),
    },
    vfxKind,
  ];
}
