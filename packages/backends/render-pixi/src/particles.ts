import { Assets } from "@takten/assets";
import type { Plugin } from "@takten/core";
import { logger } from "@takten/log";
import { NULL_ENTITY } from "@takten/ecs";
import { mat2d, multiplyColors, WHITE } from "@takten/math";
import { particleLook, Particles, type ParticleLook, type ParticleView } from "@takten/particles";
import { Render, TextureWrap, type Layers } from "@takten/render";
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
import { Part } from "./drawList";
import { NodeMap, pixelsPerUnit } from "./drawn";
import { MeshNode } from "./meshNode";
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
  /** What the bursts that share this node have in common; see `sharedNodeFor`. */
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

export function createParticleSync({
  app,
  drawList,
  renderer,
  textureOf,
  textureSize,
}: PixiSyncContext): PixiSync {
  const { world } = app;
  const assets = app.get(Assets);
  const particles = app.get(Particles);
  const render = app.get(Render);
  const log = logger("render-pixi");
  const missing = new Set<number>();
  const trails = new NodeMap<MeshNode, ParticleView>(() => new MeshNode());
  const lines = new WeakMap<ParticleView, number>();
  const handles = new WeakMap<
    ParticleView["effect"],
    { readonly ids: readonly number[]; readonly textures: Texture[] }
  >();
  const white = [Texture.WHITE];
  const nodes = new Map<ParticleView, ParticleNode>();
  const pool: ParticleNode[] = [];
  const look: ParticleLook = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, color: 0, frame: 0 };
  const centre = { x: 0, y: 0 };
  let frame = 0;

  const texturesOf = ({ effect }: ParticleView): readonly Texture[] | undefined => {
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

  /**
   * Bursts without an emitter all sort alike in their layer and zIndex, so those that also share blend and texture are
   * drawn as one mesh: a fight makes many bursts of a particle or two each, and a mesh apiece costs Pixi far more than
   * its quads.
   */
  const groups: ParticleNode[] = [];
  const sharedNodeFor = (view: ParticleView, blend: BLEND_MODES, source: TextureSource) => {
    let node: ParticleNode | undefined;
    for (const n of groups) {
      if (
        n.layer === view.layer &&
        n.zIndex === view.zIndex &&
        n.blend === blend &&
        n.source === source
      ) {
        node = n;
        break;
      }
    }
    if (!node) {
      node = pool.pop() ?? new ParticleNode();
      node.layer = view.layer;
      node.zIndex = view.zIndex;
      node.blend = blend;
      node.source = source;
      groups.push(node);
    }
    if (node.seenAt !== frame) {
      node.seenAt = frame;
      node.begin();
    }
    return node;
  };

  const show = (node: Container, view: ParticleView, part: number) => {
    const { entity } = view;
    node.blendMode = part === Part.ParticleInk ? "normal" : (BLENDS[view.effect.blend] ?? "normal");
    // Particles that outlive their emitter stay where it stood.
    if (world.isAlive(entity)) lines.set(view, drawList.lineOf(entity));
    const line = lines.get(view);
    drawList.show(node, entity, view.layer, view.zIndex, view.matrix, part, Infinity, line);
  };

  const drawTrails = (view: ParticleView) => {
    if (!view.visible || !view.trails || view.trails.empty) return;
    const { a, b, c, d } = view.matrix;
    const size = pixelsPerUnit(render, view.layer) * Math.sqrt(Math.abs(a * d - b * c));
    const mesh = size > 0 ? view.trails.mesh(view.scale, 1 / size) : undefined;
    if (!mesh) return;
    const node = trails.get(view);
    node.update([mesh.positions.length], () => mesh);
    node.moved();
    node.recolored();
    node.draw(undefined, TextureWrap.Clamp, TextureWrap.Clamp, view.tint, view.alpha);
    show(node.mesh, view, Part.Trails);
  };

  const drawGroups = (diagnostic: DiagnosticSession | undefined) => {
    let kept = 0;
    for (const node of groups) {
      if (node.seenAt !== frame) {
        node.detach();
        pool.push(node);
        continue;
      }
      groups[kept++] = node;
      node.end(node.source as TextureSource);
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
      if (culled) continue;
      mesh.tint = 0xffffff;
      mesh.alpha = 1;
      mesh.blendMode = node.blend;
      drawList.show(mesh, NULL_ENTITY, node.layer, node.zIndex, IDENTITY, Part.Particles);
    }
    groups.length = kept;
  };

  return {
    update() {
      frame++;
      const device = renderer();
      const diagnostic = device && activeDiagnostic(device);
      if (diagnostic) diagnostic.particles = particles.views.reduce((n, view) => n + view.count, 0);
      for (const view of particles.views) {
        drawTrails(view);
        const textures = view.visible ? texturesOf(view) : undefined;
        if (!textures || view.count === 0) continue;
        const { matrix, entity } = view;
        const outline = view.effect.outline;
        const source = (textures[0] as Texture).source;
        if (entity === NULL_ENTITY && !outline) {
          const blend = BLENDS[view.effect.blend] ?? "normal";
          sharedNodeFor(view, blend, source).add(view, textures, look, true);
          continue;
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
        if (diagnostic) node.record(diagnostic, render.layers, view.layer, culled);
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
        show(mesh, view, Part.Particles);
      }
      drawGroups(diagnostic);
      trails.endFrame();
      for (const [view, node] of nodes) {
        if (node.seenAt === frame) continue;
        nodes.delete(view);
        node.detach();
        pool.push(node);
      }
    },
    dispose() {
      trails.dispose();
      for (const node of [...nodes.values(), ...groups, ...pool]) node.destroy();
      nodes.clear();
      groups.length = 0;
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
