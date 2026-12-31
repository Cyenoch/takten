import type {
  PhysicalResourceLedger,
  SpatialLightingCapture,
  SpatialShadowTileDiagnostic,
} from "@takten/render";
import {
  Box3,
  DirectionalLight,
  Matrix4,
  PointLight,
  Vector3,
  WebGPUCoordinateSystem,
  type Camera,
  type OrthographicCamera,
  type PerspectiveCamera,
  type WebGLRenderer,
} from "three";
import type { Renderer } from "three/webgpu";
import type { Drawable } from "./instances";
import { CasterInputs, type Caster } from "./casterInputs";
import { casterFootprint } from "./casterFootprint";
import { casterFrustum, type CasterFrustum } from "./casters";
import { ShadowPass, type ShadowBlit } from "./casterPass";
import { prepareSpatialCamera } from "./depth";
import { CascadedShadow } from "./cascades";
import {
  shadowExtent,
  shadowSample,
  ShadowLayout,
  type ShadowLight,
  type ShadowProjection,
  type ShadowTile,
} from "./shadowAtlas";
import { ShadowDepth } from "./shadowDepth";

type Camera3D = OrthographicCamera | PerspectiveCamera;
type Device = WebGLRenderer | Renderer;
type Dirty = "static" | "dynamic" | "reuse";

/** Count one caster per World and full entity ID, even across cube faces and mesh parts. */
class CasterOwners {
  private readonly worlds = new Map<object, Set<number>>();
  private readonly other = new Set<object>();

  add(casters: readonly Caster[], bounds: CasterFrustum) {
    for (const { root, mesh, rows } of casters) {
      const { world, entity, entities } = root.userData;
      if (!world || (entity === undefined && !entities)) {
        this.other.add(root);
        continue;
      }
      let ids = this.worlds.get(world);
      if (!ids) this.worlds.set(world, (ids = new Set()));
      if (rows) {
        for (let i = 0; i < rows.length; i++)
          if (!mesh.frustumCulled || bounds.intersectsSphere(rows[i]!.bounds)) ids.add(entities[i]);
      } else if (entities) for (const id of entities) ids.add(id);
      else ids.add(entity);
    }
  }

  get size() {
    let count = this.other.size;
    for (const ids of this.worlds.values()) count += ids.size;
    return count;
  }
}

class Members {
  readonly casters: Caster[] = [];
  private readonly revisions: number[] = [];
  private changed = false;
  private cursor = 0;

  private write(value: number) {
    const index = this.cursor++;
    if (this.revisions[index] !== value) {
      this.revisions[index] = value;
      this.changed = true;
    }
  }

  add(caster: Caster, bounds: CasterFrustum) {
    const { rows, mesh } = caster;
    if (rows) {
      const before = this.cursor;
      for (const row of rows)
        if (!mesh.frustumCulled || bounds.intersectsSphere(row.bounds)) this.write(row.revision);
      if (this.cursor === before) return;
    } else {
      if (mesh.frustumCulled && !mesh.intersectsFrustum(bounds)) return;
      this.write(caster.revision);
    }
    this.casters.push(caster);
  }

  finish() {
    const changed = this.changed || this.revisions.length !== this.cursor;
    this.revisions.length = this.cursor;
    this.cursor = 0;
    this.changed = false;
    return changed;
  }
}

/** Keep exact input revisions, not references to retired model or texture owners. */
export class ShadowFace {
  readonly fixed = new Members();
  readonly moving = new Members();
  private readonly projection = new Matrix4();
  private footprint?: Box3;
  private tile?: ShadowTile;
  /** Mixed depth without room for a saved tile needs a fresh static render on movement. */
  private base?: { depth: ShadowDepth; tile: ShadowTile } | "uncached";

  release(layout: ShadowLayout) {
    if (this.base && this.base !== "uncached") layout.release(this.base.tile);
    this.base = undefined;
  }

  select(members: readonly Caster[], bounds: CasterFrustum): Dirty {
    this.fixed.casters.length = this.moving.casters.length = 0;
    for (const caster of members) {
      (caster.stationary ? this.fixed : this.moving).add(caster, bounds);
    }
    const fixed = this.fixed.finish();
    const moving = this.moving.finish();
    return fixed ? "static" : moving ? "dynamic" : "reuse";
  }

