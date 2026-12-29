import { defaultResidency, writeDecal3D, type DecalProjection3D } from "@takten/graphics3d";
import { showsLayer, type SpatialSurfaceCapture, type View3D } from "@takten/render";
import type { CameraOutput, NativeRender, NativeTextureEntry } from "./backend";
import type { NativeBatchBuffer } from "./batch";
import type { SpatialMaterial } from "./spatialGpu";
import { worldBounds, type Bounds } from "./spatialVisibility";

interface Mark {
  readonly row: number;
  readonly bounds: Bounds;
  readonly projection: DecalProjection3D;
  paint?: Page;
  normal?: Page;
}

interface Page {
  readonly image: NativeTextureEntry;
  readonly data: boolean;
  readonly width: number;
  readonly height: number;
  row: number;
  requiredBy?: number;
  layer?: number;
  reason?: "slots" | "bytes";
}

// Every layer has the same dimensions, including nonsquare sources and all mip levels.
function mipBytes(width: number, height: number) {
  let bytes = 0;
  while (width || height) {
    bytes += Math.max(1, width) * Math.max(1, height) * 4;
    width = Math.floor(width / 2);
    height = Math.floor(height / 2);
  }
  return bytes;
}

function overlaps(a: Bounds, b: Bounds) {
  return (
    Math.abs(a.x - b.x) <= a.dx + b.dx &&
    Math.abs(a.y - b.y) <= a.dy + b.dy &&
    Math.abs(a.z - b.z) <= a.dz + b.dz
  );
}

/** Resolve only images used by this camera's opaque receivers. Order is shared across Worlds. */
export class SpatialDecals {
  header = 0;
  private readonly marks: Mark[] = [];
  private readonly pages = new Map<number, Page>();
  private readonly variants = new Map<SpatialMaterial, Map<string, SpatialMaterial>>();
  private readonly selected: Mark[] = [];
  private readonly groups: { at: number; marks: Mark[]; lit: boolean }[] = [];

  constructor(
    private readonly batch: NativeBatchBuffer,
    private readonly render: NativeRender,
    view: View3D,
    projections: readonly DecalProjection3D[],
    private readonly output?: CameraOutput,
    private readonly capture?: SpatialSurfaceCapture,
  ) {
    for (const projection of projections) {
      const { data } = projection;
      if (!showsLayer(view, data.layer)) continue;
      const at = batch.reserveFrameData(32, 4);
      const box = writeDecal3D(batch.uboData, at, projection, view.pose);
      const bounds = worldBounds(box, {
        minX: -0.5,
        minY: -0.5,
        minZ: -1 - data.bias,
        maxX: 0.5,
        maxY: 0.5,
        maxZ: data.bias,
      });
      this.marks.push({ row: at / 4, bounds, projection });
    }
  }

  private page(handle: number, data: boolean, mark: Mark) {
    const { entity, data: settings } = mark.projection;
    const key = data ? -handle : handle;
    let page = this.pages.get(key);
    if (!page) {
      const image = this.render.spatialImage(handle);
      if (!image) return;
      if (image.materialKind === "layers" || (data && image.materialKind === "srgba"))
        throw new Error(
          "Decal3D entity " +
            entity +
            " cannot use ." +
            image.materialKind +
            ".png as " +
            (data ? "normalMap" : "texture"),
        );
      this.output?.canSample(image.texId, "Decal3D entity " + entity);
      const width = image.renderTarget ? image.pageWidth : image.width;
      const height = image.renderTarget ? image.pageHeight : image.height;
      page = { image, data, width, height, row: mark.row };
      this.pages.set(key, page);
    }
    page.row = Math.min(page.row, mark.row);
    if (!data || settings.fallback !== "color") page.requiredBy ??= entity;
    return page;
  }

