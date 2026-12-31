import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import type { ShaderDef } from "@takten/render";
import { SpriteNormal } from "@takten/light2d";
import {
  Buffer,
  BufferUsage,
  Container,
  Geometry,
  Mesh,
  Shader,
  Sprite,
  Matrix,
  Texture,
  UniformGroup,
  type TextureSource,
  type Renderer,
} from "pixi.js";

import { ColorMesh } from "./batchNodes";
import type { Drawable } from "./device";
import { Part, place, type DrawList } from "./drawList";
import { FadingGroup } from "./groupFade";
import { uploadGeometry } from "./instances";
import { SURFACE_VERTEX, surfaceFragment } from "./lightShaders";
import { createGlobalUniformGroup, globalUboOf } from "./globalUbo";
import { meshUniforms } from "./meshNode";
import { normalUniforms } from "./shadedShader";
import { ShadedSprite, PlainSprite, SurfaceSprite } from "./shadedSprites";
import { programs, setTexture, textureResources } from "./programs";

/** A node that draws its own surface, like tiles, which share their geometry with the picture. */
export interface OwnSurface {
  /** Whether any of what is shown has a normal map. */
  readonly mapped: boolean;
  /** For the normal buffer. Its place and alpha are set here. */
  picture(): Container;
}

const ownSurfaces = new WeakMap<Container, OwnSurface>();

export function setSurface(node: Container, surface: OwnSurface): void {
  ownSurfaces.set(node, surface);
}

/** World position, both UVs, surface parameters and the two world-space edges of a sprite. */
const STRIDE = 14;
const QUAD = new Uint32Array([0, 1, 2, 0, 2, 3]);
const corners = new Float32Array(8);
const shares = new Float32Array(8);
const spriteShape = { positions: corners, uvs: shares, indices: QUAD };

interface Shape {
  readonly positions: Float32Array;
  /** 0 to 1 is the whole picture. */
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
}

interface Normal {
  readonly texture: Texture;
  readonly strength: number;
  readonly specular: number;
}

/** A sprite's scratch quad is consumed immediately by Run.add. */
function shapeOf(node: Sprite | ColorMesh): Shape {
  if (node instanceof Sprite) {
    const { texture, anchor } = node;
    const { minX, minY, maxX, maxY } = node.visualBounds;
    corners[0] = minX;
    corners[1] = minY;
    corners[2] = maxX;
    corners[3] = minY;
    corners[4] = maxX;
    corners[5] = maxY;
    corners[6] = minX;
    corners[7] = maxY;
    const { width, height } = texture.orig;
    shares[0] = shares[6] = corners[0]! / width + anchor.x;
    shares[1] = shares[3] = corners[1]! / height + anchor.y;
    shares[2] = shares[4] = corners[2]! / width + anchor.x;
    shares[5] = shares[7] = corners[5]! / height + anchor.y;
    return spriteShape;
  }
  return node.geometry;
}

const repeats = (node: Container): node is ColorMesh =>
  node instanceof ColorMesh && (node.wrapX !== 0 || node.wrapY !== 0);

const repeatedUniforms = () => ({
  uTextureMatrix: { value: new Matrix(), type: "mat3x3<f32>" as const },
  uTextureLimits: { value: new Float32Array(4), type: "vec4<f32>" as const },
  ...normalUniforms(),
  uWrap: { value: new Float32Array(2), type: "vec2<f32>" as const },
});

/** Neighbours in the draw order that read the same two images, or one picture that repeats: one draw call. */
class Run {
  readonly mesh: Mesh<Geometry, Shader>;
  private readonly repeated = new UniformGroup(repeatedUniforms(), { ubo: true });
  readonly shader: Shader;
  private readonly surface = new UniformGroup(normalUniforms(), { ubo: true });
  private readonly vertices = new Buffer({
    data: new Float32Array(0),
    usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
    shrinkToFit: false,
  });
  private readonly triangles = new Buffer({
    data: new Uint32Array(0),
    usage: BufferUsage.INDEX | BufferUsage.COPY_DST,
    shrinkToFit: false,
  });
  private data: Float32Array<ArrayBuffer>;
  private indices: Uint32Array<ArrayBuffer>;
  private vertexCount = 0;
  private indexCount = 0;
  private texture: TextureSource | undefined;
  private normal: TextureSource | undefined;

