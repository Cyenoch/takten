import type { EntityId, World } from "@takten/ecs";
import type { FoliageProfile3D } from "@takten/graphics3d";
import {
  DoubleSide,
  BufferGeometry,
  InstancedBufferAttribute,
  MeshBasicMaterial,
  MeshStandardMaterial,
  InstancedMesh,
  Mesh,
  SkinnedMesh,
  Vector3,
  WebGLRenderer,
  type Matrix4,
  type Camera,
  type Frustum,
  type Object3D,
  type Scene,
  type Sphere,
} from "three";
import { DrawOrder, type BatchStats, type PhysicalResourceLedger } from "@takten/render";
import { Crowds, crowdLayout, type CrowdDevice } from "./crowd";
import { GeometryBatches, geometryLayout } from "./geometryBatch";
import { destinationMode } from "./blend";
import { weightedMaterial } from "./transparency";
import { ParticleBatch, type ParticleRow } from "./particleBatch";
import type { ProgramBinding } from "./programs";
import { batchModelPath } from "./batchSource";
import { isOcclusionReveal } from "./occlusion";
import { bindLitMap, litMaps, type SurfaceBinding } from "./materials";
import type { TerrainDraw } from "./terrain";
import type { ReflectionProbes } from "./reflectionProbes";
import { bindFoliageMesh, foliageMeshes, restoreFoliageBounds } from "./landscape";

export interface Drawable {
  readonly playback?: import("./vertexAnimation").VertexPlayback;
  readonly plane?: import("./water").PlaneSurface;
  readonly foliage?: FoliageProfile3D;
  readonly detailCoverage?: number;
  /** A separate ordered mask for the light raster while a caster fades or changes level. */
  readonly casterMask?: { fade: number; detail: number };
  /** Keep stationary casters independent of moving instances in the same view. */
  staticCaster?: boolean;
  staticGeometry?: boolean;
  occluder?: boolean;
  mark?: import("./cutaway").Mark;
  silhouette?: import("./silhouettes").Silhouette;
  readonly edgeShadow?: boolean;
  /** Original occurrences behind an instanced color draw. */
  readonly members?: readonly Member[];
  readonly root: Object3D;
  readonly layer: number;
  readonly surface: SurfaceBinding | ProgramBinding | undefined;
  readonly grounds?: readonly { mesh: Mesh; surface: ProgramBinding | SurfaceBinding }[];
  readonly billboard?: { width: number; height: number; angle?: number };
  readonly beamAxis?: Vector3;
  readonly targets?: readonly Mesh[];
  readonly terrain?: TerrainDraw;
  readonly heightfield?: boolean;
  displacedBounds?: Sphere;
}

export type BatchSource = Drawable &
  ({ readonly root: Mesh } | { readonly parts: readonly { mesh: Mesh }[] });

export interface Member {
  readonly matrix?: readonly number[];
  readonly world?: World;
  readonly entity: EntityId;
  readonly mesh: Mesh;
  readonly draw: Drawable;
}

interface OpaquePart extends Member {
  readonly bounds: Sphere;
  mark?: Drawable["mark"];
  silhouette?: Drawable["silhouette"];
  key?: string;
}

export interface RetainedParts {
  opaque?: OpaquePart[];
}

type TransparentMember = ParticleRow | (Member & { depth: number; order: number; reason?: string });

const x = new Vector3();
const y = new Vector3();
const z = new Vector3();

// Three's instance normal transform assumes orthogonal columns. Its face winding is shared by the draw.
export function hasShear(matrix: Matrix4): boolean {
  x.setFromMatrixColumn(matrix, 0).normalize();
  y.setFromMatrixColumn(matrix, 1).normalize();
  z.setFromMatrixColumn(matrix, 2).normalize();
  return Math.abs(x.dot(y)) > 1e-6 || Math.abs(x.dot(z)) > 1e-6 || Math.abs(y.dot(z)) > 1e-6;
}

const cellSize = 32;

function litReceiver(mesh: Mesh) {
  return (
    mesh.material instanceof MeshStandardMaterial || "isMeshStandardNodeMaterial" in mesh.material
  );
}

