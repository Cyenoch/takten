import { join, relative } from "node:path";
import { readVfx, type VfxDoc, type VfxFlipbook, type VfxLayer } from "@takten/animation/vfx";
import { DataReader, regionPath, splitReference } from "@takten/assets";
import { createAtlasClient, type AtlasManifest } from "@takten/atlas/plugin";
import { readRegularFileBytes, sha256Hex, vfxBakeStore, type Project } from "@takten/tools-host";
import { Result } from "effect";
import type { Asset } from "./assets";
import type { CompiledEffect } from "./visualEffects";

export interface ReviewedPage {
  readonly bytes: Buffer;
  readonly owners: string[];
  readonly rgbaBytes: number;
  readonly frames: Map<string, number>;
}

/** The same eligibility rules apply before staging a spatial sequence and when binding it. */
export function validateSpatialBake(sequence: DataReader, doc: VfxDoc, sampleCount: number) {
  const recipe = sequence.at("recipe");
  const layers = recipe.at("layers").list();
  const id = layers[0]?.string() ?? recipe.fail("missing bake layer");
  const contributors = sequence
    .at("contributors")
    .list()
    .map((item) => item.string());
  const isolated = sequence
    .at("bakeable")
    .list()
    .map((item) => item.string());
  const authored = doc.layers.some((layer) => layer.id === id);
  if (
    doc.space !== "spatial" ||
    layers.length !== 1 ||
    contributors.length !== 1 ||
    contributors[0] !== id ||
    (!authored && !isolated.includes(id))
  )
    sequence.fail("requires an isolated contribution without scene refraction");
  if (
    Object.keys(doc.events ?? {}).length ||
    doc.layers.some((layer) => layer.id !== id) ||
    sequence.at("liveInputs").list().length ||
    sequence.at("liveLayers").list().length ||
    sequence.at("trace").optional("events", (events) => events.list().length, 0)
  )
    sequence.fail("interactive inputs and their layers must remain live");
  const size = recipe.at("width").integer(1);
  recipe.at("height").integer(size, size);
  const camera = sequence.at("camera");
  const position = camera
    .at("position")
    .list()
    .map((n) => n.number());
  const center = camera
    .at("target")
    .list()
    .map((n) => n.number());
  if (
    position.length !== 3 ||
    position[0] !== 0 ||
    position[2]! <= 0 ||
    center.length !== 3 ||
    center.some((n) => n !== 0) ||
    !camera.has("orthographicHeight") ||
    camera.has("fov") ||
    JSON.stringify(recipe.at("camera").value) !== JSON.stringify(camera.value) ||
    JSON.stringify(sequence.at("pivot").value) !== JSON.stringify([size / 2, size / 2])
  )
    camera.fail(
      "incompatible viewing angle, framing or pivot: use an orthographic camera facing the origin from positive Z, with X = 0",
    );
  const height = camera.at("orthographicHeight").number(Number.MIN_VALUE);
  const pitch = Math.atan2(-position[1]!, position[2]!);
  const duration = recipe.at("duration").number(Number.MIN_VALUE);
  const fps = recipe.at("fps").integer(1);
  if (Math.abs(duration * fps - sampleCount) > 1e-8 || !sampleCount)
    recipe.fail("expected a whole number of frames");
  return { id, size, pitch, height, duration, fps };
}

