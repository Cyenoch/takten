import { Assets } from "@takten/assets";
import type { Plugin } from "@takten/core";
import { logger } from "@takten/log";
import { NULL_ENTITY } from "@takten/ecs";
import { mat2d, multiplyColors, WHITE } from "@takten/math";
import {
  particleLook,
  Particles,
  type EffectView,
  type ParticleLook,
  type ParticleView,
  type ParticleMaterial,
} from "@takten/particles";
import { Render, TextureWrap, shaderParamSize, type Layers } from "@takten/render";
import {
  MeshGeometry,
  Texture,
  type BLEND_MODES,
  type Container,
  type TextureSource,
} from "pixi.js";

import { PixiRender, type PixiSync, type PixiSyncContext } from "./backend";
import { BLENDS } from "./blend";
import { ColorMesh } from "./batchNodes";
import { aroundVertices, measureWith } from "./bounds";
import { activeDiagnostic, type DiagnosticSession } from "./diagnostics";
import { Part, spriteReach } from "./drawList";
import { createLookOf, NodeMap, pixelsPerUnit } from "./drawn";
import { MeshNode, type CustomShader } from "./meshNode";
import { isBatchedSpriteShader } from "./customUniforms";
import { globalUboOf } from "./globalUbo";
import { spriteQuad } from "./materials";
import { ShadedSprite } from "./shadedSprites";
import { OutlineNode } from "./outlines";

const fullSourceTextures = new WeakMap<TextureSource, Texture>();
const IDENTITY = mat2d.identity();

/** Full-source unframed wrapper so Pixi `BatchableMesh` skips `multiplyUvs` on pre-transformed particle UVs. */
function fullSourceTexture(source: TextureSource): Texture {
  let tex = fullSourceTextures.get(source);
  if (!tex) {
    tex = new Texture({ source });
    fullSourceTextures.set(source, tex);
  }
  return tex;
}

/**
 * Particles as quads in one mesh, which the engine's batcher joins with the meshes and sprites drawn next to it: the
 * particles of one view, or of every burst that looks alike. Room grows in powers of two and unused quads have no area:
 * a mesh whose size changes makes Pixi rebuild the whole layer.
 */
class ParticleNode {
  private readonly geometry = new MeshGeometry({
    positions: new Float32Array(0),
    uvs: new Float32Array(0),
    indices: new Uint32Array(0),
  });
  readonly mesh = new ColorMesh({ geometry: this.geometry });
  seenAt = 0;
  /** A circle around the particles, in their units. */
  readonly circle = { x: 0, y: 0, radius: 0 };
  /** What the bursts that share this node have in common; used for adjacent runs. */
  layer = 0;
  zIndex = 0;
  blend: BLEND_MODES = "normal";
  source: TextureSource | undefined;
  private count = 0;
  private colors = new Uint32Array(0);
  private room = 0;
  private left = 0;
  private top = 0;
  private right = 0;
  private bottom = 0;
  private ink: OutlineNode | undefined;
  private readonly inkVertices = { vertices: 0, colors: this.colors, ink: 0 };

  constructor() {
    this.geometry.batchMode = "batch";
    // Pixi would count the unused quads.
    measureWith(this.mesh, () => aroundVertices(this.geometry.positions, 8 * this.count));
  }

  begin(): void {
    this.count = 0;
    this.left = this.top = Infinity;
    this.right = this.bottom = -Infinity;
  }

