import type { EntityId, World } from "@takten/ecs";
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
import { Part, place, type DrawList, type DrawnNode } from "./drawList";
import { FadingGroup } from "./groupFade";
import { SURFACE_VERTEX, surfaceFragment } from "./lightShaders";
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

/** x, y, uv of the picture, uv of the normal map, and four numbers of the surface. */
const STRIDE = 10;
const QUAD = new Uint32Array([0, 1, 2, 0, 2, 3]);
const corners = new Float32Array(8);
const shares = new Float32Array(8);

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

/** What is drawn of a node. Undefined: nothing, and it covers nothing. */
function shapeOf({ node }: DrawnNode): (Shape & { readonly texture: Texture }) | undefined {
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
    for (let i = 0; i < 8; i += 2) {
      shares[i] = (corners[i] as number) / width + anchor.x;
      shares[i + 1] = (corners[i + 1] as number) / height + anchor.y;
    }
    return { texture, positions: corners, uvs: shares, indices: QUAD };
  }
  if (!(node instanceof ColorMesh)) return undefined;
  const { positions, uvs, indices } = node.geometry;
  return { texture: node.texture, positions, uvs, indices };
}

const repeats = (node: Container): node is ColorMesh =>
  node instanceof ColorMesh && (node.wrapX !== 0 || node.wrapY !== 0);

const repeatedUniforms = () => ({
  uTextureMatrix: { value: new Matrix(), type: "mat3x3<f32>" as const },
  uTextureLimits: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uNormalMatrix: { value: new Matrix(), type: "mat3x3<f32>" as const },
  uNormalLimits: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uWrap: { value: new Float32Array(2), type: "vec2<f32>" as const },
});

/** Neighbours in the draw order that read the same two images, or one picture that repeats: one draw call. */
class Run {
  readonly mesh: Mesh<Geometry, Shader>;
  private readonly repeated = new UniformGroup(repeatedUniforms(), { ubo: true });
  private readonly shader: Shader;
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
  private data = new Float32Array(64 * STRIDE);
  private indices = new Uint32Array(96);
  private vertexCount = 0;
  private indexCount = 0;
  private texture: TextureSource | undefined;
  private normal: TextureSource | undefined;

