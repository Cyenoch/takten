import { Read, type EntityId, type World } from "@takten/ecs";
import { mat2d, v2, type Rect } from "@takten/math";
import { showsLayer, type Layers, type QualityTier, type View2D } from "@takten/render";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";

import { ShadowAtlas } from "./atlas";
import { coneLimits } from "./attenuation";
import {
  AmbientLight2D,
  DEFAULT_LIGHT_LIMIT,
  DirectionalLight2D,
  LightBlend,
  LightExposure2D,
  PointLight2D,
} from "./components";
import { createEdgeCollector } from "./edges";
import { EdgeGrid } from "./grid";
import { castDirectionalRow, castPointRow, type DirectionalFrame, type Edges } from "./shadows";

type MutableRgb = [number, number, number];
type Rgb = readonly [number, number, number];

/** Brightest light a picture can be multiplied with; light buffers store values as a fraction of it. */
export const MAX_LIGHT = 2;

/**
 * Numbers per light in `LightBatch.data`:
 * - centre x, y, range, height
 * - red, green, blue (with energy), falloff
 * - direction x, y, cone outer, cone inner
 * - directional (0 or 1), shadow row (-1: none), shadow softness, shadow strength
 * - shadow distance (directional)
 */
export const LIGHT_STRIDE = 17;

/** Lights that can be drawn at once. */
export interface LightBatch {
  readonly blend: number;
  /** Texture handle, 0 for none. */
  readonly texture: number;
  readonly count: number;
  readonly data: Float32Array;
}

/** Neighbouring layers with the same light on them. */
export interface LightGroup {
  /** Indices of world layers, in draw order. */
  readonly layers: readonly number[];
  /** False: drawn as it is, with no light buffer. */
  readonly lit: boolean;
  readonly ambient: Rgb;
  /** `LightExposure2D.limit`. The exposure is in the colours already. */
  readonly limit: number;
  /** In the order they have to be drawn: add, subtract, mix. */
  readonly batches: readonly LightBatch[];
}

function writeRgb(out: MutableRgb, color: number, energy: number): void {
  out[0] = (((color >> 16) & 0xff) / 255) * energy;
  out[1] = (((color >> 8) & 0xff) / 255) * energy;
  out[2] = ((color & 0xff) / 255) * energy;
}

interface Light {
  entity: EntityId;
  kind: "point" | "directional";
  x: number;
  y: number;
  dirX: number;
  dirY: number;
  readonly color: MutableRgb;
  energy: number;
  blend: number;
  layerMask: number;
  shadowMask: number;
  shadowStrength: number;
  shadowSoftness: number;
  castShadows: boolean;
  height: number;
  texture: number;
  /** Point lights. */
  range: number;
  falloff: number;
  outer: number;
  inner: number;
  /** Directional lights. */
  shadowDistance: number;
}

interface AmbientEntry {
  readonly color: MutableRgb;
  layerMask: number;
}

interface ShadowRowInfo {
  row: number;
  frame?: DirectionalFrame;
}

interface BatchSlot {
  backing: Float32Array;
  view: Float32Array;
  viewLen: number;
  readonly batch: { blend: number; texture: number; count: number; data: Float32Array };
}

const touches = (r: Rect, x: number, y: number, range: number): boolean =>
  x + range >= r.x && x - range <= r.x + r.width && y + range >= r.y && y - range <= r.y + r.height;

const viewInv = mat2d.identity();
interface ViewArea {
  x: number;
  y: number;
  radius: number;
}

/** Clip the near edge to the light disc. The closest direction to the beam is
 * either the axis itself or one of the two ends of the clipped segment. */
function coneReachesEdge(
  distance: number,
  from: number,
  to: number,
  forward: number,
  along: number,
  radiusSquared: number,
  outer: number,
): boolean {
  const extent = Math.sqrt(radiusSquared - distance * distance);
  const lo = Math.max(from, -extent);
  const hi = Math.min(to, extent);
  if (lo >= hi) return false;
  if (forward > 0) {
    // At the apex the ray must point into the viewport, including at a corner.
    if (distance === 0) {
      if ((lo < 0 || along >= 0) && (hi > 0 || along <= 0)) return true;
    } else {
      const hit = (along * distance) / forward;
      if (hit >= lo && hit <= hi) return true;
    }
  }
  const dot = distance * forward;
  return (
    dot + lo * along > outer * Math.sqrt(distance * distance + lo * lo) ||
    dot + hi * along > outer * Math.sqrt(distance * distance + hi * hi)
  );
}