  /**
   * Adds the particles of `view`. With `world`, they go where `view.matrix` puts them and take its tint and alpha into
   * their colours, so that bursts with other places and colours can share the mesh; without, the mesh does that.
   */
  add(view: ParticleView, textures: readonly Texture[], look: ParticleLook, world: boolean): void {
    const start = this.count;
    if (start + view.count > this.room) this.grow(start + view.count);
    const { positions, uvs } = this.geometry;
    const { colors } = this;
    const { a, b, c, d, tx, ty } = view.matrix;
    const moved = world && !(a === 1 && b === 0 && c === 0 && d === 1 && tx === 0 && ty === 0);
    const tint = world ? ((view.tint << 8) | Math.round(255 * view.alpha)) >>> 0 : WHITE;
    for (let i = 0; i < view.count; i++) {
      particleLook(look, view, i);
      const texture = textures[look.frame] as Texture;
      const { orig, trim } = texture;
      // Like a sprite anchored in its middle, with the transparent border an atlas cut off left out.
      const x0 = (trim ? trim.x : 0) - orig.width / 2;
      const y0 = (trim ? trim.y : 0) - orig.height / 2;
      const { x, y, scaleX, scaleY } = look;
      const l = x0 * scaleX;
      const r = (x0 + (trim ? trim.width : orig.width)) * scaleX;
      const tp = y0 * scaleY;
      const bt = (y0 + (trim ? trim.height : orig.height)) * scaleY;
      const cos = Math.cos(look.rotation);
      const sin = Math.sin(look.rotation);
      const at = 8 * (start + i);
      positions[at] = x + l * cos - tp * sin;
      positions[at + 1] = y + l * sin + tp * cos;
      positions[at + 2] = x + r * cos - tp * sin;
      positions[at + 3] = y + r * sin + tp * cos;
      positions[at + 4] = x + r * cos - bt * sin;
      positions[at + 5] = y + r * sin + bt * cos;
      positions[at + 6] = x + l * cos - bt * sin;
      positions[at + 7] = y + l * sin + bt * cos;
      for (let k = at; k < at + 8; k += 2) {
        if (moved) {
          const px = positions[k] as number;
          const py = positions[k + 1] as number;
          positions[k] = a * px + c * py + tx;
          positions[k + 1] = b * px + d * py + ty;
        }
        this.left = Math.min(this.left, positions[k] as number);
        this.right = Math.max(this.right, positions[k] as number);
        this.top = Math.min(this.top, positions[k + 1] as number);
        this.bottom = Math.max(this.bottom, positions[k + 1] as number);
      }
      const t = texture.uvs;
      uvs[at] = t.x0;
      uvs[at + 1] = t.y0;
      uvs[at + 2] = t.x1;
      uvs[at + 3] = t.y1;
      uvs[at + 4] = t.x2;
      uvs[at + 5] = t.y2;
      uvs[at + 6] = t.x3;
      uvs[at + 7] = t.y3;
      // Chrome is slower with `fill` for four numbers.
      const color = tint === WHITE ? look.color : multiplyColors(look.color, tint);
      const q = 4 * (start + i);
      colors[q] = color;
      colors[q + 1] = color;
      colors[q + 2] = color;
      colors[q + 3] = color;
    }
    this.count += view.count;
  }

  end(source: TextureSource): void {
    const { geometry, mesh, count } = this;
    geometry.positions.fill(0, 8 * count, 8 * this.room);
    this.circle.x = (this.left + this.right) / 2;
    this.circle.y = (this.top + this.bottom) / 2;
    this.circle.radius = Math.hypot(this.right - this.left, this.bottom - this.top) / 2;
    mesh.texture = fullSourceTexture(source);
    mesh.setVertexColors(this.colors);
    geometry.getBuffer("aUV").update();
    geometry.getBuffer("aPosition").update();
  }

  record(diagnostic: DiagnosticSession, layers: Layers, layer: number, culled: boolean): void {
    if (culled) diagnostic.culledParticles += this.count;
    else if (layers.defs[layer]?.space !== "screen")
      diagnostic.recordParticleMesh(this.mesh, layer, this.count);
  }

  outline(view: ParticleView, width: number, color: number): ColorMesh {
    const node = (this.ink ??= new OutlineNode());
    this.inkVertices.vertices = 4 * view.count;
    this.inkVertices.colors = this.colors;
    this.inkVertices.ink = color;
    node.update(this.geometry, this.mesh.texture, view.matrix, width, this.inkVertices);
    node.mesh.alpha = view.alpha;
    return node.mesh;
  }

  detach(): void {
    this.mesh.removeFromParent();
    this.detachInk();
  }

  detachInk(): void {
    this.ink?.mesh.removeFromParent();
  }

  destroy(): void {
    this.ink?.destroy();
    this.mesh.destroy();
    this.geometry.destroy(true);
  }

  /** Makes room for `count` quads, keeping the ones added this frame. */
  private grow(count: number): void {
    const room = 2 ** Math.ceil(Math.log2(count));
    const indices = new Uint32Array(6 * room);
    for (let i = 0; i < room; i++) {
      const v = 4 * i;
      indices[6 * i] = v;
      indices[6 * i + 1] = v + 1;
      indices[6 * i + 2] = v + 2;
      indices[6 * i + 3] = v;
      indices[6 * i + 4] = v + 2;
      indices[6 * i + 5] = v + 3;
    }
    const positions = new Float32Array(8 * room);
    const uvs = new Float32Array(8 * room);
    const colors = new Uint32Array(4 * room);
    positions.set(this.geometry.positions.subarray(0, 8 * this.count));
    uvs.set(this.geometry.uvs.subarray(0, 8 * this.count));
    colors.set(this.colors.subarray(0, 4 * this.count));
    this.geometry.positions = positions;
    this.geometry.uvs = uvs;
    this.geometry.indices = indices;
    this.colors = colors;
    this.room = room;
  }
}

