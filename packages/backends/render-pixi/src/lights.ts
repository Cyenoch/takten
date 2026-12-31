import type { App } from "@takten/core";
import {
  Lighting,
  LIGHT_STRIDE,
  LightBlend,
  PointLight2D,
  MAX_LIGHT,
  type LightBatch,
  type LightGroup,
} from "@takten/light2d";
import {
  qualityRenderProfile,
  type Layers,
  type ShaderDef,
  type QualityTier,
  type View2D,
} from "@takten/render";
import {
  BufferImageSource,
  Container,
  Matrix,
  Rectangle,
  Sprite,
  State,
  Texture,
  UniformGroup,
  type BLEND_MODES,
  type Renderer,
} from "pixi.js";

import { LIGHT_BLEND } from "./blend";
import { boundsOf } from "./bounds";
import type { Drawable } from "./device";
import type { DrawList } from "./drawList";
import { InstancedQuads, pooled } from "./instances";
import { COMPOSITE_FRAGMENT, LIGHT_VERTEX, lightFragment } from "./lightShaders";
import { NormalPass } from "./normals";
import { FullscreenPass } from "./pass";
import type { TargetPool } from "./pool";
import { programs, setTexture, textureResources } from "./programs";

/** Size of the light buffer relative to the physical pixels of the view. */
const BUFFER_SCALE: Record<QualityTier, number> = { low: 0.25, medium: 0.5, high: 0.5 };
/**
 * The same where something has a normal map, also for the buffer of the normals. Light from behind shows around things
 * below 1; at a quarter round outlines look blocky. Exported for the device page, which times other sizes.
 */
export const NORMAL_SCALE: Record<QualityTier, number> = { low: 0.5, medium: 0.5, high: 1 };

const LAYOUT = { aCentre: 4, aColor: 4, aCone: 4, aShadow: 4, aDistance: 1 } as const;

const BLENDS: Readonly<Record<number, BLEND_MODES>> = {
  [LightBlend.Add]: "add",
  [LightBlend.Subtract]: "subtract",
  [LightBlend.Mix]: "normal",
};

const lightUniforms = () => ({
  uCookieFrame: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uCookieOn: { value: 0, type: "f32" as const },
  uMix: { value: 0, type: "f32" as const },
  uBufferSize: { value: new Float32Array(2), type: "vec2<f32>" as const },
});

interface LightQuads {
  readonly quads: InstancedQuads;
  readonly mesh: Container;
  readonly uniforms: {
    uCookieFrame: Float32Array;
    uCookieOn: number;
    uMix: number;
    uBufferSize: Float32Array;
  };
}

export interface LightBufferInfo {
  width: number;
  height: number;
  useNormals: boolean;
  lightFormat: "rgba8unorm" | "rgba16float";
}

/** Draws the lights of one layer group into a small buffer and multiplies a picture with it. */
export class LightRenderer {
  private readonly lighting: Lighting;
  private readonly normals: NormalPass;
  private readonly root = new Container();
  /** By tier and whether normals are read, since both are compiled into the shader. */
  private readonly pools = new Map<string, LightQuads[]>();
  private readonly composite = new FullscreenPass(
    { gl: COMPOSITE_FRAGMENT, wgsl: (code) => code.COMPOSITE_WGSL },
    { uDither: { value: 0, type: "f32" }, uLimit: { value: 1, type: "f32" } },
    ["uLight"],
    LIGHT_BLEND,
  );
  private readonly matrix = new Matrix();
  private readonly projection = new Matrix();
  private readonly receiverBounds = new Rectangle();
  private readonly viewport = new Rectangle();
  private readonly clearRgba: [number, number, number, number] = [0, 0, 0, 1];
  private shadowMap: BufferImageSource | undefined;
  private shadowAtlas: Lighting["atlas"] | undefined;