  render(
    pass: ShadowPass,
    atlas: ViewAtlas,
    tile: ShadowTile,
    camera: Camera3D,
    dirty: Dirty,
    cache: boolean,
  ) {
    const fixed = this.fixed.casters;
    const moving = this.moving.casters;
    const reason = this.reason(tile, dirty, cache);
    if (!reason) return { reason, copied: 0, redraw: false };
    if (reason === "target") this.release(atlas.slots);
    const previous = this.base === "uncached" ? undefined : this.base;
    const mixed = cache && fixed.length > 0 && moving.length > 0;
    const base = mixed ? (previous ?? atlas.base(tile)) : undefined;
    const active = atlas.active;
    let copied: number;
    const redraw = reason !== "dynamic casters" || this.base === "uncached" || !(previous || base);
    if (redraw) {
      // r188 clears an attachment on its first render even after a native depth
      // copy. Seed the active tile by drawing it, then save the pristine depth.
      pass.draw(camera, active, tile, true, fixed, base ? undefined : moving);
      copied = base ? pass.copy(active, tile, base.depth, base.tile) : 0;
    } else if (previous) {
      copied = pass.copy(previous.depth, previous.tile, active, tile, this.footprint);
    } else {
      // The first moving caster enters a tile that still holds only static depth.
      copied = pass.copy(active, tile, base!.depth, base!.tile);
    }
    if (base) {
      casterFootprint((this.footprint ??= new Box3()), moving, camera, shadowExtent(tile));
      pass.draw(camera, active, tile, false, moving);
    }
    this.projection.copy(viewProjection);
    this.tile = cache ? tile : undefined;
    if (previous && !base) this.release(atlas.slots);
    this.base = mixed ? (base ?? "uncached") : undefined;
    return { reason, copied, redraw };
  }

  private reason(tile: ShadowTile, dirty: Dirty, cache: boolean) {
    if (!cache) return "disabled";
    const previous = this.tile;
    if (!previous) return "cold";
    if (
      previous.x !== tile.x ||
      previous.y !== tile.y ||
      previous.size !== tile.size ||
      previous.guard !== tile.guard
    )
      return "target";
    if (!this.projection.equals(viewProjection)) return "projection";
    if (dirty !== "reuse") return dirty + " casters";
    return undefined;
  }
}

const viewProjection = new Matrix4();
const look = new Vector3();

// All backends use +X, -X, +Y, -Y, +Z, -Z, with the same up vector at each pole.
function project(light: ShadowLight, index: number, camera: Camera3D) {
  if (light instanceof PointLight) {
    const axis = index >> 1;
    const sign = index % 2 === 0 ? 1 : -1;
    camera.position.setFromMatrixPosition(light.matrixWorld);
    camera.up.set(0, axis === 1 ? 0 : 1, axis === 1 ? -sign : 0);
    look.set(0, 0, 0).setComponent(axis, sign);
    camera.lookAt(look.add(camera.position));
    camera.updateMatrixWorld();
    light.shadow.matrix.makeTranslation(-camera.position.x, -camera.position.y, -camera.position.z);
  }
  viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const bounds =
    light.shadow instanceof CascadedShadow ? light.shadow.getFrustum(index) : casterFrustum(light);
  return bounds.setFromProjectionMatrix(
    viewProjection,
    camera.coordinateSystem,
    camera.reversedDepth,
  );
}

class ViewAtlas {
  readonly active: ShadowDepth;
  staticDepth?: ShadowDepth;
  readonly slots = new ShadowLayout();
  private readonly lights = new Map<ShadowLight, ShadowFace[]>();
  private readonly gpu: boolean;

  constructor(
    readonly camera: Camera,
    layout: ShadowLayout,
    mobile: boolean,
    private readonly ledger?: PhysicalResourceLedger,
  ) {
    this.gpu = camera.coordinateSystem === WebGPUCoordinateSystem;
    this.slots.reset(mobile ? Math.min(2048, layout.side) : layout.side, layout.guard);
    this.active = new ShadowDepth(
      layout.side,
      this.gpu,
      camera.reversedDepth,
      "spatial.shadow.atlas",
      ledger,
    );
  }