function cellKey(key: string, mesh: Mesh, matrix: readonly number[] = mesh.matrixWorld.elements) {
  if (!litReceiver(mesh)) return key;
  return (
    key +
    "/cell/" +
    Math.round(matrix[12]! / cellSize) +
    "/" +
    Math.round(matrix[13]! / cellSize) +
    "/" +
    Math.round(matrix[14]! / cellSize)
  );
}

function writeInstances(batch: InstancedMesh, members: Member[], relative: boolean): void {
  // Keep the common translation in Three's double-precision model matrix.
  // A 32 m cell keeps nearby float32 instance offsets within 1 µm of their source.
  const anchor = members[0]!;
  const origin = batch.position;
  const m = anchor.matrix ?? anchor.mesh.matrixWorld.elements;
  if (relative) {
    origin.set(
      Math.round(m[12]! / cellSize) * cellSize,
      Math.round(m[13]! / cellSize) * cellSize,
      Math.round(m[14]! / cellSize) * cellSize,
    );
    batch.updateMatrixWorld(true);
  }
  const attribute = batch.instanceMatrix;
  const entities: EntityId[] = batch.userData.entities;
  entities.length = members.length;
  const coverage = batch.geometry.getAttribute("tkCoverage");
  let first = members.length;
  let last = -1;
  for (let index = 0; index < members.length; index++) {
    const { mesh, entity, draw, matrix } = members[index]!;
    // An imported mesh can parent a separate, visible primitive. Layers only
    // suppress this mesh, whereas visible=false would prune the entire subtree.
    if (mesh === draw.root) mesh.visible = false;
    else mesh.layers.disableAll();
    entities[index] = entity;
    if (batch.instanceColor && draw.surface && !("program" in draw.surface)) {
      const tint = draw.surface.material.color;
      const values = batch.instanceColor.array;
      const offset = 3 * index;
      if (
        values[offset] !== Math.fround(tint.r) ||
        values[offset + 1] !== Math.fround(tint.g) ||
        values[offset + 2] !== Math.fround(tint.b)
      ) {
        batch.setColorAt(index, tint);
        batch.instanceColor.needsUpdate = true;
      }
    }
    if (coverage && draw.surface && !("program" in draw.surface)) {
      const { opacity, alphaTest } = draw.surface.material;
      if (
        coverage.getX(index) !== Math.fround(opacity) ||
        coverage.getY(index) !== Math.fround(alphaTest)
      ) {
        coverage.setXY(index, opacity, alphaTest);
        coverage.needsUpdate = true;
      }
    }
    const values = matrix ?? mesh.matrixWorld.elements;
    const start = index * 16;
    const tx = Math.fround(values[12]! - origin.x);
    const ty = Math.fround(values[13]! - origin.y);
    const tz = Math.fround(values[14]! - origin.z);
    let changed =
      attribute.array[start + 12] !== tx ||
      attribute.array[start + 13] !== ty ||
      attribute.array[start + 14] !== tz;
    for (let j = 0; j < 12 && !changed; j++)
      changed = attribute.array[start + j] !== Math.fround(values[j]!);
    if (changed) {
      attribute.array.set(values, start);
      attribute.array[start + 12] = tx;
      attribute.array[start + 13] = ty;
      attribute.array[start + 14] = tz;
      first = Math.min(first, index);
      last = index;
    }
  }
  if (last !== -1) {
    // A culled batch may span multiple updates before Three uploads it.
    const previous = attribute.updateRanges[0];
    const start = Math.min(first * 16, previous?.start ?? Infinity);
    const end = Math.max((last + 1) * 16, previous ? previous.start + previous.count : 0);
    attribute.clearUpdateRanges();
    attribute.addUpdateRange(start, end - start);
    attribute.needsUpdate = true;
  }
  if (last !== -1 || batch.count !== members.length || !batch.boundingSphere) {
    batch.count = members.length;
    // Once a view needs tight bounds, refresh Three's existing storage in place.
    if (batch.boundingBox) batch.computeBoundingBox();
    batch.computeBoundingSphere();
  }
}