/** View2D uses uniform zoom. Test the light disc in viewport space even when the camera rotates. */
function reachesView({ matrix: m, viewport: v }: View2D, light: Light): boolean {
  const x = m.a * light.x + m.c * light.y + m.tx - v.x;
  const y = m.b * light.x + m.d * light.y + m.ty - v.y;
  const dx = Math.max(0, -x, x - v.width);
  const dy = Math.max(0, -y, y - v.height);
  const scaleSquared = m.a * m.a + m.b * m.b;
  const radiusSquared = light.range * light.range * scaleSquared;
  if (dx * dx + dy * dy >= radiusSquared) return false;
  if (light.outer < -1 || (x > 0 && x < v.width && y > 0 && y < v.height)) return true;

  const scale = Math.sqrt(scaleSquared);
  const ax = (m.a * light.dirX + m.c * light.dirY) / scale;
  const ay = (m.b * light.dirX + m.d * light.dirY) / scale;
  return (
    ((x <= 0 || x >= v.width) &&
      coneReachesEdge(dx, -y, v.height - y, x <= 0 ? ax : -ax, ay, radiusSquared, light.outer)) ||
    ((y <= 0 || y >= v.height) &&
      coneReachesEdge(dy, -x, v.width - x, y <= 0 ? ay : -ay, ax, radiusSquared, light.outer))
  );
}

function computeViewArea(view: View2D, out: ViewArea): ViewArea {
  mat2d.invert(viewInv, view.matrix);
  const { x, y, width, height } = view.viewport;
  mat2d.transformPoint(out, viewInv, x + width / 2, y + height / 2);
  out.radius =
    Math.sqrt((width * width + height * height) * (viewInv.a * viewInv.a + viewInv.b * viewInv.b)) /
    2;
  return out;
}

const BLEND_ORDER: readonly number[] = [LightBlend.Add, LightBlend.Subtract, LightBlend.Mix];

/**
 * Everything about lights that needs no GPU: what shines where, shadow maps, and which layers share light.
 * Backends call `update` once per frame and `forView` for every view, then draw the batches.
 */
export class Lighting {
  atlas: ShadowAtlas;
  private readonly lightPool: Light[] = [];
  private lightCount = 0;
  private readonly ambientPool: AmbientEntry[] = [];
  private ambientCount = 0;
  /** What all light is multiplied with, and how bright it gets at most. */
  private gain = 1;
  private limit = DEFAULT_LIGHT_LIMIT;
  private edges: Edges | undefined;
  private readonly edgeGrid = new EdgeGrid();
  private readonly collectEdges: ReturnType<typeof createEdgeCollector>;
  private readonly collectLights: (alpha: number) => void;

  // Scratch storage reused across frames / `forView` calls to avoid heap churn.
  private readonly viewAreaScratch: ViewArea = {
    x: 0,
    y: 0,
    radius: 0,
  };
  private readonly visibleScratch: Light[] = [];
  private readonly masksScratch: number[] = [];
  private readonly maskSet = new Set<number>();
  private readonly groupLayerScratch: { key: string; readonly layers: number[] }[] = [];
  private readonly groupLightsScratch: Light[] = [];
  private readonly resultScratch: LightGroup[] = [];
  private readonly castingScratch: Light[] = [];
  private readonly shadowRowPool: ShadowRowInfo[] = [];
  private shadowRowPoolLen = 0;
  private readonly shadowRowMap = new Map<Light, ShadowRowInfo>();

  private readonly batchPool: BatchSlot[] = [];
  private batchCursor = 0;
  private readonly runIndices: number[][] = [];
  private readonly textureToRun = new Map<number, number>();
  private readonly activeRunIds: number[] = [];

  constructor(
    world: World,
    private readonly layers: Layers,
    tier: QualityTier,
    private readonly isEntityVisible?: (entity: EntityId) => boolean,
  ) {
    this.atlas = new ShadowAtlas(tier);
    this.collectEdges = createEdgeCollector(world, isEntityVisible);
    this.collectLights = this.createLightCollector(world);
  }