  constructor(
    private readonly repeats: boolean,
    readonly def?: ShaderDef,
  ) {
    this.data = new Float32Array((def ? 4 : 64) * STRIDE);
    this.indices = new Uint32Array(def ? 6 : 96);
    const values = def && meshUniforms(def);
    this.shader = new Shader({
      ...programs(
        def ? `surface-${def.name}` : repeats ? "surfaces-repeated" : "surfaces",
        { vertex: SURFACE_VERTEX, fragment: surfaceFragment(repeats, def) },
        (code) =>
          code.surfaceWgsl(
            def ? normalUniforms() : repeats ? repeatedUniforms() : undefined,
            def,
            values,
          ),
      ),
      resources: {
        ...textureResources("uTexture", Texture.EMPTY.source),
        ...textureResources("uNormalMap", Texture.EMPTY.source),
        ...(repeats && { repeated: def ? this.surface : this.repeated }),
        ...(values && {
          meshValues: new UniformGroup(values, { ubo: true }),
          ...textureResources("uMap", Texture.EMPTY.source),
        }),
        ...(def?.globals && { taktenGlobals: createGlobalUniformGroup(def.globals) }),
      },
    });
    const { vertices: buffer } = this;
    const stride = STRIDE * 4;
    this.mesh = new Mesh({
      geometry: new Geometry({
        attributes: {
          aPosition: { buffer, format: "float32x2", stride, offset: 0 },
          aUv: { buffer, format: "float32x4", stride, offset: 8 },
          aSurface: { buffer, format: "float32x4", stride, offset: 24 },
          aAxes: { buffer, format: "float32x4", stride, offset: 40 },
        },
        indexBuffer: this.triangles,
      }),
      shader: this.shader,
    });
  }

  begin(): void {
    this.vertexCount = this.indexCount = 0;
    this.texture = this.normal = undefined;
  }

  /** For a run that repeats. Call it before `add`, which then leaves the uvs as they are. */
  repeat(texture: Texture, normal: Normal | undefined, wrapX: number, wrapY: number): void {
    const { uniforms } = this.repeated;
    const map = (normal?.texture ?? Texture.EMPTY).textureMatrix;
    uniforms.uTextureMatrix = texture.textureMatrix.mapCoord;
    uniforms.uTextureLimits.set(texture.textureMatrix.uClampFrame);
    uniforms.uNormalMatrix = map.mapCoord;
    uniforms.uNormalLimits.set(map.uClampFrame);
    uniforms.uWrap[0] = wrapX;
    uniforms.uWrap[1] = wrapY;
  }

  material(node: ColorMesh, normal: Normal | undefined): void {
    const map = (normal?.texture ?? Texture.EMPTY).textureMatrix;
    this.surface.uniforms.uNormalMatrix = map.mapCoord;
    this.surface.uniforms.uNormalLimits.set(map.uClampFrame);
    const { resources } = this.shader;
    // Reuse the colour mesh's frozen uniforms, including repeats and its map sampler.
    const colour = node.shader!.resources;
    resources.meshValues = colour.meshValues;
    resources.uMap = colour.uMap;
    resources.uMapSampler = colour.uMapSampler;
  }

  bindGlobals(renderer: Renderer): void {
    if (this.def?.globals) {
      const group = globalUboOf(renderer)?.groupFor(this.def.globals);
      if (group) this.shader.resources.taktenGlobals = group;
    }
  }

  /** What has no normal map goes with any. */
  takes(texture: Texture, normal: Normal | undefined): boolean {
    if (this.repeats || this.texture !== texture.source) return false;
    return !normal || !this.normal || this.normal === normal.texture.source;
  }