interface Batch {
  mesh: InstancedMesh;
  base?: MeshBasicMaterial | MeshStandardMaterial;
  coverage?: InstancedBufferAttribute;
  id?: number;
  reallocations: number;
  lowFrames: number;
  lastFrame: number;
  uploads: number;
  submitted: number;
  initialized: boolean;
}

// Three r188 calls onAfterRender for WebGPU shadow draws. WebGL emits only
// onAfterShadow for that pass. Count each submission once, including shadow-only batches.
function observeSubmissions(mesh: Mesh, submitted: () => void) {
  const { onAfterRender, onAfterShadow } = mesh;
  mesh.onAfterRender = (...args) => {
    onAfterRender.apply(mesh, args);
    if (!isOcclusionReveal(args[3])) submitted();
  };
  mesh.onAfterShadow = (...args) => {
    onAfterShadow.apply(mesh, args);
    if (args[0] instanceof WebGLRenderer) submitted();
  };
  return () => {
    mesh.onAfterRender = onAfterRender;
    mesh.onAfterShadow = onAfterShadow;
  };
}

function fallback(mesh: Mesh, draw: Drawable, device?: CrowdDevice) {
  if (draw.plane) return "view-dependent plane";
  if (
    mesh instanceof SkinnedMesh &&
    !draw.playback &&
    (!device ||
      draw.foliage ||
      !mesh.skeleton.bones.length ||
      mesh.skeleton.bones.length * 4 > device.maxTextureSize ||
      !crowdLayout(mesh.geometry, device, false))
  )
    return "skinning";
  if (mesh instanceof InstancedMesh) return "imported instances";
  if (draw.detailCoverage) return "detail transition";
  if (draw.casterMask) return "caster fade";
  if (mesh.morphTargetInfluences && !draw.playback) return "morph targets";
  if (Array.isArray(mesh.material)) return "material groups";
  if (destinationMode.has(mesh.material)) return "destination copy";
  if (draw.surface && "program" in draw.surface && mesh.material === draw.surface.material)
    return "custom program";
  if (draw.grounds?.some((ground) => ground.mesh === mesh)) return "custom program";
  if (
    mesh.material.transparent &&
    mesh.material.side === DoubleSide &&
    !mesh.material.forceSinglePass
  )
    return "two-sided multipass";
  if (draw.playback) return;
  if (mesh.matrixWorld.determinant() <= 0) return "reflected or singular transform";
  if (hasShear(mesh.matrixWorld)) return "shear";
  return undefined;
}

function batchMark(draw: Drawable, view?: BatchView) {
  const { mark } = draw;
  if (!view || !mark) return mark;
  // Projectors are selected against the batch bounds. Joining two rooms can
  // pull in a normal map or extra samplers that neither receiver needs.
  const receivesDecals = draw.layer < 32 && (view.decalReceivers & (1 << draw.layer)) !== 0;
  return receivesDecals || view.cutaway?.(mark.group) ? mark : undefined;
}

function compatibility(mesh: Mesh, draw: Drawable, mark: Drawable["mark"], layout?: string) {
  if (Array.isArray(mesh.material))
    throw new Error("[render-pixi] material groups require individual submission");
  const surface = draw.surface;
  const material =
    surface && !("program" in surface) && mesh === draw.root && mesh.material === surface.material
      ? surface.layout
      : mesh.material.id;
  return [
    mark && JSON.stringify(mark),
    draw.foliage && foliageMeshes.get(mesh)?.profile.key,
    draw.heightfield,
    layout ?? mesh.geometry.id,
    layout ? mesh.material.id : material,
    // A built-in replacement can withhold the entire model while its maps are
    // pending or the current view is writing one of them.
    mesh !== draw.root && surface && !("program" in surface) && surface.handles.some(Boolean)
      ? surface.handles
      : undefined,
    draw.layer,
    mesh.layers.mask,
    mesh.castShadow,
    mesh.castShadow && draw.staticCaster,
    mesh.receiveShadow,
    draw.edgeShadow,
    draw.silhouette?.color,
    draw.silhouette?.opacity,
  ].join("/");
}

interface BatchView {
  readonly frustum: Frustum;
  readonly cutaway?: (group: number) => boolean;
  readonly decalReceivers: number;
}