  constructor(private readonly repeats: boolean) {
    this.shader = new Shader({
      ...programs(
        repeats ? "surfaces-repeated" : "surfaces",
        { vertex: SURFACE_VERTEX, fragment: surfaceFragment(repeats) },
        (code) => code.surfaceWgsl(repeats ? repeatedUniforms() : undefined),
      ),
      resources: {
        ...textureResources("uTexture", Texture.EMPTY.source),
        ...textureResources("uNormalMap", Texture.EMPTY.source),
        ...(repeats && { repeated: this.repeated }),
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

  /** What has no normal map goes with any. */
  takes(texture: Texture, normal: Normal | undefined): boolean {
    if (this.repeats || this.texture !== texture.source) return false;
    return !normal || !this.normal || this.normal === normal.texture.source;
  }

  add(
    { positions, uvs, indices }: Shape,
    { a, b, c, d, tx, ty }: Matrix,
    texture: Texture,
    normal: Normal | undefined,
    alpha: number,
  ): void {
    this.texture = texture.source;
    if (normal) this.normal = normal.texture.source;
    const count = positions.length / 2;
    this.grow(this.vertexCount + count, this.indexCount + indices.length);
    const picture = this.repeats ? Matrix.IDENTITY : texture.textureMatrix.mapCoord;
    const map = this.repeats ? undefined : normal?.texture.textureMatrix.mapCoord;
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
    }
    for (let i = 0; i < indices.length; i++) {
      this.indices[this.indexCount + i] = first + (indices[i] as number);
    }
    this.vertexCount += count;
    this.indexCount += indices.length;
  }

  end(): void {
    this.vertices.data = this.data.subarray(0, this.vertexCount * STRIDE);
    this.triangles.data = this.indices.subarray(0, this.indexCount);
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

const covers = (part: number): boolean =>
  part === Part.Sprite || (part >= Part.Skin && part < Part.Instances) || part >= Part.Tiles;

/**
 * Draws which way surfaces face into a texture: sprites, nine-slices, tilings and skins with a `SpriteNormal`, and tiles
 * whose tile set has a normal map. Those without one are drawn flat where they can cover others.
 */
export class NormalPass {
  private readonly root = new Container({ sortableChildren: true });
  private readonly runs: Run[] = [];
  /** One for each picture that repeats. */
  private readonly repeated: Run[] = [];
  private readonly mapped;
  private readonly normalOf: (e: EntityId) => Normal | undefined;
  private readonly hasMappedNode: (node: Container, owner: EntityId, part: number) => boolean;

  constructor(
    world: World,
    textureOf: (handle: number) => Texture | undefined,
    private readonly drawList: DrawList,
  ) {
    this.mapped = world.query(SpriteNormal);
    this.normalOf = (e) => {
      if (!world.isAlive(e) || !world.has(e, SpriteNormal)) return undefined;
      const { texture: handle, strength, specular } = world.get(e, SpriteNormal);
      const texture = textureOf(handle);
      return texture && { texture, strength, specular };
    };
    this.hasMappedNode = (node, owner, part) =>
      node.visible &&
      covers(part) &&
      (ownSurfaces.get(node)?.mapped === true ||
        (this.mapped.count() > 0 && this.normalOf(owner) !== undefined));
  }

  /** Whether any sprite has a normal map. */
  get used(): boolean {
    return this.mapped.count() > 0;
  }

  /** Pure read-only check whether any drawn object in `layers` carries a normal map. */
  hasNormals(layers: readonly number[]): boolean {
    for (let i = 0; i < layers.length; i++) {
      if (this.drawList.anyDrawn(layers[i]!, this.hasMappedNode)) return true;
    }
    return false;
  }

  /** Gets ready to `draw` these layers in this view. Returns whether anything they show has a normal map. */
  prepare(layers: readonly number[]): boolean {
    if (!this.hasNormals(layers)) return false;
    const shown = this.collect(layers);
    if (shown.size === 0) return false;
    for (const child of this.root.children) child.visible = shown.has(child);
    return true;
  }

  draw(renderer: Renderer, target: Texture, transform: Matrix): void {
    renderer.render({
      container: this.root,
      target,
      transform,
      clear: true,
      clearColor: [0.5, 0.5, 0, 1],
    });
  }

  dispose(): void {
    for (const run of [...this.runs, ...this.repeated]) run.destroy();
    this.root.destroy();
  }

  /** In this view: where things are depends on it, see `DrawList.beforeView`. */
  private collect(layers: readonly number[]): Set<Container> {
    const shown = new Set<Container>();
    const runs: Run[] = [];
    let repeated = 0;
    let run: Run | undefined;
    const add = (picture: Container) => {
      picture.zIndex = shown.size;
      shown.add(picture);
      if (picture.parent !== this.root) this.root.addChild(picture);
    };
    for (const drawn of layers.flatMap((l) => this.drawList.drawnIn(l))) {
      const { node, owner, part } = drawn;
      if (!node.visible || !covers(part)) continue;
      const fade = node.parent instanceof FadingGroup ? node.parent.opacity : 1;
      const own = ownSurfaces.get(node);
      if (own) {
        // The buffer starts out flat.
        if (shown.size === 0 && !own.mapped) continue;
        const picture = own.picture();
        place(picture, node.localTransform);
        picture.alpha = node.alpha * fade;
        add(picture);
        run = undefined;
        continue;
      }
      const normal = this.normalOf(owner);
      if (shown.size === 0 && !normal) continue;
      const shape = shapeOf(drawn);
      if (!shape) continue;
      const { texture } = shape;
      const wraps = repeats(node) ? node : undefined;
      if (wraps || !run?.takes(texture, normal)) {
        run = wraps
          ? (this.repeated[repeated] ??= new Run(true))
          : (this.runs[runs.length - repeated] ??= new Run(false));
        if (wraps) repeated++;
        runs.push(run);
        run.begin();
        add(run.mesh);
      }
      if (wraps) run.repeat(texture, normal, wraps.wrapX, wraps.wrapY);
      run.add(shape, node.localTransform, texture, normal, node.alpha * fade);
    }
    for (const used of runs) used.end();
    return shown;
  }
}
