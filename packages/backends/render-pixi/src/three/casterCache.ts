import type { PhysicalResourceLedger, SpatialLightingCapture } from "@takten/render";
import {
  Box3,
  DepthTexture,
  Matrix4,
  PointLight,
  RedFormat,
  RenderTarget,
  SpotLight,
  Vector3,
  WebGLRenderTarget,
  WebGLRenderer,
  WebGPUCoordinateSystem,
  type Camera,
  type PerspectiveCamera,
  type Scene,
} from "three";
import type { Renderer } from "three/webgpu";
import type { DiagnosticSession } from "../diagnostics";
import type { Drawable } from "./instances";
import { CasterInputs, type Caster } from "./casterInputs";
import { casterFootprint } from "./casterFootprint";
import { casterFrustum, type CasterFrustum } from "./casters";
import { ShadowPass } from "./casterPass";
import { prepareSpatialCamera } from "./depth";

type Local = PointLight | SpotLight;
type Device = WebGLRenderer | Renderer;
type Dirty = "static" | "dynamic" | "reuse";

/** Count one caster per World and full entity ID, even across cube faces and mesh parts. */
class CasterOwners {
  private readonly worlds = new Map<object, Set<number>>();
  private readonly other = new Set<object>();

  add(casters: readonly Caster[]) {
    for (const { root } of casters) {
      const { world, entity, entities } = root.userData;
      if (!world || (entity === undefined && !entities)) {
        this.other.add(root);
        continue;
      }
      let ids = this.worlds.get(world);
      if (!ids) this.worlds.set(world, (ids = new Set()));
      if (entities) for (const id of entities) ids.add(id);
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

  add(caster: Caster) {
    const index = this.casters.length;
    if (this.revisions[index] !== caster.revision) {
      this.revisions[index] = caster.revision;
      this.changed = true;
    }
    this.casters.push(caster);
  }

  finish() {
    const changed = this.changed || this.revisions.length !== this.casters.length;
    this.revisions.length = this.casters.length;
    this.changed = false;
    return changed;
  }
}

/** Keep the last combined result in Three's map. Only mixed faces need a second depth image. */
export class ShadowFace {
  readonly fixed = new Members();
  readonly moving = new Members();
  private base?: RenderTarget;
  private footprint?: Box3;
  private allocation?: number;

  constructor(private readonly ledger?: PhysicalResourceLedger) {}

  select(members: readonly Caster[], bounds: CasterFrustum): Dirty {
    this.fixed.casters.length = this.moving.casters.length = 0;
    for (const caster of members) {
      const { mesh } = caster;
      if (mesh.frustumCulled && !mesh.intersectsFrustum(bounds)) continue;
      (caster.stationary ? this.fixed : this.moving).add(caster);
    }
    const fixed = this.fixed.finish();
    const moving = this.moving.finish();
    return fixed ? "static" : moving ? "dynamic" : "reuse";
  }

  get bytes() {
    return this.base ? this.base.width * this.base.height * (4 + this.base.textures.length) : 0;
  }

  render(
    pass: ShadowPass,
    camera: PerspectiveCamera,
    target: RenderTarget,
    index: number,
    action: "uncached" | "static" | "dynamic",
  ) {
    const { renderer } = pass;
    const { width: size } = target;
    const fixed = this.fixed.casters;
    const moving = this.moving.casters;
    if (action === "uncached" || !fixed.length) {
      if (this.base) this.release();
      pass.draw(camera, target, index, true, fixed, moving);
      return 0;
    }

    let copied = 0;
    if (action === "static") pass.draw(camera, target, index, true, fixed);
    else if (this.base) copied = copyDepth(renderer, this.base, 0, target, index, this.footprint);

    if (!moving.length) {
      if (this.base) this.release();
      return copied;
    }

    // On first entry the combined map still holds pristine stationary depth.
    if (action === "static" || !this.base) {
      if (this.base && this.base.width !== size) this.release();
      if (!this.base) {
        const depthTexture = new DepthTexture(size, size, target.depthTexture!.type);
        this.base =
          renderer instanceof WebGLRenderer
            ? new WebGLRenderTarget(size, size, { format: RedFormat, depthTexture })
            : new RenderTarget(size, size, { count: 0, depthTexture });
        this.track();
      }
      copied = copyDepth(renderer, target, index, this.base, 0);
    }
    if (renderer instanceof WebGLRenderer)
      casterFootprint((this.footprint ??= new Box3()), moving, camera, size);
    pass.draw(camera, target, index, false, moving);
    return copied;
  }

  track() {
    const { ledger } = this;
    if (this.base && ledger?.tracking && !ledger.isLive(this.allocation))
      this.allocation = ledger.create({
        resourceClass: "target",
        owner: "spatial.shadow.static",
        pass: "world3D",
        bytes: this.bytes,
      });
  }

  release() {
    if (this.allocation !== undefined) this.ledger?.release(this.allocation);
    this.allocation = undefined;
    this.base?.dispose();
    this.base = undefined;
    this.footprint = undefined;
  }
}

const copyRegion = new Box3(new Vector3(), new Vector3());
const copyOrigin = new Vector3();

/** A depth copy must cover a whole WebGPU subresource. WebGL's texture copy only supports 2D targets. */
export function copyDepth(
  renderer: Device,
  from: RenderTarget,
  layer: number,
  to: RenderTarget,
  targetLayer: number,
  pixels?: Box3,
) {
  const { width, height } = from;
  if (renderer instanceof WebGLRenderer) {
    if (pixels?.isEmpty()) return 0;
    const x = pixels?.min.x ?? 0;
    const y = pixels?.min.y ?? 0;
    const right = pixels?.max.x ?? width;
    const top = pixels?.max.y ?? height;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const { state } = renderer;
    renderer.setRenderTarget(from as WebGLRenderTarget, layer);
    const source = state.getBoundFramebuffer(gl.DRAW_FRAMEBUFFER);
    renderer.setRenderTarget(to as WebGLRenderTarget, targetLayer);
    const read = state.getBoundFramebuffer(gl.READ_FRAMEBUFFER);
    state.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
    try {
      gl.blitFramebuffer(x, y, right, top, x, y, right, top, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    } finally {
      state.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
    }
    return (right - x) * (top - y) * 4;
  } else {
    copyRegion.min.z = layer;
    copyRegion.max.set(width, height, layer + 1);
    copyOrigin.z = targetLayer;
    renderer.copyTextureToTexture(from.depthTexture!, to.depthTexture!, copyRegion, copyOrigin);
    return width * height * 4;
  }
}

const viewProjection = new Matrix4();
const look = new Vector3();

// Match the cube convention of WebGLShadowMap and PointShadowNode, including the two pole faces.
function project(light: Local, index: number) {
  const { camera, matrix } = light.shadow;
  if (light instanceof PointLight) {
    const gpu = camera.coordinateSystem === WebGPUCoordinateSystem;
    const up = gpu ? 1 : -1;
    const axis = index >> 1;
    const sign = index % 2 === 0 ? 1 : -1;
    camera.position.setFromMatrixPosition(light.matrixWorld);
    camera.up.set(0, axis === 1 ? 0 : up, axis === 1 ? -sign * up : 0);
    look.set(0, 0, 0).setComponent(axis, gpu && axis === 0 ? -sign : sign);
    camera.lookAt(look.add(camera.position));
    camera.updateMatrixWorld();
    matrix.makeTranslation(-camera.position.x, -camera.position.y, -camera.position.z);
  } else {
    light.shadow.updateMatrices(light);
  }
  return casterFrustum(light).setFromProjectionMatrix(
    viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    camera.coordinateSystem,
    camera.reversedDepth,
  );
}

export interface LocalProjection {
  readonly light: Local;
  readonly domain: number;
  readonly entity: number;
}

class ShadowMap {
  readonly faces: ShadowFace[];
  private readonly projection = new Matrix4();
  private target?: RenderTarget;
  private resident?: RenderTarget;
  private allocation?: number;
  private size = 0;

  constructor(
    readonly source: LocalProjection,
    private readonly ledger?: PhysicalResourceLedger,
  ) {
    this.faces = Array.from(
      { length: source.light instanceof PointLight ? 6 : 1 },
      () => new ShadowFace(ledger),
    );
  }

  private readonly releaseTarget = () => {
    this.resident?.removeEventListener("dispose", this.releaseTarget);
    this.resident = undefined;
    if (this.allocation !== undefined) this.ledger?.release(this.allocation);
    this.allocation = undefined;
    this.target = undefined;
  };

  track() {
    const target = this.source.light.shadow.map;
    if (!target) return 0;
    if (this.resident !== target) {
      this.releaseTarget();
      this.resident = target;
      target.addEventListener("dispose", this.releaseTarget);
    }
    const bytes =
      this.faces.length * target.width * target.height * (4 + target.textures.length * 4);
    if (this.ledger?.tracking && !this.ledger.isLive(this.allocation))
      this.allocation = this.ledger.create({
        resourceClass: "target",
        owner: "spatial.shadow.local",
        pass: "world3D",
        bytes,
      });
    return bytes;
  }

  dispose() {
    this.releaseTarget();
    for (const face of this.faces) face.release();
  }

  render(
    renderer: Device,
    pass: ShadowPass,
    inputs: CasterInputs,
    view: Camera,
    cache: boolean,
    diagnostic?: SpatialLightingCapture,
    scene?: Scene,
  ) {
    const { light, domain, entity } = this.source;
    const { shadow } = light;
    const { camera } = shadow;
    const size = shadow.mapSize.x;
    const target = shadow.map!;
    target.setSize(size, size);
    if (
      camera.coordinateSystem !== view.coordinateSystem ||
      camera.reversedDepth !== view.reversedDepth
    )
      prepareSpatialCamera(camera, view);
    light.updateMatrixWorld();
    const bounds = project(light, 0);
    const reason = !cache
      ? "disabled"
      : !this.target
        ? "cold"
        : this.target !== target || this.size !== size
          ? "target"
          : !this.projection.equals(viewProjection)
            ? "projection"
            : undefined;
    // A failed or partial render must force a fresh projection on the next visit.
    this.target = undefined;
    this.projection.copy(viewProjection);
    this.size = size;
    let staticRedrawn = false;
    let dynamicRedrawn = false;
    const stationary = diagnostic && new CasterOwners();
    const movingOwners = diagnostic && new CasterOwners();
    let copies = 0;
    let copiedBytes = 0;
    let change: Dirty = "reuse";
    let bytes = this.track();
    pass.begin(renderer, scene, !!diagnostic, view);
    try {
      for (let i = 0; i < this.faces.length; i++) {
        const face = this.faces[i]!;
        if (i) project(light, i);
        const dirty = face.select(inputs.members, bounds);
        const fixed = face.fixed.casters.length;
        const moving = face.moving.casters.length;
        stationary?.add(face.fixed.casters);
        movingOwners?.add(face.moving.casters);
        const action = !cache ? "uncached" : reason ? "static" : dirty;
        if (action !== "reuse") {
          if (dirty === "static" || change === "reuse") change = dirty;
          if (action === "static" && fixed) staticRedrawn = true;
          if (moving) dynamicRedrawn = true;
          const copied = face.render(pass, camera, target, i, action);
          copiedBytes += copied;
          if (copied) copies++;
        }
        bytes += face.bytes;
        // Retain revisions across views, never retired model hierarchies or texture owners.
        face.fixed.casters.length = face.moving.casters.length = 0;
      }
    } finally {
      pass.end();
    }
    if (cache) this.target = target;
    if (!diagnostic) return;
    const fixedCount = stationary!.size;
    const movingCount = movingOwners!.size;
    diagnostic.shadow({
      domain,
      entity,
      size,
      faces: this.faces.length,
      near: camera.near,
      far: camera.far,
      static: !fixedCount ? "empty" : !cache ? "uncached" : staticRedrawn ? "redrawn" : "reused",
      dynamic: !movingCount ? "empty" : !cache ? "uncached" : dynamicRedrawn ? "redrawn" : "reused",
      reason:
        reason ??
        (change === "static"
          ? "static casters"
          : change === "dynamic"
            ? "dynamic casters"
            : undefined),
      draws: pass.draws,
      composites: copies,
      bytes,
      staticCasters: fixedCount,
      dynamicCasters: movingCount,
    });
    const cost = diagnostic.cost;
    cost.shadowDraws = (cost.shadowDraws ?? 0) + pass.draws;
    cost.shadowTriangles = (cost.shadowTriangles ?? 0) + pass.triangles;
    cost.compositeBytes = (cost.compositeBytes ?? 0) + copiedBytes;
    cost.shadowBytes = (cost.shadowBytes ?? 0) + bytes;
  }
}

/** One native final map per admitted light. Views can share only identical submitted coverage. */
export class ShadowCache {
  session?: DiagnosticSession;
  private readonly maps = new Map<Local, ShadowMap>();
  private readonly inputs = new CasterInputs();
  private readonly pass = new ShadowPass();
  private readonly used = new Set<Local>();
  private readonly active: ShadowMap[] = [];
  private cache = true;
  private view?: Camera;
  private diagnostic?: SpatialLightingCapture;

  constructor(private readonly ledger?: PhysicalResourceLedger) {}

  begin() {
    this.used.clear();
    this.view = undefined;
    this.active.length = this.inputs.members.length = 0;
    this.diagnostic = undefined;
  }

  select(
    sources: readonly LocalProjection[],
    draws: readonly Drawable[],
    view: Camera,
    width: number,
    height: number,
    cache: boolean,
    diagnostic?: SpatialLightingCapture,
  ) {
    this.cache = cache;
    this.pass.size.set(width, height);
    this.view = view;
    this.diagnostic = diagnostic;
    this.active.length = 0;
    for (const source of sources) {
      const { light } = source;
      this.used.add(light);
      let map = this.maps.get(light);
      if (!map) this.maps.set(light, (map = new ShadowMap(source, this.ledger)));
      this.active.push(map);
    }
    this.inputs.collect(draws, view, width, height);
  }

  renderGL(renderer: WebGLRenderer) {
    for (const map of this.active) {
      const { light } = map.source;
      this.pass.prepareGL(renderer, light);
      map.render(renderer, this.pass, this.inputs, this.view!, this.cache, this.diagnostic);
    }
  }

  renderGPU(renderer: Renderer, scene: Scene, light: Local) {
    const start = this.session?.timestampSlot();
    this.maps
      .get(light)!
      .render(renderer, this.pass, this.inputs, this.view!, this.cache, this.diagnostic, scene);
    if (start !== undefined && this.diagnostic)
      this.session!.recordShadow(start, this.diagnostic.cost);
  }

  get bytes() {
    let bytes = 0;
    for (const map of this.maps.values()) for (const face of map.faces) bytes += face.bytes;
    return bytes;
  }

  backfillResources() {
    for (const map of this.maps.values()) {
      map.track();
      for (const face of map.faces) face.track();
    }
  }

  end() {
    for (const [light, map] of this.maps) {
      if (this.used.has(light)) continue;
      map.dispose();
      this.maps.delete(light);
    }
  }

  dispose() {
    this.begin();
    this.end();
    this.pass.dispose();
  }
}