/** Each set owns the buffers for one World or one ordered camera pass. */
export class Instances {
  private readonly candidates: TransparentMember[] = [];
  private readonly ordered: TransparentMember[] = [];
  private readonly weighted: ParticleRow[] = [];
  private readonly runs = new Map<string, number>();
  private readonly sortRows = (index: number, rank: number) => {
    this.ordered[rank - 1] = this.candidates[index]!;
  };
  private readonly groupAdditive = (index: number, rank: number) => {
    this.candidates[rank - 1] = this.ordered[index]!;
  };
  private transparentOrder?: DrawOrder;
  private readonly groups = new Map<string, Member[]>();
  private readonly batches = new Map<string, Batch>();
  private geometry?: GeometryBatches;
  private crowds?: Crowds;
  private readonly individual = new Set<Drawable>();
  private readonly separate: { draw: Drawable; mesh: Mesh; reason: string; submitted: number }[] =
    [];
  private frame = 0;
  private relative = false;
  private reflections?: ReflectionProbes;
  private view?: BatchView;
  constructor(
    private readonly scene: Scene,
    private readonly ledger?: PhysicalResourceLedger,
    private readonly crowdDevice?: CrowdDevice,
  ) {}

  beginFrame(frame: number, view?: BatchView, probes = false, reflections?: ReflectionProbes) {
    this.reflections = reflections?.volumes.length ? reflections : undefined;
    this.relative = probes || !!this.reflections;
    this.view = view;
    this.frame = frame;
    this.groups.clear();
    this.individual.clear();
    this.separate.length = 0;
    this.geometry?.hide();
    for (const { mesh } of this.batches.values()) mesh.visible = false;
  }

  // Keep mixed hierarchies on the ordinary path, including their fallback diagnostics.
  private prepareOpaque(entity: EntityId, draw: BatchSource): OpaquePart[] {
    if (!("parts" in draw)) return [];
    const parts: OpaquePart[] = [];
    for (const { mesh } of draw.parts) {
      if (
        !mesh.frustumCulled ||
        "boundingSphere" in mesh ||
        Array.isArray(mesh.material) ||
        mesh.material.transparent ||
        fallback(mesh, draw)
      )
        return [];
      // Match Frustum.intersectsObject for a rigid mesh without object-local bounds.
      if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
      const bounds = mesh.geometry.boundingSphere!.clone().applyMatrix4(mesh.matrixWorld);
      const matrix = mesh.matrixWorld.elements.slice();
      parts.push({ entity, mesh, draw, world: draw.root.userData.world, bounds, matrix });
    }
    return parts;
  }

  tryAddOpaque(entity: EntityId, draw: BatchSource, retained: RetainedParts): boolean {
    const parts = (retained.opaque ??= this.prepareOpaque(entity, draw));
    if (!parts.length) return false;
    draw.root.visible = false;
    const view = this.view!;
    for (const part of parts) {
      // An earlier batch may have disabled the original mesh or used it as a caster.
      part.mesh.castShadow = false;
      part.mesh.layers.set(0);
      if (!view.frustum.intersectsSphere(part.bounds)) continue;
      const mark = batchMark(part.draw, view);
      if (!part.key || mark !== part.mark || part.silhouette !== part.draw.silhouette) {
        part.key = compatibility(part.mesh, part.draw, mark);
        part.mark = mark;
        part.silhouette = part.draw.silhouette;
      }
      this.group(part.key, part);
    }
    return true;
  }

  add(entity: EntityId, draw: BatchSource): void {
    draw.root.visible = false;
    if ("parts" in draw) {
      for (const [index, { mesh }] of draw.parts.entries()) this.addMesh(entity, draw, mesh, index);
    } else this.addMesh(entity, draw, draw.root);
  }