  base(tile: ShadowTile) {
    // A static-only cascade can occupy an entire quadrant of the active atlas.
    // Pack mixed projections independently so local lights can use the compact mobile cache.
    const saved = this.slots.claim(tile.size);
    if (!saved) return;
    this.staticDepth ??= new ShadowDepth(
      this.slots.side,
      this.gpu,
      this.camera.reversedDepth,
      "spatial.shadow.static",
      this.ledger,
    );
    return { depth: this.staticDepth, tile: saved };
  }

  begin(sources: readonly ShadowProjection[]) {
    for (const [light, faces] of this.lights) {
      const source = sources.find((value) => value.light === light);
      if (source?.tiles.length === faces.length) continue;
      for (const face of faces) face.release(this.slots);
      if (!source) this.detach(light);
      this.lights.delete(light);
    }
    for (const { light, tiles } of sources) {
      if (this.lights.get(light)?.length !== tiles.length)
        this.lights.set(
          light,
          tiles.map(() => new ShadowFace()),
        );
      shadowSample(light).atlas = this.active;
    }
  }

  render(
    source: ShadowProjection,
    pass: ShadowPass,
    inputs: CasterInputs,
    cache: boolean,
    diagnostic?: SpatialLightingCapture,
  ) {
    const { light, domain, entity, tiles } = source;
    const { shadow } = light;
    const { camera } = shadow;
    const view = this.camera;
    if (
      camera.coordinateSystem !== view.coordinateSystem ||
      camera.reversedDepth !== view.reversedDepth
    )
      prepareSpatialCamera(camera, view);
    light.updateMatrixWorld();
    if (!(light instanceof PointLight)) shadow.updateMatrices(light);
    const sample = shadowSample(light);
    const faces = this.lights.get(light)!;
    let staticRedrawn = false;
    let dynamicRedrawn = false;
    const stationary = diagnostic && new CasterOwners();
    const movingOwners = diagnostic && new CasterOwners();
    const updates: SpatialShadowTileDiagnostic[] | undefined = diagnostic && [];
    let copies = 0;
    let copiedBytes = 0;
    let reason: string | undefined;
    for (const [index, tile] of tiles.entries()) {
      const face = faces[index]!;
      const lens = shadow instanceof CascadedShadow ? shadow.getCamera(index) : camera;
      const bounds = project(light, index, lens);
      if (!(light instanceof PointLight) || !index) {
        const depth = sample.depth[index]!;
        depth.set(
          lens.near,
          lens.far,
          sample.radius * lens.projectionMatrix.elements[0] * 0.5,
          depth.w,
        );
      }
      const dirty = face.select(inputs.members, bounds);
      const fixed = face.fixed.casters;
      const moving = face.moving.casters;
      stationary?.add(fixed, bounds);
      movingOwners?.add(moving, bounds);
      // Directional dynamic-only batches retain their per-frame submission contract.
      const changed =
        light instanceof DirectionalLight && !fixed.length && moving.length && dirty === "reuse"
          ? "dynamic"
          : dirty;
      const before = pass.draws;
      const work = face.render(pass, this, tile, lens, changed, cache);
      if (work.reason) {
        if (!reason || work.redraw) reason = work.reason;
        if (work.redraw && fixed.length) staticRedrawn = true;
        if (moving.length) dynamicRedrawn = true;
        copiedBytes += work.copied;
        if (work.copied) copies++;
      }
      updates?.push({
        x: tile.x,
        y: tile.y,
        size: tile.size,
        guard: tile.guard,
        reason: work.reason,
        draws: pass.draws - before,
        copiedBytes: work.copied,
      });
      fixed.length = moving.length = 0;
    }
    if (!diagnostic) return;
    const fixedCount = stationary!.size;
    const movingCount = movingOwners!.size;
    diagnostic.shadow({
      domain,
      entity,
      size: tiles[0]!.size,
      faces: tiles.length,
      tiles: updates,
      near: camera.near,
      far: camera.far,
      static: !fixedCount ? "empty" : !cache ? "uncached" : staticRedrawn ? "redrawn" : "reused",
      dynamic: !movingCount ? "empty" : !cache ? "uncached" : dynamicRedrawn ? "redrawn" : "reused",
      reason,
      draws: pass.draws,
      composites: copies,
      bytes: tiles.length * tiles[0]!.size ** 2 * 4,
      staticCasters: fixedCount,
      dynamicCasters: movingCount,
    });
    const cost = diagnostic.cost;
    cost.shadowDraws = (cost.shadowDraws ?? 0) + pass.draws;
    cost.shadowTriangles = (cost.shadowTriangles ?? 0) + pass.triangles;
    cost.compositeBytes = (cost.compositeBytes ?? 0) + copiedBytes;
  }