  constructor(
    app: App,
    layers: Layers,
    private readonly textureOf: (handle: number) => Texture | undefined,
    private readonly targets: TargetPool,
    private readonly halfFloat: () => boolean,
    private readonly drawList: DrawList,
  ) {
    const presentation = !app.components.has(PointLight2D.name);
    this.lighting = new Lighting(
      presentation ? app.presentation : app.world,
      layers,
      "low",
      (entity) => drawList.isEntityVisible(entity, presentation),
    );
    this.normals = new NormalPass(app, textureOf, drawList, this.intersects);
  }

  /** Test the actual footprint after parallax and snapping, inside the conservative draw margin. */
  private readonly intersects = (node: Container): boolean => {
    const { matrix, receiverBounds, viewport } = this;
    if (node instanceof Sprite) {
      const { minX, minY, maxX, maxY } = node.visualBounds;
      receiverBounds.set(minX, minY, maxX - minX, maxY - minY);
    } else {
      const box = boundsOf(node);
      if (!box) return false;
      receiverBounds.set(box.x, box.y, box.width, box.height);
    }
    matrix.copyFrom(this.projection).append(node.localTransform);
    return viewport.intersects(receiverBounds, matrix);
  };

  private hasReceiver(layer: number): boolean {
    const drawn = this.drawList.drawnIn(layer);
    for (const i of drawn.indices()) {
      const node = drawn.nodes[i]!;
      if (node.visible && node.renderable && node.alpha > 0 && this.intersects(node)) return true;
    }
    return false;
  }

  update(alpha: number, tier: QualityTier): void {
    this.normals.beginFrame();
    this.lighting.update(alpha, tier);
  }

  /** Call it before drawing the view: uploads to textures end what is being sent to the GPU. */
  forView(
    view: View2D,
    shownLayers: readonly number[],
    litBackground: boolean,
  ): LightGroup[] | undefined {
    // Only a nonzero, visible background can change under multiplicative light.
    // The draw list is shared by all cameras. A layer may only have receivers in a different view.
    const { a, b, c, d, tx, ty } = view.matrix;
    const { x, y, width, height } = view.viewport;
    this.viewport.set(x, y, width, height);
    this.projection.set(a, b, c, d, tx, ty);
    let receivers = 0;
    for (const layer of shownLayers) {
      if (layer < 32 && ((litBackground && layer === shownLayers[0]) || this.hasReceiver(layer)))
        receivers |= 1 << layer;
    }
    const groups = this.lighting.forView(view, receivers);
    if (groups) this.uploadShadows();
    return groups;
  }

  /** Computes buffer dimensions and normal usage for a `LightGroup` without allocating. */
  measureGroup(
    group: LightGroup,
    layers: readonly number[],
    view: { readonly width: number; readonly height: number; readonly pixelRatio: number },
    tier: QualityTier,
    out: LightBufferInfo,
  ): void {
    const lit = group.batches.length > 0;
    const useNormals = lit && this.normals.hasNormals(layers);
    const scale = (useNormals ? NORMAL_SCALE : BUFFER_SCALE)[tier] * view.pixelRatio;
    out.width = Math.max(1, Math.ceil(view.width * scale));
    out.height = Math.max(1, Math.ceil(view.height * scale));
    out.useNormals = useNormals;
    out.lightFormat = qualityRenderProfile(tier, this.halfFloat()).lightFormat;
  }

  drawNormals(
    renderer: Renderer,
    layers: readonly number[],
    normalTarget: Texture,
    transform: Matrix,
    width: number,
    height: number,
    viewWidth: number,
    viewHeight: number,
  ): boolean {
    if (!this.normals.prepare(layers)) return false;
    const toBuffer = this.matrix.copyFrom(transform).scale(width / viewWidth, height / viewHeight);
    this.normals.draw(renderer, normalTarget, toBuffer);
    return true;
  }