  add(
    shape: Shape,
    { a, b, c, d, tx, ty }: Matrix,
    texture: Texture,
    normal: Normal | undefined,
    alpha: number,
  ): void {
    this.texture = texture.source;
    if (normal) this.normal = normal.texture.source;
    const { positions, uvs, indices } = shape;
    const count = positions.length / 2;
    this.grow(this.vertexCount + count, this.indexCount + indices.length);
    const picture = this.repeats ? Matrix.IDENTITY : texture.textureMatrix.mapCoord;
    const map = this.repeats ? undefined : normal?.texture.textureMatrix.mapCoord;
    // Match RunQuads' affine basis. Differencing interpolated world positions loses precision
    // at rotated mask edges. Meshes still need the basis of each deformed triangle.
    const quad = normal && shape === spriteShape ? (texture.trim ?? texture.orig) : undefined;
    const width = quad?.width ?? 0;
    const height = quad?.height ?? 0;
    const { data, vertexCount: first } = this;
    for (let i = 0, at = first * STRIDE; i < count; i++, at += STRIDE) {
      const x = positions[2 * i] as number;
      const y = positions[2 * i + 1] as number;
      const u = uvs[2 * i] as number;
      const v = uvs[2 * i + 1] as number;
      data[at] = a * x + c * y + tx;
      data[at + 1] = b * x + d * y + ty;
      data[at + 2] = picture.a * u + picture.c * v + picture.tx;
      data[at + 3] = picture.b * u + picture.d * v + picture.ty;
      data[at + 4] = map ? map.a * u + map.c * v + map.tx : 0;
      data[at + 5] = map ? map.b * u + map.d * v + map.ty : 0;
      data[at + 6] = normal ? 1 : 0;
      data[at + 7] = normal?.strength ?? 0;
      data[at + 8] = normal?.specular ?? 0;
      data[at + 9] = alpha;
      data[at + 10] = a * width;
      data[at + 11] = b * width;
      data[at + 12] = c * height;
      data[at + 13] = d * height;
    }
    for (let i = 0; i < indices.length; i++) {
      this.indices[this.indexCount + i] = first + (indices[i] as number);
    }
    this.vertexCount += count;
    this.indexCount += indices.length;
  }

  end(): void {
    uploadGeometry(this.vertices, this.data, this.vertexCount * STRIDE);
    uploadGeometry(this.triangles, this.indices, this.indexCount);
    setTexture(this.shader, "uTexture", this.texture ?? Texture.EMPTY.source);
    setTexture(this.shader, "uNormalMap", this.normal ?? Texture.EMPTY.source);
  }

  destroy(): void {
    const { geometry } = this.mesh;
    this.mesh.destroy();
    geometry.destroy(true);
    this.shader.destroy();
  }

  private grow(vertices: number, indices: number): void {
    if (vertices * STRIDE > this.data.length) {
      const { data } = this;
      this.data = new Float32Array(vertices * STRIDE * 2);
      this.data.set(data);
    }
    if (indices > this.indices.length) {
      const old = this.indices;
      this.indices = new Uint32Array(indices * 2);
      this.indices.set(old);
    }
  }
}

/** Each view borrows the same objects from the start. Trim only after all views have drawn. */
class SurfacePool<T extends { destroy(): void }> {
  private readonly items: T[] = [];
  private peak = 0;
  private cursor = 0;

  constructor(private readonly create: () => T) {}

  beginFrame(): number {
    while (this.items.length > this.peak) this.items.pop()!.destroy();
    this.peak = 0;
    return this.items.length;
  }

  beginView(): void {
    this.cursor = 0;
  }

  take(index = this.cursor++): T {
    this.peak = Math.max(this.peak, index + 1);
    return (this.items[index] ??= this.create());
  }

  destroy(): void {
    for (const item of this.items) item.destroy();
    this.items.length = 0;
  }
}