  /** True when some sprite's normal map can have an effect. */
  get hasLights(): boolean {
    return this.lightCount > 0;
  }

  update(alpha: number, tier: QualityTier): void {
    if (this.atlas.tier !== tier) this.atlas = new ShadowAtlas(tier);
    this.collectLights(alpha);
    let anyShadows = false;
    for (let i = 0; i < this.lightCount; i++) {
      if ((this.lightPool[i] as Light).castShadows) {
        anyShadows = true;
        break;
      }
    }
    if (!anyShadows) {
      // Edges that move meanwhile are not tracked, so no row can be trusted afterwards.
      if (this.edges) this.atlas.invalidate(() => true);
      this.edges = undefined;
      this.edgeGrid.invalidate();
      return;
    }
    const { edges, changed, changedEdges } = this.collectEdges(alpha);
    this.edges = edges;
    this.edgeGrid.sync(edges, changed, changedEdges);
    if (changed === "all") this.atlas.invalidate(() => true);
    else if (changed.length > 0) {
      this.atlas.invalidate(([x, y, range]) =>
        changed.some((r) => touches(r, x as number, y as number, range as number)),
      );
    }
  }

  /** Groups in draw order that cover every layer the view shows; undefined when nothing needs light. */
  forView(view: View2D, receiverMask = 0xffffffff): LightGroup[] | undefined {
    const { gain, limit } = this;
    if (this.lightCount === 0 && this.ambientCount === 0 && gain === 1) return undefined;
    this.atlas.beginView();
    const defs = this.layers.defs;
    let eligible = 0;
    for (let i = 0; i < defs.length && i < 32; i++) {
      if (defs[i]?.space === "world" && showsLayer(view, i)) eligible |= 1 << i;
    }
    eligible &= receiverMask;
    const area = computeViewArea(view, this.viewAreaScratch);
    const visible = this.visibleScratch;
    visible.length = 0;
    for (let i = 0; i < this.lightCount; i++) {
      const l = this.lightPool[i] as Light;
      if (!(l.layerMask & eligible)) continue;
      if (l.kind === "directional" || reachesView(view, l)) {
        visible.push(l);
      }
    }

    const maskSet = this.maskSet;
    const masks = this.masksScratch;
    maskSet.clear();
    masks.length = 0;
    for (let i = 0; i < visible.length; i++) {
      const m = (visible[i] as Light).layerMask;
      if (!maskSet.has(m)) {
        maskSet.add(m);
        masks.push(m);
      }
    }
    for (let i = 0; i < this.ambientCount; i++) {
      const m = (this.ambientPool[i] as AmbientEntry).layerMask;
      if (!maskSet.has(m)) {
        maskSet.add(m);
        masks.push(m);
      }
    }

    const groups = this.groupLayerScratch;
    let groupCount = 0;
    for (let i = 0; i < defs.length; i++) {
      if (defs[i]?.space !== "world" || !showsLayer(view, i)) continue;
      let key = "";
      if (i < 32) {
        for (let m = 0; m < masks.length; m++) {
          key += ((masks[m] as number) >>> i) & 1 ? "1" : "0";
        }
      }
      const last = groupCount > 0 ? groups[groupCount - 1] : undefined;
      if (last && last.key === key) {
        last.layers.push(i);
      } else {
        let entry = groups[groupCount];
        if (!entry) {
          entry = { key, layers: [] };
          groups[groupCount] = entry;
        } else {
          entry.key = key;
          entry.layers.length = 0;
        }
        entry.layers.push(i);
        groupCount++;
      }
    }

    const rows = this.shadowRows(view, area, visible);
    this.batchCursor = 0;
    const result = this.resultScratch;
    result.length = 0;
    let anyLit = false;

    for (let g = 0; g < groupCount; g++) {
      const groupDef = groups[g] as { key: string; layers: number[] };
      const layer = groupDef.layers[0] as number;
      const groupLights = this.groupLightsScratch;
      groupLights.length = 0;
      if (layer < 32) {
        for (let i = 0; i < visible.length; i++) {
          const l = visible[i] as Light;
          if (((l.layerMask >>> layer) & 1) === 1) groupLights.push(l);
        }
      }
      let ambCount = 0;
      let ambR = 0;
      let ambG = 0;
      let ambB = 0;
      if (layer < 32) {
        for (let i = 0; i < this.ambientCount; i++) {
          const a = this.ambientPool[i] as AmbientEntry;
          if (((a.layerMask >>> layer) & 1) === 1) {
            ambR += a.color[0];
            ambG += a.color[1];
            ambB += a.color[2];
            ambCount++;
          }
        }
      }
      const ambient: Rgb = ambCount === 0 ? [gain, gain, gain] : [ambR, ambG, ambB];
      const lit =
        groupLights.length > 0 || ambient[0] !== 1 || ambient[1] !== 1 || ambient[2] !== 1;
      anyLit ||= lit;
      result.push({
        layers: groupDef.layers.slice(),
        lit,
        ambient,
        limit,
        batches: this.batchLights(groupLights, area, rows),
      });
    }
    return anyLit ? result : undefined;
  }