  apply(material: SpatialMaterial, layer: number, bounds?: Bounds) {
    if (layer >= 32 || material.alphaMode === "blend") return material;
    const destination = this.output?.entry.texId;
    if (
      destination &&
      (material.texture === destination ||
        material.normalMap === destination ||
        material.emissiveMap === destination)
    )
      return material;
    const lit = material.program
      ? material.program.shader.lighting === "pbr"
      : material.kind !== "basic";
    const { selected, batch } = this;
    selected.length = 0;
    for (const mark of this.marks) {
      const { data, entity } = mark.projection;
      if (!(data.receiverMask & (1 << layer)) || (bounds && !overlaps(bounds, mark.bounds)))
        continue;
      const world = mark.projection.domain ? "presentation" : "game";
      if (material.program?.shader.lighting === "unlit") {
        this.capture?.decal({ world, entity, status: "skipped", reason: "shader" });
        continue;
      }
      mark.paint ??= this.page(data.texture, false, mark);
      if (!mark.paint) {
        this.capture?.decal({ world, entity, status: "skipped", reason: "loading" });
        continue;
      }
      if (lit && data.normalMap) mark.normal ??= this.page(data.normalMap, true, mark);
      if (data.normalMap && (!lit || !mark.normal) && data.fallback !== "color")
        throw new Error(
          "Decal3D entity " +
            entity +
            " requires " +
            (lit ? "normalMap" : "receiver normal support"),
        );
      selected.push(mark);
    }
    if (!selected.length) return material;
    let variants = this.variants.get(material);
    if (!variants) this.variants.set(material, (variants = new Map()));
    const key = selected.map((mark) => mark.row).join("/");
    const prior = variants.get(key);
    if (prior) return prior;
    const at = batch.reserveFrameData(selected.length * 4, 4);
    this.groups.push({ at, marks: selected.slice(), lit });
    const variant = { ...material, decals: { first: at / 4, count: selected.length } };
    variants.set(key, variant);
    return variant;
  }

  publish() {
    if (!this.pages.size) return;
    // All receivers share one array. Reserve paint and required normals before
    // resolving optional inputs in projector order, independent of draw order.
    const pages = [...this.pages.values()].sort(
      (a, b) =>
        Number(a.requiredBy === undefined) - Number(b.requiredBy === undefined) ||
        a.row - b.row ||
        Number(a.data) - Number(b.data),
    );
    let width = 0,
      height = 0,
      count = 0;
    for (const page of pages) {
      const w = Math.max(width, page.width),
        h = Math.max(height, page.height);
      if (count >= 256) page.reason = "slots";
      else if (mipBytes(w, h) * (count + 1) > defaultResidency.maxDeviceBytes)
        page.reason = "bytes";
      if (page.reason) {
        if (page.requiredBy !== undefined)
          throw new Error(
            "Decal3D entity " +
              page.requiredBy +
              (page.data ? " normalMap" : " texture") +
              " exceeds native array budget of 256 layers and " +
              defaultResidency.maxDeviceBytes +
              " bytes",
          );
        continue;
      }
      page.layer = count++;
      width = w;
      height = h;
    }
    const at = this.batch.reserveFrameData(count * 12, 4);
    const words = this.batch.uboWords;
    for (const group of this.groups) {
      let cursor = group.at;
      for (const { row, paint, normal, projection } of group.marks) {
        const layer = group.lit ? normal?.layer : undefined;
        words.set([row, paint!.layer!, layer === undefined ? 0 : layer + 1, 0], cursor);
        cursor += 4;
        if (!this.capture) continue;
        const { entity, domain, data } = projection;
        const world = domain ? "presentation" : "game";
        if (layer !== undefined) this.capture.decal({ world, entity, status: "normal" });
        else
          this.capture.decal({
            world,
            entity,
            status: "color",
            reason: data.normalMap
              ? group.lit
                ? (normal?.reason ?? "loading")
                : "unlit"
              : undefined,
          });
      }
    }
    words[this.header] = at / 4;
    words[this.header + 1] = count;
    for (const { image, data, layer, width, height } of pages) {
      if (layer === undefined) continue;
      const flags = Number(data) | (image.premultiplied ? 2 : 0) | (image.materialKind ? 0 : 4);
      words.set(
        [
          image.texId,
          flags,
          Math.round(image.u0 * image.pageWidth),
          Math.round(image.v0 * image.pageHeight),
          width,
          height,
          image.renderTarget ? width : image.frameWidth,
          image.renderTarget ? height : image.frameHeight,
          image.trimX,
          image.trimY,
          0,
          0,
        ],
        at + layer * 12,
      );
    }
  }
}