  private addMesh(entity: EntityId, draw: Drawable, mesh: Mesh, index = 0): void {
    if (mesh.geometry.index?.count === 0) return;
    if (!Array.isArray(mesh.material) && mesh.material.transparent) {
      this.individual.add(draw);
      if (draw.root !== mesh)
        this.separate.push({
          draw,
          mesh,
          reason: fallback(mesh, draw) ?? "model hierarchy",
          submitted: 0,
        });
      return;
    }
    const reason = fallback(mesh, draw, this.crowdDevice);
    if (reason) {
      this.separate.push({ draw, mesh, reason, submitted: 0 });
      this.individual.add(draw);
      return;
    }
    // Test the original sphere before merging distant rooms into one instance bound.
    // Shadow casters and cross-view batches need their full set of groups.
    const view = mesh.castShadow ? undefined : this.view;
    if (view && !draw.playback && mesh.frustumCulled && !view.frustum.intersectsObject(mesh))
      return;
    const key = compatibility(mesh, draw, batchMark(draw, view));
    const world = draw.root.userData.world;
    if (draw.playback) {
      const vertex = {
        index,
        image: draw.playback.animation.parts[index]!,
        playback: draw.playback,
      };
      const part = {
        entity,
        mesh,
        draw,
        world,
        matrix: draw.root.matrixWorld.elements,
        vertex,
        cellSize: this.relative && litReceiver(mesh) ? cellSize : 0,
      };
      (this.crowds ??= new Crowds(this.crowdDevice!)).add(this.partition(key, part), part);
    } else if (mesh instanceof SkinnedMesh) {
      const part = {
        entity,
        mesh,
        draw,
        world,
        cellSize: this.relative && litReceiver(mesh) ? cellSize : 0,
      };
      (this.crowds ??= new Crowds(this.crowdDevice!)).add(this.partition(key, part), part);
    } else this.group(key, { entity, mesh, draw, world });
  }

  private partition(key: string, member: Member) {
    if (this.relative) key = cellKey(key, member.mesh, member.matrix);
    if (this.reflections && litReceiver(member.mesh))
      key = this.reflections.batchKey(
        key,
        member.mesh,
        member.matrix,
        member.draw.playback?.bounds,
      );
    return key;
  }

  private group(key: string, member: Member) {
    key = this.partition(key, member);
    let group = this.groups.get(key);
    if (!group) this.groups.set(key, (group = []));
    group.push(member);
  }

  private collectTransparentMeshes(
    draw: Drawable,
    camera: Camera,
    originalOrder: Map<Mesh, number>,
    inView: (mesh: Mesh) => boolean,
  ) {
    const { root } = draw;
    if (!root.visible) return;
    root.traverseVisible((mesh) => {
      if (!(mesh instanceof Mesh)) return;
      const blended = Array.isArray(mesh.material)
        ? mesh.material.some((m) => m.transparent && m.visible)
        : mesh.material.transparent && mesh.material.visible;
      if (!blended || !mesh.layers.test(camera.layers) || !inView(mesh)) return;
      const { entity, world } = root.userData;
      const reason =
        fallback(mesh, draw) ??
        (root !== mesh ? "model hierarchy" : draw.displacedBounds ? "displaced bounds" : undefined);
      if (!originalOrder.has(mesh)) originalOrder.set(mesh, mesh.renderOrder);
      if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
      const depth = z
        .copy(mesh.geometry.boundingSphere!.center)
        .applyMatrix4(mesh.matrixWorld)
        .applyMatrix4(camera.matrixWorldInverse).z;
      this.candidates.push({
        draw,
        mesh,
        entity: entity ?? mesh.id,
        world,
        depth,
        order: originalOrder.get(mesh)!,
        reason,
      });
    });
  }