  end() {
    if (this.slots.used) return;
    this.staticDepth?.dispose();
    this.staticDepth = undefined;
  }

  private detach(light: ShadowLight) {
    const sample = shadowSample(light);
    if (sample.atlas !== this.active) return;
    sample.atlas = undefined;
    // r188's LightsNode keys receiver bindings by the shadow node version.
    // Invalidate the retired depth view while retaining prepared materials.
    if (light.shadow.shadowNode) light.shadow.shadowNode.needsUpdate = true;
  }

  dispose() {
    this.active.dispose();
    this.staticDepth?.dispose();
    for (const light of this.lights.keys()) this.detach(light);
    this.lights.clear();
  }
}

/** Each camera owns a separate atlas so split views never invalidate one another. */
export class ShadowCache {
  private readonly views = new Map<Camera, ViewAtlas>();
  private readonly inputs = new CasterInputs();
  private readonly pass = new ShadowPass();
  private readonly used = new Set<Camera>();
  private sources: readonly ShadowProjection[] = [];
  private cache = true;
  private view?: ViewAtlas;
  private diagnostic?: SpatialLightingCapture;
  pcss = false;

  constructor(
    private readonly ledger?: PhysicalResourceLedger,
    private readonly mobile = false,
  ) {}

  get active() {
    return this.view!.active;
  }

  begin() {
    this.used.clear();
    this.view = undefined;
    this.sources = [];
    this.inputs.members.length = 0;
    this.diagnostic = undefined;
  }

  select(
    sources: readonly ShadowProjection[],
    layout: ShadowLayout,
    draws: readonly Drawable[],
    camera: Camera,
    width: number,
    height: number,
    cache: boolean,
    diagnostic?: SpatialLightingCapture,
  ) {
    this.cache = cache;
    this.pass.size.set(width, height);
    this.used.add(camera);
    this.diagnostic = diagnostic;
    this.sources = sources;
    let atlas = this.views.get(camera);
    if (!atlas || atlas.active.side !== layout.side || atlas.slots.guard !== layout.guard) {
      atlas?.dispose();
      atlas = new ViewAtlas(camera, layout, this.mobile, this.ledger);
      this.views.set(camera, atlas);
    }
    this.view = atlas;
    atlas.begin(sources);
    if (diagnostic)
      diagnostic.report.atlas = {
        size: layout.side,
        usedTexels: layout.used,
        guard: layout.guard,
        samplers: this.pcss && camera.coordinateSystem !== WebGPUCoordinateSystem ? 2 : 1,
      };
    this.inputs.collect(draws, camera, width, height);
  }

  render(renderer: Device, blit?: ShadowBlit) {
    const view = this.view!;
    this.pass.begin(renderer, !!this.diagnostic, view.camera, blit);
    try {
      try {
        for (const source of this.sources) {
          this.pass.use(source.light);
          view.render(source, this.pass, this.inputs, this.cache, this.diagnostic);
        }
      } finally {
        this.pass.end();
      }
      view.end();
      if (this.diagnostic)
        this.diagnostic.cost.shadowBytes = view.active.bytes + (view.staticDepth?.bytes ?? 0);
    } catch (error) {
      // No revision may survive a partially submitted atlas.
      this.views.delete(view.camera);
      view.dispose();
      throw error;
    }
  }

  get activeBytes() {
    let bytes = 0;
    for (const view of this.views.values()) bytes += view.active.bytes;
    return bytes;
  }

  get cachedBytes() {
    let bytes = 0;
    for (const view of this.views.values()) bytes += view.staticDepth?.bytes ?? 0;
    return bytes;
  }

  backfillResources() {
    for (const view of this.views.values()) {
      view.active.track();
      view.staticDepth?.track();
    }
  }

  end() {
    for (const [camera, view] of this.views) {
      if (this.used.has(camera)) continue;
      view.dispose();
      this.views.delete(camera);
    }
  }

  dispose() {
    this.begin();
    this.end();
    this.pass.dispose();
  }
}