export function createParticleSync(context: PixiSyncContext): PixiSync {
  const { app, drawList, renderer, textureOf, textureSize, shaderOf } = context;
  const lookOf = createLookOf(context);
  const shaded = new NodeMap(() => new ShadedSprite());
  const large = new NodeMap(() => new MeshNode());
  const transform = mat2d.identity();
  let quad = 0;
  const { world } = app;
  const assets = app.get(Assets);
  const particles = app.get(Particles);
  const render = app.get(Render);
  const log = logger("render-pixi");
  const missing = new Set<number>();
  const trails = new NodeMap<MeshNode, ParticleView>(() => new MeshNode());
  const lines = new WeakMap<ParticleView, number>();
  const handles = new WeakMap<
    EffectView["effect"],
    { readonly ids: readonly number[]; readonly textures: Texture[] }
  >();
  const white = [Texture.WHITE];
  const nodes = new Map<ParticleView, ParticleNode>();
  const pool: ParticleNode[] = [];
  const look: ParticleLook = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, color: 0, frame: 0 };
  const centre = { x: 0, y: 0 };
  let frame = 0;

  const texturesOf = ({ effect }: EffectView): readonly Texture[] | undefined => {
    if (effect.textureHandle === undefined && effect.textures.length === 0) return white;
    let list = handles.get(effect);
    if (!list) {
      const ids =
        effect.textureHandle === undefined
          ? effect.textures.map((path) => assets.byPath("texture", path))
          : [effect.textureHandle];
      list = { ids, textures: [] };
      handles.set(effect, list);
    }
    for (let i = 0; i < list.ids.length; i++) {
      const texture = textureOf(list.ids[i]!);
      if (!texture) {
        const handle = effect.textureHandle;
        if (handle !== undefined && !missing.has(handle) && !textureSize?.(handle)) {
          missing.add(handle);
          log.error("Particle runtime texture {handle} is missing or disposed", { handle });
        }
        return undefined;
      }
      list.textures[i] = texture;
    }
    return list.textures;
  };

  const nodeFor = (view: ParticleView): ParticleNode => {
    let node = nodes.get(view);
    if (!node) {
      node = pool.pop() ?? new ParticleNode();
      nodes.set(view, node);
    }
    node.seenAt = frame;
    return node;
  };

  // Runs are submitted in order. A later burst cannot jump back over a different sampler.
  let pending: ParticleNode | undefined;
  let tracking: { submitted: Set<object>; batch: object[] } | undefined;
  const flush = (diagnostic: DiagnosticSession | undefined) => {
    if (!pending) return;
    const node = pending;
    pending = undefined;
    node.end(node.source!);
    const { circle, mesh } = node;
    const culled = drawList.leaveOut(
      mesh,
      NULL_ENTITY,
      node.layer,
      IDENTITY,
      circle.x,
      circle.y,
      circle.radius,
    );
    if (diagnostic) node.record(diagnostic, render.layers, node.layer, culled);
    if (!culled) {
      mesh.tint = 0xffffff;
      mesh.alpha = 1;
      mesh.blendMode = node.blend;
      const submitted = drawList.show(
        mesh,
        NULL_ENTITY,
        node.layer,
        node.zIndex,
        IDENTITY,
        Part.Particles,
      );
      if (submitted && tracking)
        for (const source of tracking.batch) tracking.submitted.add(source);
    }
    if (tracking) tracking.batch.length = 0;
  };

  const batch = (
    view: ParticleView,
    textures: readonly Texture[],
    blend: BLEND_MODES,
    diagnostic: DiagnosticSession | undefined,
  ) => {
    const source = textures[0]!.source;
    if (
      !pending ||
      pending.layer !== view.layer ||
      pending.zIndex !== view.zIndex ||
      pending.blend !== blend ||
      pending.source !== source
    ) {
      flush(diagnostic);
      // The first view in a run owns its mesh across frames.
      pending = nodeFor(view);
      pending.layer = view.layer;
      pending.zIndex = view.zIndex;
      pending.blend = blend;
      pending.source = source;
      pending.begin();
    }
    pending.add(view, textures, look, true);
    tracking?.batch.push("program" in view ? view.program.rows : view);
  };

  const materialOf = (binding: ParticleMaterial, time: number): CustomShader | undefined => {
    const def = shaderOf(binding.shader);
    const map = binding.map === undefined ? Texture.EMPTY : textureOf(binding.map);
    if (!def || !map) return;
    return {
      def,
      map,
      time,
      params: binding.params,
      globalGroup: def.globals && globalUboOf(renderer())?.groupFor(def.globals),
    };
  };

  // The sprite pipe packs different per-row uniforms into one instanced draw, including
  // trimmed or rotated frames of the same atlas. Large uniforms take the sprite mesh path.
  const drawShaded = (
    view: EffectView,
    textures: readonly Texture[],
    custom: CustomShader,
    blend: BLEND_MODES,
    diagnostic: DiagnosticSession | undefined,
  ) => {
    const { entity, layer, zIndex, columns } = view;
    if (world.isAlive(entity)) lines.set(view, drawList.lineOf(entity));
    const line = lines.get(view);
    const batched = isBatchedSpriteShader(custom.def);
    const count = shaderParamSize(custom.def);
    const attributes = view.material?.attributes;
    const scratch = !batched && attributes?.length ? custom.params.slice() : custom.params;
    const report =
      diagnostic && render.layers.defs[layer]?.space !== "screen" ? diagnostic : undefined;
    const tint = ((view.tint << 8) | Math.round(255 * view.alpha)) >>> 0;
    for (let i = 0; i < view.count; i++, quad++) {
      particleLook(look, view, i);
      const texture = textures[look.frame]!;
      mat2d.fromTRS(transform, look.x, look.y, look.rotation, look.scaleX, look.scaleY);
      mat2d.multiply(transform, view.matrix, transform);
      const sprite = batched ? shaded.get(quad) : undefined;
      const mesh = batched ? undefined : large.get(quad);
      const node = sprite ?? mesh!.mesh;
      if (sprite) {
        sprite.texture = texture;
        sprite.anchor.set(0.5);
        sprite.shade(custom.def, custom.map);
        sprite.time = custom.time;
      }
      if (
        !drawList.show(
          node,
          entity,
          layer,
          zIndex,
          transform,
          Part.Particles,
          spriteReach(0.5, 0.5, texture),
          line,
        )
      ) {
        if (diagnostic) diagnostic.culledParticles++;
        continue;
      }
      const params = sprite?.params ?? scratch;
      if (sprite) {
        for (let j = 0; j < count; j++) params[j] = custom.params[j]!;
        params.fill(0, count);
      }
      if (attributes?.length) {
        const row = view.base + i;
        const age = columns.age[row]!;
        const life = columns.life[row]!;
        for (const { offset, field } of attributes)
          params[offset] = field === "age" ? age : field === "lifetime" ? life : age / life;
      }
      const color = multiplyColors(look.color, tint);
      if (sprite) {
        sprite.tint = color >>> 8;
        sprite.alpha = (color & 255) / 255;
        report?.recordParticleSprite(sprite, layer);
      } else if (mesh) {
        const { orig, trim } = texture;
        mesh.update(
          [
            orig.width,
            orig.height,
            trim?.x ?? 0,
            trim?.y ?? 0,
            trim?.width ?? orig.width,
            trim?.height ?? orig.height,
          ],
          () => spriteQuad(texture, 0.5, 0.5),
        );
        mesh.draw(texture, TextureWrap.Clamp, TextureWrap.Clamp, color >>> 8, (color & 255) / 255, {
          ...custom,
          params,
        });
        report?.recordParticleMesh(mesh.mesh, layer, 1);
      }
      node.blendMode = blend;
      tracking?.submitted.add(view);
    }
  };

  const show = (node: Container, view: EffectView, part: number) => {
    const { entity } = view;
    node.blendMode = part === Part.ParticleInk ? "normal" : (BLENDS[view.effect.blend] ?? "normal");
    // Particles that outlive their emitter stay where it stood.
    if (world.isAlive(entity)) lines.set(view, drawList.lineOf(entity));
    const line = lines.get(view);
    if (drawList.show(node, entity, view.layer, view.zIndex, view.matrix, part, Infinity, line))
      tracking?.submitted.add(view);
  };

  const drawTrails = (view: EffectView, time: number) => {
    if (!view.visible || !view.trails || view.trails.empty) return;
    const custom = view.trailMaterial && materialOf(view.trailMaterial, time);
    if (view.trailMaterial && !custom) return;
    const { a, b, c, d } = view.matrix;
    const size = pixelsPerUnit(render, view.layer) * Math.sqrt(Math.abs(a * d - b * c));
    const mesh = size > 0 ? view.trails.mesh(view.scale, 1 / size) : undefined;
    if (!mesh) return;
    const node = trails.get(view);
    node.update([mesh.positions.length], () => mesh);
    node.moved();
    node.recolored();
    if (custom) node.mesh.geometry.getBuffer("aUV").update();
    node.draw(undefined, TextureWrap.Clamp, TextureWrap.Clamp, view.tint, view.alpha, custom);
    show(node.mesh, view, Part.Trails);
  };

  return {
    update(alpha) {
      frame++;
      quad = 0;
      const device = renderer();
      const diagnostic = device && activeDiagnostic(device);
      const submitted = diagnostic?.submissions?.particles;
      tracking = submitted && { submitted, batch: [] };
      if (diagnostic) {
        diagnostic.particles = particles.views.reduce((n, view) => n + view.count, 0);
        diagnostic.trailPoints = render.effectUsage.trailPoints;
      }
      for (const view of particles.views) {
        if ("program" in view) {
          if (view.visible) batch(view, white, "normal", diagnostic);
          continue;
        }
        drawTrails(view, view.clock);
        const textures = view.visible ? texturesOf(view) : undefined;
        if (!textures || view.count === 0) continue;
        const { matrix, entity } = view;
        const outline = view.effect.outline;
        const source = (textures[0] as Texture).source;
        const emitter = entity !== NULL_ENTITY && world.isAlive(entity);
        const appearance = emitter ? lookOf(entity, alpha) : undefined;
        if (emitter && !appearance) continue;
        const custom = view.material ? materialOf(view.material, view.clock) : appearance?.custom;
        if (view.material && !custom) continue;
        const blend = appearance?.custom
          ? appearance.blend
          : (BLENDS[view.effect.blend] ?? "normal");
        if (entity === NULL_ENTITY && !outline && !custom) {
          batch(view, textures, blend, diagnostic);
          continue;
        }
        flush(diagnostic);
        if (custom) {
          drawShaded(view, textures, custom, blend, diagnostic);
          if (!outline) continue;
        }
        const node = nodeFor(view);
        node.begin();
        node.add(view, textures, look, false);
        node.end(source);
        const { circle, mesh } = node;
        mat2d.transformPoint(centre, matrix, circle.x, circle.y);
        const width = (outline?.width ?? 0) * view.scale * view.sizeScale;
        const radius =
          (circle.radius + width) *
          Math.sqrt(Math.max(matrix.a ** 2 + matrix.b ** 2, matrix.c ** 2 + matrix.d ** 2));
        const { x, y } = centre;
        const culled = drawList.leaveOut(mesh, entity, view.layer, matrix, x, y, radius);
        if (diagnostic && !custom) node.record(diagnostic, render.layers, view.layer, culled);
        if (culled) {
          node.detachInk();
          continue;
        }
        mesh.tint = view.tint;
        mesh.alpha = view.alpha;
        const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
        if (outline && width > 0 && determinant !== 0) {
          show(
            node.outline(view, width * Math.sqrt(Math.abs(determinant)), outline.color),
            view,
            Part.ParticleInk,
          );
        } else node.detachInk();
        if (custom) mesh.removeFromParent();
        else show(mesh, view, Part.Particles);
      }
      flush(diagnostic);
      tracking = undefined;
      shaded.endFrame();
      large.endFrame();
      trails.endFrame();
      for (const [view, node] of nodes) {
        if (node.seenAt === frame) continue;
        nodes.delete(view);
        node.detach();
        pool.push(node);
      }
    },
    dispose() {
      shaded.dispose();
      large.dispose();
      trails.dispose();
      for (const node of [...nodes.values(), ...pool]) node.destroy();
      nodes.clear();
      pool.length = 0;
    },
  };
}

/** Draws the particles of `particlesPlugin()`. */
export function pixiParticles(): Plugin {
  return {
    name: "render-pixi.particles",
    requires: ["render", "particles"],
    build(b) {
      b.startup((app) => {
        const render = app.get(Render);
        if (!(render instanceof PixiRender)) {
          throw new Error("[render-pixi] pixiParticles() needs pixiRender() as the render backend");
        }
        render.addSync(createParticleSync);
      });
    },
  };
}