  /** Assign explicit order before collapsing runs. A separate mesh, even in another
   * World or model, is a barrier between otherwise compatible instances. */
  transparent(
    draws: readonly Drawable[],
    camera: Camera,
    game: World,
    originalOrder: Map<Mesh, number>,
    inView: (mesh: Mesh) => boolean,
    frustum: Frustum,
    spans: Drawable[],
    particleBatches = Infinity,
    wboit = false,
  ) {
    const { candidates, weighted, runs } = this;
    weighted.length = 0;
    runs.clear();
    candidates.length = 0;
    let additiveOnly = true;
    let additiveBindings = 0;
    for (const draw of draws) {
      if (draw instanceof ParticleBatch) {
        if (wboit && weightedMaterial(draw.surface.material)) {
          draw.collect(camera, frustum, weighted);
          continue;
        }
        const before = candidates.length;
        draw.collect(camera, frustum, candidates);
        if (before !== candidates.length) {
          if (draw.additive) additiveBindings++;
          else additiveOnly = false;
        }
        continue;
      }
      const before = candidates.length;
      this.collectTransparentMeshes(draw, camera, originalOrder, inView);
      if (before !== candidates.length) additiveOnly = false;
    }
    // Additive particles commute with each other, but a normal surface between them is a barrier.
    let ordered = candidates;
    if (!additiveOnly && candidates.length > 1) {
      const order = (this.transparentOrder ??= new DrawOrder());
      order.clear();
      for (const member of candidates) {
        const part = "batch" in member ? member.index : member.mesh.id;
        order.add(
          member.depth,
          member.order,
          Number(member.world !== game),
          member.entity,
          part,
          0,
          0,
        );
      }
      ordered = this.ordered;
      order.sort(this.sortRows);
      // Regroup additive emitters only between consecutive non-additive surfaces.
      // Otherwise overlapping bursts alternate draws even on the same side of glass.
      if (additiveBindings > 1) {
        order.clear();
        let section = 0;
        for (const member of ordered) {
          if ("batch" in member && member.batch.additive)
            order.add(section, 0, member.entity, Number(member.reflected), 0, 0, 0);
          else order.add(section++, 1, 0, 0, 0, 0, 0);
        }
        order.sort(this.groupAdditive);
        ordered = candidates;
      }
    }
    for (let i = 0; i < weighted.length;) {
      const row = weighted[i]!;
      i = row.batch.submit(i, row.reflected, weighted, spans, particleBatches > 0);
      particleBatches--;
    }
    let last: string | undefined;
    let run: Member[];
    for (let i = 0; i < ordered.length; i++) {
      const member = ordered[i]!;
      if ("batch" in member) {
        i = member.batch.submit(i, member.reflected, ordered, spans, particleBatches > 0) - 1;
        particleBatches--;
        last = undefined;
        continue;
      }
      const { mesh, draw, world, reason } = member;
      mesh.renderOrder = i + 1;
      if (reason) {
        if (world && draw.root === mesh) this.separate.push({ draw, mesh, reason, submitted: 0 });
        last = undefined;
        continue;
      }
      const domain = !world ? "particle/" : world === game ? "game/" : "presentation/";
      let key = domain + compatibility(mesh, draw, draw.mark);
      if (this.relative) key = cellKey(key, mesh);
      if (this.reflections && litReceiver(mesh)) key = this.reflections.batchKey(key, mesh);
      if (key !== last) {
        const index = runs.get(key) ?? 0;
        runs.set(key, index + 1);
        run = [];
        this.groups.set(key + "/" + index, run);
        last = key;
      }
      run!.push(member);
    }
    // Keep the scratch arrays, but let a retired emitter and its buffers be collected.
    this.ordered.length = weighted.length = candidates.length = 0;
  }