  private allocLight(): Light {
    let light = this.lightPool[this.lightCount];
    if (!light) {
      light = {
        entity: 0 as EntityId,
        kind: "point",
        x: 0,
        y: 0,
        dirX: 0,
        dirY: 0,
        color: [0, 0, 0],
        energy: 0,
        blend: 0,
        layerMask: 0,
        shadowMask: 0,
        shadowStrength: 0,
        shadowSoftness: 0,
        castShadows: false,
        height: 0,
        texture: 0,
        range: 0,
        falloff: 0,
        outer: 0,
        inner: 0,
        shadowDistance: 0,
      };
      this.lightPool[this.lightCount] = light;
    }
    this.lightCount++;
    return light;
  }

  private allocAmbient(): AmbientEntry {
    let entry = this.ambientPool[this.ambientCount];
    if (!entry) {
      entry = { color: [0, 0, 0], layerMask: 0 };
      this.ambientPool[this.ambientCount] = entry;
    }
    this.ambientCount++;
    return entry;
  }

  private createLightCollector(world: World): (alpha: number) => void {
    const points = world.query(
      Read(PointLight2D),
      Read(GlobalTransform2D),
      Read(PrevGlobalTransform2D),
    );
    const suns = world.query(
      Read(DirectionalLight2D),
      Read(GlobalTransform2D),
      Read(PrevGlobalTransform2D),
    );
    const ambients = world.query(Read(AmbientLight2D));
    const exposures = world.query(Read(LightExposure2D));
    const [point, pointGlobal, pointPrev] = points.cursors;
    const [sun, sunGlobal, sunPrev] = suns.cursors;
    const [ambient] = ambients.cursors;
    const [exposure] = exposures.cursors;
    const m = mat2d.identity();
    const drawn = new DrawnTransforms(world);
    const axis = v2.vec2();
    const fillCommon = (dst: Light, l: typeof point | typeof sun) => {
      dst.x = m.tx;
      dst.y = m.ty;
      dst.dirX = axis.x;
      dst.dirY = axis.y;
      writeRgb(dst.color, l.color, l.energy * this.gain);
      dst.energy = l.energy;
      dst.blend = l.blend;
      dst.layerMask = l.layerMask;
      dst.shadowMask = l.shadowMask;
      dst.shadowStrength = l.shadowStrength;
      dst.shadowSoftness = l.shadowSoftness;
      dst.castShadows = l.castShadows && l.shadowStrength > 0 && l.shadowMask !== 0;
      dst.height = l.height;
    };
    return (alpha) => {
      const { isEntityVisible } = this;
      this.gain = 1;
      this.limit = DEFAULT_LIGHT_LIMIT;
      for (let i = 0, n = exposures.count(); i < n; i++) {
        const entity = exposures.seek(i);
        if (!exposure.enabled || (isEntityVisible && !isEntityVisible(entity))) continue;
        this.gain = 2 ** exposure.exposure;
        this.limit = exposure.limit;
        break;
      }
      this.lightCount = 0;
      for (let i = 0, n = points.count(); i < n; i++) {
        const entity = points.seek(i);
        if (
          !point.enabled ||
          point.energy <= 0 ||
          point.range <= 0 ||
          (isEntityVisible && !isEntityVisible(entity))
        ) {
          continue;
        }
        drawn.between(m, entity, pointPrev, pointGlobal, alpha);
        v2.normalize(axis, v2.set(axis, m.a, m.b));
        const dst = this.allocLight();
        fillCommon(dst, point);
        dst.entity = entity;
        dst.kind = "point";
        dst.texture = point.texture;
        dst.range = point.range;
        dst.falloff = point.falloff;
        const limits = coneLimits(point.cone, point.coneSoftness);
        dst.outer = limits.outer;
        dst.inner = limits.inner;
        dst.shadowDistance = 0;
      }
      for (let i = 0, n = suns.count(); i < n; i++) {
        const entity = suns.seek(i);
        if (!sun.enabled || sun.energy <= 0 || (isEntityVisible && !isEntityVisible(entity))) {
          continue;
        }
        drawn.between(m, entity, sunPrev, sunGlobal, alpha);
        v2.normalize(axis, v2.set(axis, m.a, m.b));
        const dst = this.allocLight();
        fillCommon(dst, sun);
        dst.entity = entity;
        dst.kind = "directional";
        dst.texture = 0;
        dst.range = 0;
        dst.falloff = 0;
        dst.outer = -3;
        dst.inner = -2;
        dst.shadowDistance = sun.shadowDistance;
      }
      this.ambientCount = 0;
      for (let i = 0, n = ambients.count(); i < n; i++) {
        const entity = ambients.seek(i);
        if (!ambient.enabled || (isEntityVisible && !isEntityVisible(entity))) continue;
        const dst = this.allocAmbient();
        writeRgb(dst.color, ambient.color, ambient.energy * this.gain);
        dst.layerMask = ambient.layerMask;
      }
    };
  }

