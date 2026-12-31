import type { PhysicalResourceLedger, SpatialOcclusionDiagnostic } from "@takten/render";
import {
  BatchedMesh,
  Box3,
  InstancedMesh,
  LessEqualDepth,
  Mesh,
  SkinnedMesh,
  type BufferGeometry,
  type Camera,
  type Object3D,
  type RenderTarget,
  type Scene,
  type Texture,
} from "three";
import type { IndirectStorageBufferAttribute } from "three/webgpu";
import type { DiagnosticSession } from "../diagnostics";
import type { DepthPyramid, DepthReducer } from "./hiz";
import type { Drawable } from "./instances";
import { foliageMeshes } from "./landscape";

// Both native commands invoke Three's callbacks, even with zero instances.
// Attribute identity follows the binding across views and shared geometries.
export const revealCommands = new WeakSet<IndirectStorageBufferAttribute>();

export function isOcclusionReveal(geometry: BufferGeometry) {
  const commands = geometry.getIndirect();
  return commands !== null && revealCommands.has(commands);
}

interface OcclusionBatch {
  readonly mesh: Mesh;
  readonly bounds: Box3;
  draw: Drawable;
  members: number;
  previous: number;
  slot: number;
  view: number;
}

/** Keep the AABB in world space. Model and crowd bounds follow the sampled pose. */
function batchBounds(mesh: Mesh & { boundingBox?: Box3 | null }, out: Box3) {
  const owner =
    mesh instanceof InstancedMesh || mesh instanceof BatchedMesh || mesh instanceof SkinnedMesh
      ? mesh
      : mesh.geometry;
  if (!mesh.boundingBox && !owner.boundingBox) owner.computeBoundingBox();
  out.copy(mesh.boundingBox ?? owner.boundingBox!).applyMatrix4(mesh.matrixWorld);
  const foliage = foliageMeshes.get(mesh);
  if (foliage) out.expandByScalar(foliage.profile.padding);
}

/** A single entry covers one material and all its instance attributes or packed ranges. */
export class OcclusionBatches {
  private readonly records = new WeakMap<Object3D, OcclusionBatch>();
  private camera!: Camera;
  private draw!: Drawable;
  private view = 0;
  readonly rows: OcclusionBatch[] = [];

  private readonly visit = (mesh: Object3D) => {
    if (!(mesh instanceof Mesh) || !mesh.layers.test(this.camera.layers)) return;
    const { material, geometry } = mesh;
    if (
      Array.isArray(material) ||
      !material.visible ||
      material.transparent ||
      !material.depthWrite ||
      !material.depthTest ||
      material.depthFunc !== LessEqualDepth ||
      material.polygonOffset ||
      material.stencilWrite ||
      ("wireframe" in material && material.wireframe) ||
      ("displacementMap" in material && material.displacementMap) ||
      geometry.indirect ||
      !geometry.hasAttribute("position") ||
      (mesh instanceof InstancedMesh && !mesh.count)
    )
      return;
    const draw = this.draw;
    // A user vertex program has no certified motion envelope.
    if (draw.surface && "program" in draw.surface && (!draw.targets || draw.targets.includes(mesh)))
      return;
    if (draw.grounds)
      for (let i = 0; i < draw.grounds.length; i++) {
        const ground = draw.grounds[i]!;
        if (ground.mesh === mesh && "program" in ground.surface) return;
      }
    let row = this.records.get(mesh);
    if (!row) {
      row = { mesh, bounds: new Box3(), draw, members: 0, slot: -1, previous: -1, view: -1 };
      this.records.set(mesh, row);
    }
    if (row.view === this.view) return;
    if (draw.terrain) row.bounds.copy(draw.terrain.bounds);
    else batchBounds(mesh, row.bounds);
    if (row.bounds.isEmpty()) return;
    row.previous = row.view === this.view - 1 ? row.slot : -1;
    row.slot = this.rows.length;
    row.view = this.view;
    row.draw = draw;
    row.members = draw.members?.length ?? (mesh instanceof InstancedMesh ? mesh.count : 1);
    this.rows.push(row);
  };

  collect(draws: readonly Drawable[], camera: Camera) {
    this.view++;
    this.camera = camera;
    this.rows.length = 0;
    for (let i = 0; i < draws.length; i++) {
      const draw = draws[i]!;
      if (
        draw.plane ||
        draw.displacedBounds ||
        draw.beamAxis ||
        draw.billboard ||
        draw.root.userData.particles ||
        !draw.root.visible
      )
        continue;
      this.draw = draw;
      draw.root.traverseVisible(this.visit);
    }
  }

  entry(mesh: Object3D) {
    const row = this.records.get(mesh);
    return row?.view === this.view ? row : undefined;
  }
}

export interface GpuOcclusion<T extends RenderTarget> {
  readonly batches: OcclusionBatches;
  render(
    scene: Scene,
    camera: Camera,
    target: T,
    hierarchy: DepthPyramid<T>,
    reducer: DepthReducer<T>,
    ledger?: PhysicalResourceLedger,
    diagnostic?: DiagnosticSession,
    nearest?: Texture,
  ): SpatialOcclusionDiagnostic | undefined;
  track(ledger: PhysicalResourceLedger): void;
  dispose(ledger?: PhysicalResourceLedger): void;
}
