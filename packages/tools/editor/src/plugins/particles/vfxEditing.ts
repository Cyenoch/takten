import { compileTimeline, type TimelineKeyframeDoc } from "@takten/animation";
import {
  readVfx,
  VFX_CHANNELS,
  vfxDuration,
  type VfxDoc,
  type VfxLayer,
  type VfxChannel,
} from "@takten/animation/vfx";
import type { VfxChange } from "@takten/animation/authoring";
import { freeName } from "@takten/commands";
import type { EditorService } from "../../client/api";
import { vfx } from "../../client/messages/vfx";
import type { TimelineKey, TimelineRow } from "../../ui/timeline";

export type Frame = TimelineKeyframeDoc<number | string>;
export type Layers = VfxDoc["layers"];
export interface EffectRow extends TimelineRow {
  layer: VfxLayer;
  channel?: VfxChannel;
}

export function newLayer(layers: Layers, init: VfxLayer) {
  return { ...init, id: freeName(init.id, (id) => layers.some((layer) => layer.id === id)) };
}

export function rowId(layer: VfxLayer, channel?: VfxChannel) {
  return JSON.stringify([layer.id, channel]);
}

function track(layer: VfxLayer, channel: VfxChannel) {
  const keys = layer.keys?.[channel];
  if (!keys) return;
  return compileTimeline({
    tracks: [
      {
        target: { kind: "vfx", id: layer.id, property: channel },
        valueType: channel === "tint" ? "color" : "number",
        keys,
      },
    ],
  }).tracks[0];
}

export function rowsOf(doc: VfxDoc, expanded: ReadonlySet<string>): EffectRow[] {
  const rows: EffectRow[] = [];
  for (const layer of doc.layers) {
    const summary = !!layer.keys && Object.keys(layer.keys).length > 0;
    rows.push({
      id: rowId(layer),
      layer,
      times: [layer.start],
      interval: vfxDuration({ ...doc, layers: [layer] }) - layer.start,
      summary: summary && expanded.has(layer.id),
    });
    if (!expanded.has(layer.id)) continue;
    for (const channel of VFX_CHANNELS) {
      const keys = layer.keys?.[channel];
      if (!keys) continue;
      const times = Object.keys(keys)
        .map((time) => layer.start + Number(time))
        .sort((a, b) => a - b);
      const compiled = track(layer, channel);
      const curve =
        compiled?.kind === "numeric"
          ? (time: number) => compiled.sample(time - layer.start)
          : undefined;
      rows.push({ id: rowId(layer, channel), layer, channel, times, curve });
    }
  }
  return rows;
}

export function localTime(layer: VfxLayer, time: number) {
  return Math.min(layer.duration, Math.max(0, Number((time - layer.start).toFixed(12))));
}

function stamp(layer: VfxLayer, channel: VfxChannel, time: number) {
  return Object.keys(layer.keys?.[channel] ?? {}).find(
    (key) => layer.start + Number(key) === time || Number(key) === localTime(layer, time),
  );
}

export function frameAt(layer: VfxLayer, channel: VfxChannel, time: number): Frame {
  const key = stamp(layer, channel, time);
  if (key !== undefined) {
    const item = layer.keys![channel]![key]!;
    return typeof item === "object" ? item : { value: item };
  }
  const compiled = track(layer, channel);
  if (compiled?.kind === "numeric") return { value: compiled.sample(time - layer.start) };
  if (channel === "tint") {
    const rgba: [number, number, number, number] = [255, 255, 255, 1];
    if (compiled?.kind === "color") compiled.sampleInto(time - layer.start, rgba);
    return {
      value:
        "#" +
        rgba
          .slice(0, 3)
          .map((v) =>
            Math.max(0, Math.min(255, Math.round(v)))
              .toString(16)
              .padStart(2, "0"),
          )
          .join(""),
    };
  }
  return {
    value:
      channel.startsWith("scale") || channel === "opacity" ? 1 : channel === "cutoff" ? 0.5 : 0,
  };
}