const covers = (part: number): boolean =>
  part === Part.Sprite || (part >= Part.Skin && part < Part.Instances) || part >= Part.Tiles;

/**
 * Draws which way surfaces face into a texture: sprites, nine-slices, tilings and skins with a `SpriteNormal`, and tiles
 * whose tile set has a normal map. Those without one are drawn flat where they can cover others.
 */
export class NormalPass {
  private readonly root = new Container({ sortableChildren: true });
  private readonly runs = new SurfacePool(() => new Run(false));
  private readonly repeated = new SurfacePool(() => new Run(true));
  private readonly materials = new Map<ShaderDef, SurfacePool<Run>>();
  private readonly sprites = new SurfacePool(() => new SurfaceSprite());
  private readonly fades = new SurfacePool(() => new FadingGroup());
  private readonly pools = [this.runs, this.repeated, this.sprites, this.fades];
  private readonly activeMaterials: Run[] = [];
  private readonly mapped;
  private readonly visualMapped;
  private readonly normalOf: (e: EntityId, presentation: boolean) => Normal | undefined;
  private readonly shown = new Set<Container>();
  private readonly activeRuns: Run[] = [];

  constructor(
    app: App,
    textureOf: (handle: number) => Texture | undefined,
    private readonly drawList: DrawList,
    private readonly intersects?: (node: Container) => boolean,
  ) {
    const game = app.components.has(SpriteNormal.name) ? app.world : undefined;
    const visual = app.hasPresentation ? app.presentation : undefined;
    this.mapped = game?.query(SpriteNormal);
    this.visualMapped = visual?.query(SpriteNormal);
    const surface = { texture: Texture.EMPTY, strength: 0, specular: 0 };
    this.normalOf = (e, presentation) => {
      const world = presentation ? visual : game;
      if (!world || !world.isAlive(e) || !world.has(e, SpriteNormal)) return undefined;
      const { texture: handle, strength, specular } = world.get(e, SpriteNormal);
      const texture = textureOf(handle);
      if (!texture) return undefined;
      surface.texture = texture;
      surface.strength = strength;
      surface.specular = specular;
      return surface;
    };
  }

  private visible(node: Container, part: number): boolean {
    return (
      covers(part) &&
      node.visible &&
      node.renderable &&
      node.alpha > 0 &&
      (!this.intersects || this.intersects(node))
    );
  }

  /** Keep the maximum concurrent runs seen across the previous frame's views. */
  beginFrame(): void {
    this.shown.clear();
    this.activeRuns.length = 0;
    for (const pool of this.pools) pool.beginFrame();
    for (const [def, pool] of this.materials) {
      if (!pool.beginFrame()) this.materials.delete(def);
    }
    this.activeMaterials.length = 0;
  }

  private materialRun(def: ShaderDef, warmup = false): Run {
    let pool = this.materials.get(def);
    if (!pool) this.materials.set(def, (pool = new SurfacePool(() => new Run(true, def))));
    return warmup ? pool.take(0) : pool.take();
  }

  warmup(def: ShaderDef, target: Texture): Drawable {
    const run = this.materialRun(def, true);
    const { geometry, state } = run.mesh;
    return { geometry, shader: run.shader, state, target };
  }

  /** Whether any sprite has a normal map. */
  get used(): boolean {
    return !!this.mapped?.count() || !!this.visualMapped?.count();
  }

  /** Pure read-only check whether any drawn object in `layers` carries a normal map. */
  hasNormals(layers: readonly number[]): boolean {
    const mapped = this.used;
    for (const layer of layers) {
      const drawn = this.drawList.drawnIn(layer);
      const { nodes, entities, parts, presentation } = drawn;
      for (const i of drawn.indices()) {
        const node = nodes[i]!;
        const own = ownSurfaces.get(node);
        if (own ? !own.mapped : !mapped || !this.normalOf(entities[i]!, presentation[i]!)) continue;
        if (this.visible(node, parts[i]!)) return true;
      }
    }
    return false;
  }

