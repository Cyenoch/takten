import { DataReader } from "@takten/assets";
import { KEY_EASES } from "../clipDoc";
import { VFX_CHANNELS, type VfxChannel, type VfxDoc, type VfxLayer, type VfxSpace } from "./types";

function name(r: DataReader) {
  const value = r.string();
  return value.trim() ? value : r.fail("expected a non-empty name");
}

function sourceFields(r: DataReader, space: VfxSpace) {
  if (space === "planar") {
    const field = r.has("recipe") ? "recipe" : "particle";
    name(r.only(field).at(field));
    return;
  }
  const kind = r.has("model") ? "model" : r.has("plane") ? "plane" : "billboard";
  if (kind === "model") {
    r.only(kind, "texture", "scene", "slot", "alphaMode");
    if ((r.has("texture") || r.has("alphaMode")) && !r.has("slot"))
      r.at("slot").fail("model material overrides require a slot");
    for (const key of ["texture", "scene", "slot"]) r.optional(key, name, undefined);
  } else if (kind === "plane") r.only(kind, "alphaMode");
  else r.only(kind);
  name(r.at(kind));
  if (kind !== "billboard")
    r.optional("alphaMode", (v) => v.oneOf(["opaque", "mask", "blend"]), undefined);
}

export function allowedChannels(source: VfxLayer["source"]): readonly VfxChannel[] {
  if ("particle" in source || "recipe" in source) return [];
  const model = "model" in source;
  const billboard = "billboard" in source;
  const mode = billboard ? "blend" : (source.alphaMode ?? (model ? "opaque" : "blend"));
  return VFX_CHANNELS.filter((channel) => {
    if (billboard && ["pitch", "yaw", "roll", "scaleZ"].includes(channel)) return false;
    if (model && !source.slot && ["opacity", "cutoff", "tint"].includes(channel)) return false;
    if (channel === "opacity") return mode === "blend";
    if (channel === "cutoff") return mode === "mask" && (!model || !!source.texture);
    return true;
  });
}

function placement(r: DataReader) {
  r.only("kind", "count", "radii", "phase", "jitter", "radial", "stagger");
  r.at("kind").oneOf(["ring"]);
  const count = r.at("count").integer(1, 128);
  const radii = r.at("radii");
  if (radii.list().length !== 2) radii.fail("expected two radii");
  radii.item(0).number(0);
  radii.item(1).number(0);
  r.optional("phase", (v) => v.number(), 0);
  r.optional("radial", (v) => v.boolean(), false);
  if (r.optional("jitter", (v) => v.number(0), 0) >= Math.PI / count)
    r.at("jitter").fail("jitter must be below π / count");
  r.optional("stagger", (v) => v.number(0, 10), 0);
  return count;
}

function checkKeys(r: DataReader, duration: number, channel: string) {
  const times = Object.keys(r.value ?? {});
  r.only(...times);
  if (!times.length || times.length > 256) r.fail("expected 1–256 keys");
  const seen = new Set<number>();
  for (const time of times) {
    const k = r.at(time);
    const t = Number(time);
    if (!time.trim() || !Number.isFinite(t) || t < 0 || t > duration || seen.has(t))
      k.fail("expected a unique local time within the layer");
    seen.add(t);
    let value = k;
    if (typeof k.value === "object") {
      k.only("value", "ease", "in", "out");
      k.optional("ease", (v) => v.oneOf(KEY_EASES), undefined);
      for (const side of ["in", "out"])
        if (k.has(side)) {
          const h = k.at(side).only("time", "value");
          h.at("time").number();
          h.at("value").number();
        }
      value = k.at("value");
    }
    if (channel === "tint") {
      if (!/^#[0-9a-f]{6}$/i.test(value.string())) value.fail("expected #rrggbb");
    } else if (channel === "opacity" || channel === "cutoff") value.number(0, 1);
    else value.number();
  }
  return times.length;
}

function end(layer: VfxLayer) {
  return (
    layer.start +
    (layer.placement?.stagger ?? 0) * ((layer.placement?.count ?? 1) - 1) +
    layer.duration
  );
}

export function vfxDuration(doc: VfxDoc): number {
  return doc.layers.reduce((max, layer) => Math.max(max, end(layer)), 0);
}

export function readComposition(root: DataReader): VfxDoc {
  root.only("formatVersion", "space", "layers");
  root.at("formatVersion").integer(1, 1);
  const space = root.at("space").oneOf(["planar", "spatial"]);
  const layers = root.at("layers");
  if (Array.isArray(layers.value) && layers.value.length > 32) layers.fail("at most 32 layers");
  const ids = new Set<string>();
  let copies = 0;
  let keys = 0;
  for (const r of layers.list()) {
    r.only(
      "id",
      "source",
      "start",
      "duration",
      "placement",
      space === "planar" ? "countScale" : "keys",
    );
    const id = name(r.at("id"));
    if (ids.has(id)) r.at("id").fail("duplicate layer ID " + id);
    ids.add(id);
    const source = r.at("source");
    sourceFields(source, space);
    r.at("start").number(0, 10);
    const duration = r.at("duration").number(Number.MIN_VALUE, 10);
    r.optional("countScale", (v) => v.number(0), 1);
    copies += r.optional("placement", placement, 1);
    if (copies > 128) r.at("placement").fail("at most 128 expanded copies");
    if (end(r.value as VfxLayer) > 10) r.at("duration").fail("last copy ends after 10 seconds");
    if (!r.has("keys")) continue;
    const allowed = allowedChannels(source.value as VfxLayer["source"]);
    const tracks = r.at("keys").only(...VFX_CHANNELS);
    for (const channel of VFX_CHANNELS)
      if (tracks.has(channel)) {
        const track = tracks.at(channel);
        if (!allowed.includes(channel))
          track.fail("channel is incompatible with the source, slot or alpha mode");
        keys += checkKeys(track, duration, channel);
        if (keys > 2048) track.fail("at most 2048 keys per composition");
      }
  }
  return root.value as VfxDoc;
}

export function readVfx(raw: unknown, file: string): VfxDoc {
  return readComposition(new DataReader(raw, file));
}