  drawLights(
    renderer: Renderer,
    group: LightGroup,
    lightTarget: Texture,
    normalTarget: Texture | undefined,
    transform: Matrix,
    width: number,
    height: number,
    viewWidth: number,
    viewHeight: number,
    tier: QualityTier,
  ): void {
    const toBuffer = this.matrix.copyFrom(transform).scale(width / viewWidth, height / viewHeight);
    this.prepare(group.batches, tier, normalTarget, width, height);
    this.clearRgba[0] = group.ambient[0] / MAX_LIGHT;
    this.clearRgba[1] = group.ambient[1] / MAX_LIGHT;
    this.clearRgba[2] = group.ambient[2] / MAX_LIGHT;
    renderer.render({
      container: this.root,
      target: lightTarget,
      transform: toBuffer,
      clear: true,
      clearColor: this.clearRgba,
    });
    this.release(tier, normalTarget !== undefined);
  }

  compositeLights(
    renderer: Renderer,
    group: LightGroup,
    lightTarget: Texture,
    picture: Texture,
    tier: QualityTier,
  ): void {
    this.composite.uniforms.uDither = qualityRenderProfile(tier, this.halfFloat()).dither
      ? 1 / 255
      : 0;
    this.composite.uniforms.uLimit = group.limit;
    this.composite.draw(renderer, { uLight: lightTarget.source }, picture);
  }

  /**
   * Multiplies `picture` with the light of the group. `transform` goes from the world to the view's logical pixels,
   * of which there are `width` x `height`.
   */
  apply(
    renderer: Renderer,
    group: LightGroup,
    picture: Texture,
    transform: Matrix,
    view: { readonly width: number; readonly height: number; readonly pixelRatio: number },
    tier: QualityTier,
  ): void {
    const lit = group.batches.length > 0;
    const useNormals = lit && this.normals.prepare(group.layers);
    const scale = (useNormals ? NORMAL_SCALE : BUFFER_SCALE)[tier] * view.pixelRatio;
    const width = Math.max(1, Math.ceil(view.width * scale));
    const height = Math.max(1, Math.ceil(view.height * scale));
    const toBuffer = this.matrix
      .copyFrom(transform)
      .scale(width / view.width, height / view.height);
    const buffer = this.buffer(width, height, tier);
    let normals: Texture | undefined;
    if (useNormals) {
      normals = this.targets.get("normal", { width, height });
      this.normals.draw(renderer, normals, toBuffer);
    }
    this.drawLights(
      renderer,
      group,
      buffer,
      normals,
      transform,
      width,
      height,
      view.width,
      view.height,
      tier,
    );
    this.compositeLights(renderer, group, buffer, picture, tier);
  }

  normalTarget(): Texture | undefined {
    return this.normals.used ? this.targets.get("normal", { width: 1, height: 1 }) : undefined;
  }

  materialDrawable(def: ShaderDef, target: Texture): Drawable {
    return this.normals.warmup(def, target);
  }

  /** What lights draw with, and their light on `picture`. */
  drawables(tier: QualityTier, picture: Texture): Drawable[] {
    const buffer = this.buffer(1, 1, tier);
    const state = State.for2d();
    state.blendMode = "add";
    const lights = [false, ...(this.normals.used ? [true] : [])].map((normals) => {
      const [{ quads }] = this.pool(tier, normals, 1) as [LightQuads];
      const { mesh, shader } = quads;
      return { geometry: mesh.geometry, shader, state, target: buffer };
    });
    return [...lights, this.composite.into(picture)];
  }

  dispose(): void {
    for (const pool of this.pools.values()) for (const { quads } of pool) quads.destroy();
    this.root.destroy();
    this.composite.destroy();
    this.normals.dispose();
    this.shadowMap?.destroy();
  }

  private buffer(width: number, height: number, tier: QualityTier): Texture {
    const format = qualityRenderProfile(tier, this.halfFloat()).lightFormat;
    return this.targets.get("light", { width, height, format });
  }

  /** The first `count` are visible. */
  private pool(tier: QualityTier, normals: boolean, count: number): readonly LightQuads[] {
    const key = `${tier}:${normals}`;
    let pool = this.pools.get(key);
    if (!pool) this.pools.set(key, (pool = []));
    pooled(pool, this.root, count, () => this.create(tier, normals));
    return pool;
  }