  finish(
    draws: Drawable[],
    onCreate: (mesh: Mesh) => void,
    mode: "multiDraw" | "webgpu" | "webgl2" = "webgl2",
  ): void {
    for (const [key, batch] of this.batches) {
      if ((this.groups.get(key)?.length ?? 0) < 2) this.drop(key, batch);
    }
    for (const [key, members] of this.groups) {
      const { mesh, draw, world } = members[0]!;
      const count = members.length;
      if (count === 1) {
        if (!Array.isArray(mesh.material) && mesh.material.transparent) {
          this.separate.push({ draw, mesh, reason: "transparent order or layout", submitted: 0 });
          continue;
        }
        const layout =
          draw.staticGeometry &&
          !draw.terrain &&
          !draw.foliage &&
          !draw.billboard &&
          !draw.grounds &&
          !(draw.surface && "program" in draw.surface) &&
          geometryLayout(mesh.geometry);
        if (layout) {
          const mark = batchMark(draw, mesh.castShadow ? undefined : this.view);
          const key = compatibility(mesh, draw, mark, layout);
          (this.geometry ??= new GeometryBatches()).add(
            this.partition(key, members[0]!),
            members[0]!,
          );
        } else this.individual.add(draw);
        continue;
      }
      let batch = this.batches.get(key);
      const tint =
        draw.surface &&
        !("program" in draw.surface) &&
        mesh === draw.root &&
        (batch?.mesh.instanceColor ||
          members.some((member) => member.mesh.material !== mesh.material))
          ? draw.surface
          : undefined;
      let reallocations = 0;
      if (batch) {
        const capacity = batch.mesh.instanceMatrix.count;
        if (batch.lastFrame !== this.frame)
          batch.lowFrames = count <= capacity / 2 ? batch.lowFrames + 1 : 0;
        if (count > capacity || batch.lowFrames >= 120 || (tint && !batch.mesh.instanceColor)) {
          reallocations = batch.reallocations + 1;
          this.drop(key, batch);
          batch = undefined;
        }
      }
      if (!batch) {
        let capacity = 2;
        while (capacity < count) capacity *= 2;
        // Only a batch with independent tint/fade needs a private attribute layout.
        const geometry = tint ? new BufferGeometry() : mesh.geometry;
        const coverage = tint
          ? new InstancedBufferAttribute(new Float32Array(capacity * 2), 2)
          : undefined;
        if (coverage) {
          geometry.setIndex(mesh.geometry.index);
          for (const [name, attribute] of Object.entries(mesh.geometry.attributes))
            geometry.setAttribute(name, attribute);
          geometry.setAttribute("tkCoverage", coverage);
          geometry.setDrawRange(mesh.geometry.drawRange.start, mesh.geometry.drawRange.count);
        }
        const instanced = new InstancedMesh(geometry, mesh.material, capacity);
        if (tint) instanced.setColorAt(0, tint.material.color);
        instanced.layers.mask = mesh.layers.mask;
        instanced.castShadow = mesh.castShadow;
        instanced.receiveShadow = mesh.receiveShadow;
        instanced.userData = { world, entities: [], sourceGeometry: mesh.geometry };
        onCreate(instanced);
        this.scene.add(instanced);
        const created: Batch = {
          mesh: instanced,
          coverage,
          base: tint?.material.clone(),
          lowFrames: 0,
          lastFrame: this.frame,
          reallocations,
          uploads: 0,
          submitted: 0,
          initialized: false,
        };
        observeSubmissions(instanced, () => {
          created.submitted++;
          if (!created.initialized) instanced.instanceMatrix.clearUpdateRanges();
          created.initialized = true;
        });
        this.batches.set(key, created);
        batch = created;
      }
      const instance = batch.mesh;
      // A custom program belongs to its selected slot. The other model parts
      // still instance with their original materials.
      let surface = draw.surface && "program" in draw.surface ? undefined : draw.surface;
      if (batch.base && tint) {
        const base = batch.base;
        base.color.setHex(0xffffff);
        base.opacity = 1;
        base.alphaTest = 0;
        if (tint.material.transparent) {
          if (base.map !== tint.material.map) base.needsUpdate = true;
          base.map = tint.material.map;
          if (base instanceof MeshStandardMaterial && tint.material instanceof MeshStandardMaterial)
            for (const name of litMaps) bindLitMap(base, name, tint.material[name]);
        }
        surface = { ...tint, material: base };
      }
      instance.material = batch.base ?? mesh.material;
      const attribute = instance.instanceMatrix;
      const colorVersion = instance.instanceColor?.version;
      const coverageVersion = batch.coverage?.version;
      if (this.ledger?.tracking && !this.ledger.isLive(batch.id))
        batch.id = this.ledger.create({
          resourceClass: "buffer",
          owner: "spatial.instances:" + key,
          bytes:
            attribute.array.byteLength +
            (instance.instanceColor?.array.byteLength ?? 0) +
            (batch.coverage?.array.byteLength ?? 0),
        });
      batch.lastFrame = this.frame;
      batch.submitted = 0;
      const plant = draw.foliage && foliageMeshes.get(mesh);
      if (plant) restoreFoliageBounds(instance);
      writeInstances(instance, members, this.relative && litReceiver(mesh));
      if (plant) bindFoliageMesh(instance, plant.profile);
      batch.uploads = batch.initialized
        ? (attribute.updateRanges[0]?.count ?? 0) * 4
        : attribute.array.byteLength;
      if (
        instance.instanceColor &&
        (!batch.initialized || instance.instanceColor.version !== colorVersion)
      )
        batch.uploads += instance.instanceColor.array.byteLength;
      if (batch.coverage && (!batch.initialized || batch.coverage.version !== coverageVersion))
        batch.uploads += batch.coverage.array.byteLength;
      instance.userData.modelInstance = draw.root.userData.modelInstance;
      const source = draw.root.userData.particles;
      instance.userData.particles = source;
      if (source && this.ledger?.tracking) {
        const sources = (instance.userData.particleSources ??= new Set());
        sources.clear();
        for (const member of members) {
          const other = member.draw.root.userData.particles;
          if (other && other !== source) sources.add(other);
        }
      }
      instance.renderOrder = mesh.renderOrder;
      instance.visible = true;
      draws.push({
        foliage: draw.foliage,
        heightfield: draw.heightfield,
        staticCaster: draw.staticCaster,
        mark: draw.mark,
        edgeShadow: draw.edgeShadow,
        root: instance,
        members,
        layer: draw.layer,
        surface,
      });
    }
    this.crowds?.finish(
      this.scene,
      this.frame,
      this.ledger,
      draws,
      ({ draw, mesh }) => {
        this.individual.add(draw);
        this.separate.push({ draw, mesh, reason: "skinning", submitted: 0 });
      },
      onCreate,
    );
    this.geometry?.finish(
      this.scene,
      this.frame,
      mode === "multiDraw",
      mode === "webgpu",
      this.ledger,
      draws,
      this.individual,
      onCreate,
      ({ draw, mesh }) => {
        this.individual.add(draw);
        this.separate.push({ draw, mesh, reason: "geometry capacity", submitted: 0 });
      },
    );
    for (const draw of this.individual) draws.push(draw);
    this.individual.clear();
  }

