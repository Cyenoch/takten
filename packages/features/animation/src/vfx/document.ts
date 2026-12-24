import { DataReader } from "@takten/assets";
import { KEY_EASES } from "../clipDoc";
import { readDefinitions, readUse } from "./library";
import { readProgramSource } from "./profile";
import {
  VFX_CHANNELS,
  type VfxChannel,
  type VfxDoc,
  type VfxLayer,
  type VfxSpace,
  type VfxField,
  type VfxValue,
  type VfxValues,
} from "./types";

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
  r.optional(
    "blend",
    (v) => v.oneOf(["normal", "add", "multiply", "screen", "erase", "subtract"]),
    undefined,
  );
  r.optional("sourceAlpha", (v) => v.oneOf(["straight", "premultiplied"]), undefined);
  if (kind === "model") {
    r.only(kind, "blend", "sourceAlpha", "texture", "scene", "slot", "alphaMode");
    if (
      (r.has("texture") || r.has("alphaMode") || r.has("blend") || r.has("sourceAlpha")) &&
      !r.has("slot")
    )
      r.at("slot").fail("model material overrides require a slot");
    for (const key of ["texture", "scene", "slot"]) r.optional(key, name, undefined);
  } else if (kind === "plane") r.only(kind, "alphaMode", "blend", "sourceAlpha");
  else r.only(kind, "blend", "sourceAlpha");
  if (kind === "billboard" && typeof r.at(kind).value !== "string") {
    const book = r.at(kind).only("frames", "portableOnly", "review");
    const frames = book.at("frames").list();
    if (!frames.length || frames.length > 600) book.at("frames").fail("expected 1–600 frames");
    for (const frame of frames) name(frame);
    if (book.has("portableOnly")) book.at("portableOnly").boolean();
    if (book.has("review")) {
      const review = book.at("review").only("file", "sha256", "source", "pitch", "height");
      name(review.at("file"));
      name(review.at("source"));
      if (!/^[0-9a-f]{64}$/.test(review.at("sha256").string()))
        review.at("sha256").fail("expected SHA-256");
      review.at("pitch").number(-Math.PI / 2, Math.PI / 2);
      review.at("height").number(Number.MIN_VALUE);
    }
    return;
  }
  name(r.at(kind));
  if (kind !== "billboard")
    r.optional("alphaMode", (v) => v.oneOf(["opaque", "mask", "blend"]), undefined);
}

export function allowedChannels(source: VfxLayer["source"]): readonly VfxChannel[] {
  if ("program" in source || "particle" in source || "recipe" in source) return [];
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

function names(r: DataReader) {
  const keys = Object.keys(r.value ?? {});
  if (keys.length > 32) r.fail("at most 32 inputs");
  r.only(...keys);
  for (const key of keys)
    if (!key.trim() || key.length > 64) r.at(key).fail("expected a name of 1–64 characters");
  return keys;
}

export function readValue(r: DataReader, field: VfxField): VfxValue {
  switch (field.type) {
    case "boolean":
      return r.boolean();
    case "number":
      return r.number(field.min, field.max);
    case "color": {
      const value = r.string();
      return /^#[0-9a-f]{6}$/i.test(value) ? value : r.fail("expected #rrggbb");
    }
    default: {
      const size = Number(field.type[3]);
      if (!Array.isArray(r.value) || r.value.length !== size) r.fail("expected " + field.type);
      return Object.freeze(
        Array.from({ length: size }, (_, i) => r.item(i).number(field.min, field.max)),
      );
    }
  }
}

export function readValues(
  r: DataReader,
  fields: Readonly<Record<string, VfxField>>,
  partial: boolean,
): VfxValues {
  const keys = Object.keys(fields);
  r.only(...keys);
  const values = (partial ? Object.keys(r.value as object) : keys).map((key) => [
    key,
    readValue(r.at(key), fields[key]!),
  ]);
  return Object.freeze(Object.fromEntries(values));
}

export function fields(r: DataReader, parameters: boolean) {
  for (const key of names(r)) {
    const field = r.at(key);
    const type = field.at("type").oneOf(["number", "color", "boolean", "vec2", "vec3", "vec4"]);
    const numeric = type !== "boolean" && type !== "color";
    field.only("type", ...(numeric ? ["min", "max"] : []), ...(parameters ? ["default"] : []));
    const min = field.optional("min", (v) => v.number(), undefined);
    field.optional("max", (v) => v.number(min), undefined);
    if (parameters) readValue(field.at("default"), field.value as VfxField);
  }
}

export function readComposition(root: DataReader): VfxDoc {
  root.only(
    "formatVersion",
    "space",
    "layers",
    "parameters",
    "events",
    "lifetime",
    "onAnchorLoss",
    "definitions",
    "uniforms",
  );
  if (root.has("definitions")) readDefinitions(root.at("definitions"));
  root.at("formatVersion").integer(2, 2);
  const space = root.at("space").oneOf(["planar", "spatial"]);
  if (root.has("parameters")) fields(root.at("parameters"), true);
  if (root.has("uniforms")) {
    const uniforms = root.at("uniforms");
    for (const key of names(uniforms)) readUse(uniforms.at(key), (root.value as VfxDoc).parameters);
  }
  if (root.has("events")) {
    const events = root.at("events");
    let capacity = 0;
    for (const key of names(events)) {
      const event = events.at(key).only("fields", "duration", "capacity");
      event.at("duration").number(Number.MIN_VALUE, 10);
      capacity += event.at("capacity").integer(1, 128);
      if (capacity > 128) event.at("capacity").fail("at most 128 live events per composition");
      fields(event.at("fields"), false);
    }
  }
  if (root.has("lifetime")) {
    const life = root.at("lifetime").only("kind", "tail");
    life.at("kind").oneOf(["sustained"]);
    life.at("tail").number(0, 10);
  }
  root.optional("onAnchorLoss", (r) => r.oneOf(["cancel", "drain"]), "cancel");
  const layers = root.at("layers");
  if (Array.isArray(layers.value) && layers.value.length > 32) layers.fail("at most 32 layers");
  const ids = new Set<string>();
  let copies = 0;
  let keys = 0;
  for (const r of layers.list()) {
    r.only(
      "id",
      "source",
      "material",
      "start",
      "duration",
      "placement",
      space === "planar" ? "countScale" : "keys",
    );
    const id = name(r.at("id"));
    if (ids.has(id)) r.at("id").fail("duplicate layer ID " + id);
    ids.add(id);
    const source = r.at("source");
    const parameters = (root.value as VfxDoc).parameters;
    if (source.has("program")) readProgramSource(source, parameters);
    else sourceFields(source, space);
    if (r.has("material")) {
      const material = r.at("material");
      readUse(material, parameters);
      if (!source.has("program") || !source.has("output"))
        material.fail(`layer "${id}" material requires a particle program with source.output`);
    }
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
  const doc = root.value as VfxDoc;
  if (doc.lifetime && doc.layers.length && vfxDuration(doc) < 1 / 60)
    layers.fail("a sustained cycle must last at least one visual tick (1/60 s)");
  return doc;
}

export function readVfx(raw: unknown, file: string): VfxDoc {
  return readComposition(new DataReader(raw, file));
}