  private prepare(
    batches: readonly LightBatch[],
    tier: QualityTier,
    normals: Texture | undefined,
    width: number,
    height: number,
  ): void {
    for (const pool of this.pools.values()) for (const { mesh } of pool) mesh.visible = false;
    const pool = this.pool(tier, normals !== undefined, batches.length);
    batches.forEach((batch, i) => {
      const { quads, uniforms } = pool[i] as LightQuads;
      quads.set(batch.data, batch.count, BLENDS[batch.blend] as BLEND_MODES);
      const cookie = batch.texture === 0 ? undefined : this.textureOf(batch.texture);
      uniforms.uCookieOn = cookie ? 1 : 0;
      if (cookie) {
        const { x0, y0, x2, y2 } = cookie.uvs;
        uniforms.uCookieFrame[0] = x0;
        uniforms.uCookieFrame[1] = y0;
        uniforms.uCookieFrame[2] = x2 - x0;
        uniforms.uCookieFrame[3] = y2 - y0;
      }
      uniforms.uMix = batch.blend === LightBlend.Mix ? 1 : 0;
      uniforms.uBufferSize[0] = width;
      uniforms.uBufferSize[1] = height;
      setTexture(quads.shader, "uCookie", (cookie ?? Texture.EMPTY).source);
      quads.shader.resources["uShadowMap"] = this.shadowMap as BufferImageSource;
      if (normals) setTexture(quads.shader, "uNormals", normals.source);
    });
  }

  private release(tier: QualityTier, normals: boolean): void {
    if (!normals) return;
    for (const { quads } of this.pools.get(`${tier}:true`) ?? []) {
      setTexture(quads.shader, "uNormals", Texture.EMPTY.source);
    }
  }

  private create(tier: QualityTier, normals: boolean): LightQuads {
    const group = new UniformGroup(lightUniforms(), { ubo: true });
    const quads = new InstancedQuads(
      programs(
        `lights-${tier}${normals ? "-normals" : ""}`,
        { vertex: LIGHT_VERTEX, fragment: lightFragment(tier, normals) },
        (code) => code.lightWgsl(tier, normals, lightUniforms()),
        ["uShadowMap"],
      ),
      LAYOUT,
      {
        lightValues: group,
        // Before the first light there is none, and then the shader is only compiled.
        uShadowMap: this.shadowMap ?? Texture.EMPTY.source,
        ...textureResources("uCookie", Texture.EMPTY.source),
        ...(normals && textureResources("uNormals", Texture.EMPTY.source)),
      },
    );
    return { quads, mesh: quads.mesh, uniforms: group.uniforms };
  }

  private uploadShadows(): void {
    const { atlas } = this.lighting;
    if (this.shadowAtlas !== atlas) {
      const old = this.shadowMap;
      this.shadowAtlas = atlas;
      this.shadowMap = new BufferImageSource({
        resource: atlas.data,
        width: atlas.bins,
        height: atlas.rows,
        format: "r32float",
        scaleMode: "nearest",
        alphaMode: "no-premultiply-alpha",
      });
      for (const pool of this.pools.values()) {
        for (const { quads } of pool) quads.shader.resources["uShadowMap"] = this.shadowMap;
      }
      old?.destroy();
    } else if (atlas.dirtyTo > atlas.dirtyFrom) {
      this.shadowMap?.update(atlas.dirtyFrom * atlas.bins, atlas.dirtyTo * atlas.bins);
    }
    atlas.uploaded();
  }
}

// The instance layout and the numbers the contract writes have to agree.
const layoutSize = Object.values(LAYOUT).reduce<number>((sum, size) => sum + size, 0);
if (layoutSize !== LIGHT_STRIDE) {
  throw new Error(
    `[render-pixi] lights have ${LIGHT_STRIDE} numbers, the shader reads ${layoutSize}`,
  );
}
