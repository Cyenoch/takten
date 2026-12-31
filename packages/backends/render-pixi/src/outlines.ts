import { entitySlot, Read, type EntityId, type World } from "@takten/ecs";
import type { App } from "@takten/core";
import type { Mat2d } from "@takten/math";
import { Render, type MeshData } from "@takten/render";
import { createOutlineOf, SpriteOutline, type Outline } from "@takten/sprite";
import { MeshGeometry, Texture } from "pixi.js";

import { ColorMesh, setFlash, swapBytes } from "./batchNodes";
import { NodeMap, unitsOfLine } from "./drawn";
import { Part, type DrawList } from "./drawList";

type Shape = Pick<MeshData, "positions" | "uvs" | "indices"> & { readonly spriteOutline?: true };
/** What the outline has in common with the component it belongs to. */
type Drawn = Readonly<Record<"layer" | "zIndex" | "alpha", number>>;

/** Enough for a line of a few pixels to have no gaps at corners. */
const COPIES = 8;
const DIRECTIONS = Array.from({ length: COPIES }, (_, i) => {
  const angle = (i * 2 * Math.PI) / COPIES;
  return { x: Math.cos(angle), y: Math.sin(angle) };
});

/** Copies of a shape around it in one colour, in the units of the shape. */
export class OutlineNode {
  private readonly geometry = new MeshGeometry({
    positions: new Float32Array(0),
    uvs: new Float32Array(0),
    indices: new Uint32Array(0),
  });
  readonly mesh = new ColorMesh({ geometry: this.geometry });
  private indices: Shape["indices"] | undefined;
  private colors: Uint32Array | undefined;

  constructor() {
    this.geometry.batchMode = "batch";
  }

  /** `width` is in the units that `m` leads to. */
  update(
    shape: Shape,
    texture: Texture,
    { a, b, c, d }: Readonly<Mat2d>,
    width: number,
    particle?: {
      readonly vertices: number;
      readonly colors: Uint32Array;
      readonly ink: number;
    },
  ): void {
    const { geometry, mesh } = this;
    mesh.spriteOutline = shape.spriteOutline === true;
    mesh.texture = texture;
    if (this.indices !== shape.indices) this.copyIndices(shape);
    const { positions, uvs } = geometry;
    const { width: w, height: h, source, trim } = texture;
    // Filtering reads half a pixel further, which is the neighbour's where the texture is part of a sheet.
    const half = 0.5 / source.resolution;
    const minX = trim ? trim.x : 0;
    const minY = trim ? trim.y : 0;
    const maxX = trim ? trim.x + trim.width : w;
    const maxY = trim ? trim.y + trim.height : h;
    const left = Math.min((minX + half) / w, (minX + maxX) / (2 * w));
    const right = Math.max((maxX - half) / w, (minX + maxX) / (2 * w));
    const top = Math.min((minY + half) / h, (minY + maxY) / (2 * h));
    const bottom = Math.max((maxY - half) / h, (minY + maxY) / (2 * h));
    const k = width / (a * d - b * c);
    const remapSimpleTrim = Boolean(trim && texture.textureMatrix.isSimple);
    let moved = false;
    let at = 0;
    const stride = shape.positions.length;
    const active = particle ? 2 * particle.vertices : stride;
    for (const { x, y } of DIRECTIONS) {
      const dx = (d * x - c * y) * k;
      const dy = (a * y - b * x) * k;
      for (let i = 0; i < active; i += 2, at += 2) {
        const px = Math.fround((shape.positions[i] as number) + dx);
        const py = Math.fround((shape.positions[i + 1] as number) + dy);
        const clampedU = particle
          ? shape.uvs[i]!
          : Math.min(Math.max(shape.uvs[i] as number, left), right);
        const clampedV = particle
          ? shape.uvs[i + 1]!
          : Math.min(Math.max(shape.uvs[i + 1] as number, top), bottom);
        const u = Math.fround(
          remapSimpleTrim && trim!.width > 0 ? (clampedU * w - trim!.x) / trim!.width : clampedU,
        );
        const v = Math.fround(
          remapSimpleTrim && trim!.height > 0 ? (clampedV * h - trim!.y) / trim!.height : clampedV,
        );
        if (positions[at] === px && positions[at + 1] === py && uvs[at] === u && uvs[at + 1] === v)
          continue;
        positions[at] = px;
        positions[at + 1] = py;
        uvs[at] = u;
        uvs[at + 1] = v;
        moved = true;
      }
      if (active < stride) {
        positions.fill(0, at, at + stride - active);
        at += stride - active;
        moved = true;
      }
    }
    if (particle) {
      const vertices = stride / 2;
      const colors = (this.colors ??= new Uint32Array(vertices * COPIES));
      for (let i = 0; i < particle.vertices; i++) {
        const alpha = Math.round(((particle.ink & 255) * (particle.colors[i]! & 255)) / 255);
        const color = ((particle.ink & 0xffffff00) | alpha) >>> 0;
        for (let copy = 0; copy < COPIES; copy++) colors[copy * vertices + i] = color;
      }
      mesh.setVertexColors(colors);
      setFlash(mesh, swapBytes((particle.ink | 255) >>> 0));
    }
    if (!moved) return;
    geometry.getBuffer("aPosition").update();
    geometry.getBuffer("aUV").update();
  }