export function setFrame(
  layer: VfxLayer,
  channel: VfxChannel,
  time: number,
  frame: Frame,
): VfxLayer {
  const key = stamp(layer, channel, time) ?? String(localTime(layer, time));
  return {
    ...layer,
    keys: { ...layer.keys, [channel]: { ...layer.keys?.[channel], [key]: frame } },
  };
}

export interface Edit {
  layers: Layers;
  selected: readonly TimelineKey[];
}

/** Timeline coordinates are absolute. Only the layer start moves when moving an entire interval. */
export function retime(
  layers: Layers,
  selection: readonly TimelineKey[],
  move: ((time: number) => number) | "delete",
  clone = false,
): Edit {
  const selected: TimelineKey[] = [];
  const next: VfxLayer[] = [];
  for (const layer of layers) {
    const id = rowId(layer);
    if (selection.some((key) => key.row === id && key.time === layer.start)) {
      if (move === "delete") continue;
      const shifted = { ...layer, start: Math.max(0, move(layer.start)) };
      if (clone) next.push(layer);
      const result = clone ? newLayer([...layers, ...next], shifted) : shifted;
      next.push(result);
      selected.push({ row: rowId(result), time: result.start });
      continue;
    }
    const keys = { ...layer.keys };
    for (const channel of VFX_CHANNELS) {
      const source = keys[channel];
      if (!source) continue;
      const row = rowId(layer, channel);
      const picked = selection.filter((key) => key.row === row);
      if (!picked.length) continue;
      const frames = { ...source };
      if (!clone)
        for (const key of picked) {
          const old = stamp(layer, channel, key.time);
          if (old !== undefined) delete frames[old];
        }
      if (move !== "delete") {
        const taken = new Set(Object.keys(frames).map(Number));
        for (const key of picked) {
          const old = stamp(layer, channel, key.time);
          if (old === undefined) continue;
          const local = localTime(layer, move(key.time));
          if (taken.has(local)) return { layers, selected: selection };
          taken.add(local);
          frames[local] = source[old]!;
          selected.push({ row, time: layer.start + local });
        }
      }
      if (Object.keys(frames).length) keys[channel] = frames;
      else delete keys[channel];
    }
    next.push(layer.keys ? { ...layer, keys } : layer);
  }
  return { layers: next, selected };
}

/** The history revision changes even if undo restores the original JSON during a gesture. */
export async function commitLayers(
  editor: EditorService,
  file: string,
  base: VfxDoc,
  revision: number,
  layers: Layers,
) {
  if (JSON.stringify(layers) === JSON.stringify(base.layers)) return false;
  const command = {
    name: "data.set",
    input: {
      file,
      path: ["layers"],
      value: layers,
      expected: { kind: "value", value: base.layers },
    },
  };
  return commitRevision(editor, file, base, revision, command, () =>
    readVfx({ ...base, layers }, file),
  );
}

export function commitProgram(
  editor: EditorService,
  file: string,
  base: object,
  revision: number,
  changes: readonly VfxChange[],
) {
  return commitRevision(editor, file, base, revision, {
    name: "vfx.edit",
    input: { file, changes },
  });
}

async function commitRevision(
  editor: EditorService,
  file: string,
  base: object,
  revision: number,
  command: Parameters<EditorService["sendAll"]>[1][number],
  validate?: () => void,
) {
  const current = () =>
    editor.connection.state.status.revision === revision &&
    Object.is(editor.connection.state.data.get(file), base);
  try {
    if (!current()) throw new Error(vfx.conflict);
    validate?.();
    // Reserve the edit before a save or undo can overtake the revision lookup.
    const expected = editor.connection.request({ type: "list" }).then((listing) => {
      if (!current()) throw new Error(vfx.conflict);
      return listing.revision;
    });
    return await editor.sendAll("vfx.edit", [command], expected);
  } catch (error) {
    editor.report(error);
    return false;
  }
}