  backfillResources() {
    this.geometry?.track();
    this.crowds?.track();
  }

  observeFallbacks() {
    const restore: (() => void)[] = [];
    for (const item of this.separate) {
      item.submitted = 0;
      if (!item.draw.root.visible || !item.mesh.visible) continue;
      restore.push(observeSubmissions(item.mesh, () => item.submitted++));
    }
    return () => {
      for (const reset of restore) reset();
    };
  }

  report(out: BatchStats[]) {
    this.geometry?.report(out);
    this.crowds?.report(out);
    for (const [key, batch] of this.batches) {
      const { mesh, submitted, uploads, reallocations } = batch;
      if (mesh.visible)
        out.push({
          key,
          model: batchModelPath(this.groups.get(key)!),
          capacity: mesh.instanceMatrix.count,
          instances: mesh.count,
          draws: submitted,
          reallocations,
          uploadedBytes: submitted ? uploads : 0,
        });
      if (submitted) {
        batch.uploads = 0;
        batch.submitted = 0;
      }
    }
    for (const { draw, reason, submitted } of this.separate)
      if (draw.root.visible)
        out.push({
          key: String(draw.root.userData.entity ?? draw.root.id),
          model: draw.root.userData.modelInstance?.path,
          capacity: 1,
          instances: 1,
          draws: submitted,
          reallocations: 0,
          uploadedBytes: 0,
          fallback: reason,
        });
  }

  hide() {
    this.geometry?.hide();
    this.crowds?.hide();
    for (const { mesh } of this.batches.values()) mesh.visible = false;
  }

  private drop(key: string, batch: Batch) {
    batch.mesh.removeFromParent();
    // Detach Three's WebGPU render objects while they can still identify borrowed attributes.
    batch.mesh.dispose();
    if (batch.coverage) {
      const geometry = batch.mesh.geometry;
      geometry.setIndex(null);
      for (const name of Object.keys(geometry.attributes))
        if (name !== "tkCoverage") geometry.deleteAttribute(name);
      geometry.dispose();
      batch.base?.dispose();
    }
    if (batch.id !== undefined) this.ledger?.release(batch.id);
    this.batches.delete(key);
  }

  dispose(): void {
    this.geometry?.dispose();
    this.crowds?.dispose();
    for (const [key, batch] of this.batches) this.drop(key, batch);
    this.groups.clear();
    this.individual.clear();
    this.separate.length = 0;
  }
}