  /** Shadow row of every light that gets one. Big bright lights come first when there are too few rows. */
  private shadowRows(
    view: View2D,
    area: { readonly x: number; readonly y: number; readonly radius: number },
    lights: readonly Light[],
  ): ReadonlyMap<Light, ShadowRowInfo> {
    const rows = this.shadowRowMap;
    rows.clear();
    this.shadowRowPoolLen = 0;
    const { edges, atlas, edgeGrid } = this;
    if (!edges) return rows;
    const casting = this.castingScratch;
    casting.length = 0;
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i] as Light;
      if (l.castShadows) casting.push(l);
    }
    if (casting.length > atlas.rows) {
      casting.sort((a, b) => {
        const wa = a.kind === "directional" ? Infinity : a.energy * a.range;
        const wb = b.kind === "directional" ? Infinity : b.energy * b.range;
        return wa === wb ? a.entity - b.entity : wb - wa;
      });
    }
    for (let i = 0; i < Math.min(casting.length, atlas.rows); i++) {
      const light = casting[i] as Light;
      const { x, y, range, shadowMask } = light;
      let info = this.shadowRowPool[this.shadowRowPoolLen];
      if (!info) {
        info = { row: -1, frame: undefined };
        this.shadowRowPool[this.shadowRowPoolLen] = info;
      }
      this.shadowRowPoolLen++;
      if (light.kind === "point") {
        info.row = atlas.row(`${light.entity}`, [x, y, range, shadowMask], (out) => {
          if (edgeGrid.queryBox(x - range, y - range, x + range, y + range, edges.count)) {
            castPointRow(
              out,
              x,
              y,
              range,
              shadowMask,
              edges,
              edgeGrid.candidates,
              edgeGrid.candidateCount,
            );
          } else {
            castPointRow(out, x, y, range, shadowMask, edges);
          }
        });
        info.frame = undefined;
        rows.set(light, info);
        continue;
      }
      const frame = directionalFrame(light, area, atlas.bins);
      // It depends on the view as well as on every edge, so it is never worth keeping.
      info.row = atlas.row(`${view.camera}:${light.entity}`, [NaN], (out) => {
        const { x: fx, y: fy, dirX, dirY, radius, distance } = frame;
        const cx = fx + dirX * radius;
        const cy = fy + dirY * radius;
        const halfAlong = 2 * radius + distance;
        const hx = Math.abs(dirX) * halfAlong + Math.abs(dirY) * radius;
        const hy = Math.abs(dirY) * halfAlong + Math.abs(dirX) * radius;
        if (edgeGrid.queryBox(cx - hx, cy - hy, cx + hx, cy + hy, edges.count)) {
          castDirectionalRow(
            out,
            frame,
            shadowMask,
            edges,
            edgeGrid.candidates,
            edgeGrid.candidateCount,
          );
        } else {
          castDirectionalRow(out, frame, shadowMask, edges);
        }
      });
      info.frame = frame;
      rows.set(light, info);
    }
    return rows;
  }

  private allocBatchSlot(count: number, blend: number, texture: number): LightBatch {
    const needed = count * LIGHT_STRIDE;
    let slot = this.batchPool[this.batchCursor];
    if (!slot) {
      const backing = new Float32Array(Math.max(needed, 4 * LIGHT_STRIDE));
      const view = backing.subarray(0, needed);
      slot = {
        backing,
        view,
        viewLen: needed,
        batch: { blend, texture, count, data: view },
      };
      this.batchPool[this.batchCursor] = slot;
    } else {
      if (needed > slot.backing.length) {
        slot.backing = new Float32Array(Math.max(needed, slot.backing.length * 2));
        slot.viewLen = -1;
      }
      if (slot.viewLen !== needed) {
        slot.view = slot.backing.subarray(0, needed);
        slot.viewLen = needed;
      }
      slot.batch.blend = blend;
      slot.batch.texture = texture;
      slot.batch.count = count;
      slot.batch.data = slot.view;
    }
    this.batchCursor++;
    return slot.batch;
  }

  private batchLights(
    lights: readonly Light[],
    area: { readonly x: number; readonly y: number; readonly radius: number },
    rows: ReadonlyMap<Light, ShadowRowInfo>,
  ): LightBatch[] {
    const batches: LightBatch[] = [];
    let runPoolUsed = 0;
    for (let b = 0; b < BLEND_ORDER.length; b++) {
      const blend = BLEND_ORDER[b] as number;
      this.textureToRun.clear();
      this.activeRunIds.length = 0;
      for (let i = 0; i < lights.length; i++) {
        const light = lights[i] as Light;
        if (light.blend !== blend) continue;
        let runId = this.textureToRun.get(light.texture);
        if (runId === undefined) {
          runId = runPoolUsed++;
          let bucket = this.runIndices[runId];
          if (!bucket) {
            bucket = [];
            this.runIndices[runId] = bucket;
          } else {
            bucket.length = 0;
          }
          this.textureToRun.set(light.texture, runId);
          this.activeRunIds.push(runId);
        }
        (this.runIndices[runId] as number[]).push(i);
      }
      for (let r = 0; r < this.activeRunIds.length; r++) {
        const run = this.runIndices[this.activeRunIds[r] as number] as number[];
        const first = lights[run[0] as number] as Light;
        const batch = this.allocBatchSlot(run.length, first.blend, first.texture);
        const data = batch.data;
        for (let i = 0; i < run.length; i++) {
          const l = lights[run[i] as number] as Light;
          const shadow = rows.get(l);
          const directional = l.kind === "directional";
          const centre = shadow?.frame ?? (directional ? area : l);
          const range = directional ? (shadow?.frame ?? area).radius : l.range;
          const base = i * LIGHT_STRIDE;
          data[base] = centre.x;
          data[base + 1] = centre.y;
          data[base + 2] = range;
          data[base + 3] = l.height;
          data[base + 4] = l.color[0];
          data[base + 5] = l.color[1];
          data[base + 6] = l.color[2];
          data[base + 7] = l.falloff;
          data[base + 8] = l.dirX;
          data[base + 9] = l.dirY;
          data[base + 10] = l.outer;
          data[base + 11] = l.inner;
          data[base + 12] = directional ? 1 : 0;
          data[base + 13] = shadow?.row ?? -1;
          data[base + 14] = l.shadowSoftness;
          data[base + 15] = l.shadowStrength;
          data[base + 16] = l.shadowDistance;
        }
        batches.push(batch);
      }
    }
    return batches;
  }
}

/** A circle that covers the view, moved to whole bins so that shadow edges do not crawl with the camera. */
function directionalFrame(
  light: Light,
  area: { readonly x: number; readonly y: number; readonly radius: number },
  bins: number,
): DirectionalFrame {
  const { dirX, dirY, shadowDistance } = light;
  const radius = area.radius * (1 + 2 / bins);
  const bin = (2 * radius) / bins;
  const across = area.y * dirX - area.x * dirY;
  const shift = Math.round(across / bin) * bin - across;
  return {
    x: area.x - dirY * shift,
    y: area.y + dirX * shift,
    dirX,
    dirY,
    radius,
    distance: shadowDistance,
  };
}