  destroy(): void {
    this.mesh.destroy();
    this.geometry.destroy(true);
  }

  private copyIndices(shape: Shape): void {
    const vertices = shape.positions.length / 2;
    const { length } = shape.indices;
    const indices = new Uint32Array(length * COPIES);
    for (let i = 0; i < indices.length; i++) {
      indices[i] = (shape.indices[i % length] as number) + Math.floor(i / length) * vertices;
    }
    this.indices = shape.indices;
    this.colors = undefined;
    this.geometry.positions = new Float32Array(vertices * 2 * COPIES);
    this.geometry.uvs = new Float32Array(vertices * 2 * COPIES);
    this.geometry.indices = indices;
  }
}

const QUAD = new Uint32Array([0, 1, 2, 0, 2, 3]);

function outlineQuad() {
  return {
    positions: new Float32Array(8),
    uvs: new Float32Array(8),
    indices: QUAD,
    spriteOutline: true as const,
  };
}

export function spriteOutlineQuad(
  texture: Texture,
  anchorX: number,
  anchorY: number,
  quad = outlineQuad(),
) {
  const {
    orig: { width, height },
    trim,
  } = texture;
  const minX = (trim?.x ?? 0) - anchorX * width;
  const minY = (trim?.y ?? 0) - anchorY * height;
  const maxX = minX + (trim?.width ?? width);
  const maxY = minY + (trim?.height ?? height);
  let left = minX,
    right = maxX,
    top = minY,
    bottom = maxY;
  if (trim) {
    // OutlineNode samples from the first texel centre to the last. Map each cropped
    // margin back through that original span so trimming never stretches the outline.
    const pixel = 1 / texture.source.resolution;
    if (trim.width > pixel) {
      const scale = pixel / (width - pixel);
      left += trim.x * scale;
      right -= (width - trim.x - trim.width) * scale;
    }
    if (trim.height > pixel) {
      const scale = pixel / (height - pixel);
      top += trim.y * scale;
      bottom -= (height - trim.y - trim.height) * scale;
    }
  }
  const { positions, uvs } = quad;
  for (let i = 0; i < 4; i++) {
    const atLeft = i === 0 || i === 3;
    positions[2 * i] = atLeft ? left : right;
    positions[2 * i + 1] = i < 2 ? top : bottom;
    uvs[2 * i] = (atLeft ? minX : maxX) / width + anchorX;
    uvs[2 * i + 1] = (i < 2 ? minY : maxY) / height + anchorY;
  }
  return quad;
}

/** Draws the `SpriteOutline`s of what a sync shows. It calls `begin`, then `sprite` or `mesh` after showing a node, then `endFrame`. */
export class Outlines {
  private readonly nodes = new NodeMap(() => new OutlineNode());
  /** Whether there are any this frame: without them, calling `sprite` or `mesh` does nothing. */
  any = false;
  private readonly outlines;
  private readonly outlineOf: (e: EntityId, out: Outline) => boolean;
  private readonly outline: Outline = { color: 0, alpha: 1, width: 0 };
  private readonly quad = outlineQuad();

  constructor(
    private readonly app: App,
    private readonly list: DrawList,
    world: World = app.world,
  ) {
    this.outlines = world.query(Read(SpriteOutline));
    this.outlineOf = createOutlineOf(world);
  }

  begin(): void {
    this.any = this.outlines.count() > 0;
  }

  sprite(
    e: EntityId,
    texture: Texture,
    drawn: Drawn & { readonly anchorX: number; readonly anchorY: number },
    m: Readonly<Mat2d>,
    reach: number,
  ): void {
    if (!this.any || !this.outlineOf(e, this.outline)) return;
    spriteOutlineQuad(texture, drawn.anchorX, drawn.anchorY, this.quad);
    this.show(e, this.quad, texture, drawn, m, reach, e);
  }

  /** `owner` is the entity it looks and is sorted like, if that is another one. */
  mesh(
    e: EntityId,
    shape: Shape | undefined,
    texture: Texture | undefined,
    drawn: Drawn,
    m: Readonly<Mat2d>,
    reach: number,
    owner = e,
  ): void {
    if (!shape || !this.any || !this.outlineOf(owner, this.outline)) return;
    this.show(e, shape, texture ?? Texture.WHITE, drawn, m, reach, owner);
  }

  endFrame(): void {
    this.nodes.endFrame();
  }

  dispose(): void {
    this.nodes.dispose();
  }

  private show(
    e: EntityId,
    shape: Shape,
    texture: Texture,
    { layer, zIndex, alpha }: Drawn,
    m: Readonly<Mat2d>,
    reach: number,
    owner: EntityId,
  ): void {
    const { color, alpha: opacity, width } = this.outline;
    if (m.a * m.d === m.b * m.c) return; // scaled to nothing
    const render = this.app.get(Render);
    const units = unitsOfLine(render, layer, width);
    const node = this.nodes.get(entitySlot(e));
    node.update(shape, texture, m, units);
    node.mesh.alpha = alpha * opacity;
    setFlash(node.mesh, swapBytes(((color << 8) | 0xff) >>> 0));
    const scale = Math.min(Math.hypot(m.a, m.b), Math.hypot(m.c, m.d));
    this.list.show(node.mesh, owner, layer, zIndex, m, Part.Outline, reach + units / scale);
  }
}