/** Keep the reviewed bytes in this build batch. No conversion or repacking after validation. */
export function reviewedPages(
  project: Project,
  target: string,
  assets: readonly Asset[],
  effects: Iterable<CompiledEffect>,
) {
  const pages = new Map<string, ReviewedPage>();
  const files = new Map(assets.map((asset) => [asset.path, asset.file]));
  const folder = relative(project.root, project.assetsDir).replaceAll("\\", "/") + "/";
  function read(path: string) {
    const file = path.startsWith(folder)
      ? files.get(path.slice(folder.length))
      : join(project.root, path);
    if (!file) throw new Error("missing bake input " + path);
    const bytes = readRegularFileBytes(file, vfxBakeStore.maxBundle, path, {
      boundaryRoot: project.root,
    });
    if (Result.isFailure(bytes)) throw bytes.failure;
    return bytes.success;
  }

  function check(
    owner: string,
    layer: VfxLayer,
    { frames, review }: Required<Pick<VfxFlipbook, "frames" | "review">>,
  ) {
    const bytes = read(review.file);
    if (sha256Hex(bytes) !== review.sha256) throw new Error("changed generation " + review.file);
    const generation = new DataReader(JSON.parse(bytes.toString()), review.file);
    const inputs = generation.at("inputs");
    if (!inputs.has(review.source)) inputs.fail("missing source " + review.source);
    const sourceBytes = read(review.source);
    for (const path of Object.keys(inputs.value as object)) {
      if (sha256Hex(path === review.source ? sourceBytes : read(path)) !== inputs.at(path).string())
        inputs.at(path).fail("stale bake input");
    }
    const source = readVfx(JSON.parse(sourceBytes.toString()), review.source);
    const sequence = generation.at("sequence");
    sequence.at("tool").oneOf(["takten-vfx-bake/1"]);
    sequence.at("color").oneOf(["srgb"]);
    sequence.at("alpha").oneOf(["straight"]);
    sequence.at("viewing").oneOf(["fixed"]);
    const recipe = sequence.at("recipe");
    recipe.at("file").oneOf([review.source]);
    const samples = sequence.at("samples").list();
    const { id, size, pitch, height, duration, fps } = validateSpatialBake(
      sequence,
      source,
      samples.length,
    );
    if (
      id !== layer.id ||
      generation.at("slot").string() !== vfxBakeStore.slot(review.source, [id])
    )
      recipe.fail("expected the reviewed layer " + layer.id);
    if (Math.abs(pitch - review.pitch) > 1e-6 || height !== review.height)
      sequence.at("camera").fail("incompatible viewing angle or framing");
    const start = recipe.at("start").number(0);
    if (duration !== layer.duration || samples.length !== frames.length)
      recipe.fail("incompatible frame interval");
    const atlas = createAtlasClient(sequence.at("atlas").value as AtlasManifest);
    const checked = new Map<string, string>();
    for (const [i, sample] of samples.entries()) {
      if (Math.abs(sample.at("time").number() - (start + i / fps)) > 1e-8)
        sample.fail("incompatible timestamp");
      const frame = atlas.frame(sample.at("frame").oneOf([`effect#${i}` as const]));
      const { url, width, height } = frame.pageMeta;
      const path = splitReference(frames[i]!).file;
      if (
        frame.trimmed ||
        frame.width !== size ||
        frame.height !== size ||
        frame.x < 0 ||
        frame.y < 0 ||
        frame.x + size > width ||
        frame.y + size > height ||
        frames[i] !== regionPath(path, frame.x, frame.y, size, size)
      )
        sample.fail("incompatible frame region");
      if (checked.has(path) && checked.get(path) !== url)
        sample.fail("different atlas pages share " + path);
      let page = pages.get(path);
      if (!page) {
        page = {
          bytes: read(folder + path),
          rgbaBytes: width * height * 4,
          owners: [],
          frames: new Map(),
        };
        pages.set(path, page);
      }
      if (!checked.has(path)) {
        const accepted = Buffer.from(sequence.at("pages").at(url).string(), "base64");
        if (
          !page.bytes.equals(accepted) ||
          page.bytes.readUInt32BE(16) !== width ||
          page.bytes.readUInt32BE(20) !== height
        )
          sample.fail("changed atlas page " + path);
        checked.set(path, url);
        page.owners.push(owner);
      }
      page.frames.set(frames[i]!, size * size);
    }
  }
  for (const effect of effects)
    for (const layer of effect.doc.layers) {
      const { source } = layer;
      if (!("billboard" in source) || typeof source.billboard === "string") continue;
      const owner = effect.file + "#" + layer.id;
      try {
        const { review, portableOnly, frames } = source.billboard;
        if (review) check(owner, layer, { review, frames });
        else if (portableOnly) throw new Error("missing review for the portable alternative");
      } catch (cause) {
        throw new Error(
          `[build] ${target} ${owner} requires a current reviewed bake or live alternative: ${cause}`,
          { cause },
        );
      }
    }
  return pages;
}