  /** Gets ready to `draw` these layers in this view. Returns whether anything they show has a normal map. */
  prepare(layers: readonly number[]): boolean {
    const shown = this.collect(layers);
    if (shown.size === 0) return false;
    for (const child of this.root.children) {
      child.visible = shown.has(child);
      if (child.visible && child instanceof FadingGroup) {
        for (const member of child.children) member.visible = shown.has(member);
      }
    }
    return true;
  }

  draw(renderer: Renderer, target: Texture, transform: Matrix): void {
    for (const run of this.activeMaterials) run.bindGlobals(renderer);
    renderer.render({
      container: this.root,
      target,
      transform,
      clear: true,
      clearColor: [0.5, 0.5, 0, 1],
    });
  }

  dispose(): void {
    for (const pool of this.pools) pool.destroy();
    for (const pool of this.materials.values()) pool.destroy();
    this.root.destroy();
  }

  /** In this view: where things are depends on it, see `DrawList.beforeView`. */
  private collect(layers: readonly number[]): Set<Container> {
    const { shown, activeRuns: runs } = this;
    shown.clear();
    runs.length = 0;
    for (const pool of this.pools) pool.beginView();
    for (const pool of this.materials.values()) pool.beginView();
    this.activeMaterials.length = 0;
    let previousGroup: FadingGroup | undefined;
    let parent: Container = this.root;
    let run: Run | undefined;
    const add = (picture: Container) => {
      picture.zIndex = shown.size;
      shown.add(picture);
      if (picture.parent !== parent) parent.addChild(picture);
    };
    for (const layer of layers) {
      const drawn = this.drawList.drawnIn(layer);
      const { nodes, entities, parts, presentation } = drawn;
      for (const i of drawn.indices()) {
        const node = nodes[i]!;
        if (!this.visible(node, parts[i]!)) continue;
        const own = ownSurfaces.get(node);
        const normal = own ? undefined : this.normalOf(entities[i]!, presentation[i]!);
        // The buffer starts out flat.
        if (!shown.size && !own?.mapped && !normal) continue;
        const group = node.parent instanceof FadingGroup ? node.parent : undefined;
        if (group !== previousGroup) {
          run = undefined;
          parent = this.root;
          if (group) {
            const fade = this.fades.take();
            fade.use(group.opacity);
            add(fade);
            parent = fade;
          }
          previousGroup = group;
        }
        if (own) {
          const picture = own.picture();
          place(picture, node.localTransform);
          picture.alpha = node.alpha;
          add(picture);
          run = undefined;
          continue;
        }
        if ((node instanceof ShadedSprite || node instanceof PlainSprite) && node.def) {
          const sprite = this.sprites.take();
          sprite.use(node, normal?.texture ?? Texture.EMPTY);
          sprite.strength = normal?.strength ?? 0;
          sprite.specular = normal?.specular ?? 0;
          place(sprite, node.localTransform);
          sprite.alpha = node.alpha;
          add(sprite);
          run = undefined;
          continue;
        }
        if (!(node instanceof Sprite || node instanceof ColorMesh)) continue;
        const shape = shapeOf(node);
        const { texture } = node;
        if (node instanceof ColorMesh && node.customShaderDef) {
          const material = this.materialRun(node.customShaderDef);
          material.begin();
          material.material(node, normal);
          material.add(shape, node.localTransform, texture, normal, node.alpha);
          material.end();
          this.activeMaterials.push(material);
          add(material.mesh);
          run = undefined;
          continue;
        }
        const wraps = repeats(node) ? node : undefined;
        if (wraps || !run?.takes(texture, normal)) {
          run = wraps ? this.repeated.take() : this.runs.take();
          runs.push(run);
          run.begin();
          add(run.mesh);
        }
        if (wraps) run.repeat(texture, normal, wraps.wrapX, wraps.wrapY);
        run.add(shape, node.localTransform, texture, normal, node.alpha);
      }
    }
    for (const used of runs) used.end();
    return shown;
  }
}
