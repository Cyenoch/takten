import type { SpatialOcclusionDiagnostic } from "@takten/render";
import {
  BackSide,
  DoubleSide,
  Frustum,
  InstancedMesh,
  Matrix4,
  Mesh,
  SkinnedMesh,
  Vector3,
  Vector4,
  type Box3,
  type Camera,
  type Material,
  type Side,
} from "three";
import { crowds } from "./crowd";
import { minSpatialNdc } from "./depth";
import type { Drawable } from "./instances";
import { OcclusionBatches } from "./occlusion";

const width = 128;
const height = 72;
const triangleLimit = 512;
const epsilon = 0.00001;

function solid(material: Material) {
  return (
    !material.transparent &&
    !("displacementMap" in material && material.displacementMap) &&
    !material.alphaHash &&
    !material.alphaTest &&
    !material.alphaToCoverage &&
    !material.stencilWrite &&
    !material.clippingPlanes?.length
  );
}

/** The CPU raster needs actual solid triangles, even for members of a packed draw.
 * GPU crowd skinning and baked node motion only provide a conservative test bound. */
function solidGeometry(draw: Drawable, mesh: Mesh) {
  return (
    !draw.mark &&
    !draw.foliage &&
    !draw.detailCoverage &&
    !draw.playback &&
    !draw.displacedBounds &&
    !mesh.morphTargetInfluences?.length &&
    !(mesh instanceof SkinnedMesh) &&
    !crowds.has(mesh)
  );
}

function edge(a: Vector3, b: Vector3, p: Vector3) {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

/** One current-camera raster. A texel is valid only if every point inside it is covered. */
export class SoftwareOcclusion {
  private readonly levels = Array.from(
    { length: 8 },
    (_, level) => new Float32Array((width >> level) * Math.ceil(height / 2 ** level)),
  );
  private readonly batches = new OcclusionBatches();
  private readonly projection = new Matrix4();
  private readonly model = new Matrix4();
  private readonly transform = new Matrix4();
  private readonly frustum = new Frustum();
  private readonly clip = new Vector4();
  private readonly corners = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
  private readonly edges = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
  private readonly hidden: Mesh[] = [];
  private readonly masks: number[] = [];
  private minimum = -1;
  private reversed = false;
  private guardX = 0;
  private guardY = 0;
  private triangles = 0;

  /** A smaller value is nearer, including on EXT_clip_control devices. */
  private depth() {
    const z = this.clip.z / this.clip.w;
    return this.reversed ? 1 - z : (z - this.minimum) / (1 - this.minimum);
  }

  private project(mesh: Mesh, index: number, out: Vector3) {
    mesh.getVertexPosition(index, out);
    const p = this.clip.set(out.x, out.y, out.z, 1).applyMatrix4(this.transform);
    if (!(p.w > 0 && p.z > this.minimum * p.w && p.z < p.w)) return false;
    out.set((p.x / p.w + 1) * (width / 2), (p.y / p.w + 1) * (height / 2), this.depth());
    return true;
  }

  private raster(count: number, sign: number) {
    let minX = width,
      minY = height,
      maxX = 0,
      maxY = 0,
      far = 0;
    for (let i = 0; i < count; i++) {
      const a = this.corners[i]!;
      const b = this.corners[(i + 1) % count]!;
      minX = Math.min(a.x, minX);
      maxX = Math.max(a.x, maxX);
      minY = Math.min(a.y, minY);
      maxY = Math.max(a.y, maxY);
      far = Math.max(far, a.z);
      // Evaluate the worst corner of the cell against each directed edge.
      const x = sign * (a.y - b.y);
      const y = sign * (b.x - a.x);
      const inset = Math.abs(x) * this.guardX + Math.abs(y) * this.guardY;
      this.edges[i]!.set(x, y, Math.min(0, x) + Math.min(0, y) - x * a.x - y * a.y - inset);
    }
    const grid = this.levels[0]!;
    const x0 = Math.max(0, Math.floor(minX));
    const y0 = Math.max(0, Math.floor(minY));
    const x1 = Math.min(width, Math.ceil(maxX));
    const y1 = Math.min(height, Math.ceil(maxY));
    for (let y = y0; y < y1; y++) {
      cell: for (let x = x0; x < x1; x++) {
        for (let i = 0; i < count; i++) {
          const e = this.edges[i]!;
          if (e.x * x + e.y * y + e.z <= 0) continue cell;
        }
        const index = y * width + x;
        grid[index] = Math.min(grid[index]!, far);
      }
    }
  }

  private add(mesh: Mesh, matrix: Matrix4, side: Side) {
    const { index, drawRange } = mesh.geometry;
    const available = index?.count ?? mesh.geometry.getAttribute("position").count;
    const end = Math.min(available, drawRange.start + drawRange.count);
    const front = matrix.determinant() < 0 !== (side === BackSide) ? -1 : 1;
    this.transform.multiplyMatrices(this.projection, matrix);
    for (let i = drawRange.start; i + 2 < end && this.triangles < triangleLimit; i += 3) {
      const a = this.corners[0]!,
        b = this.corners[1]!,
        c = this.corners[2]!,
        d = this.corners[3]!;
      this.triangles++;
      const ia = index ? index.getX(i) : i;
      const ib = index ? index.getX(i + 1) : i + 1;
      const ic = index ? index.getX(i + 2) : i + 2;
      if (!this.project(mesh, ia, a) || !this.project(mesh, ib, b) || !this.project(mesh, ic, c))
        continue;
      const area = edge(a, b, c);
      if (!area || (side !== DoubleSide && area * front <= 0)) continue;
      const sign = Math.sign(area);
      // Three planes, box faces and terrain cells share a diagonal. Test the
      // union only for a reversed common edge and consistent projected winding.
      let paired = false;
      if (index && i + 5 < end && this.triangles < triangleLimit) {
        for (let j = 0; j < 3; j++) {
          const u = index.getX(i + 3 + j);
          const v = index.getX(i + 3 + ((j + 1) % 3));
          if (u === ib && v === ia) {
            this.corners[0] = b;
            this.corners[1] = c;
            this.corners[2] = a;
          } else if (u === ic && v === ib) {
            this.corners[0] = c;
            this.corners[1] = a;
            this.corners[2] = b;
          } else if (u !== ia || v !== ic) continue;
          paired =
            this.project(mesh, index.getX(i + 3 + ((j + 2) % 3)), d) &&
            edge(this.corners[0]!, this.corners[2]!, d) * sign > 0;
          break;
        }
      }
      if (paired) {
        this.triangles++;
        i += 3;
      }
      this.raster(paired ? 4 : 3, sign);
    }
  }

  private occluders(draw: Drawable, mesh: Mesh) {
    const { material } = mesh;
    if (
      Array.isArray(material) ||
      !solid(material) ||
      !solidGeometry(draw, mesh) ||
      (mesh.frustumCulled && !this.frustum.intersectsObject(mesh))
    )
      return;
    const members = draw.members;
    if (!members) {
      if ((draw.occluder || draw.heightfield) && !(mesh instanceof InstancedMesh))
        this.add(mesh, mesh.matrixWorld, material.side);
      return;
    }
    for (let i = 0; i < members.length && this.triangles < triangleLimit; i++) {
      const member = members[i]!;
      const part = member.draw;
      if (
        !(part.occluder || part.heightfield) ||
        !solidGeometry(part, member.mesh) ||
        Array.isArray(member.mesh.material) ||
        !solid(member.mesh.material)
      )
        continue;
      if (mesh instanceof InstancedMesh) {
        mesh.getMatrixAt(i, this.model);
        this.model.premultiply(mesh.matrixWorld);
      } else if (member.matrix) this.model.fromArray(member.matrix);
      else this.model.copy(member.mesh.matrixWorld);
      this.add(member.mesh, this.model, material.side);
    }
  }

  private reduce() {
    let rows = height;
    for (let level = 1; level < this.levels.length; level++) {
      const source = this.levels[level - 1]!;
      const grid = this.levels[level]!;
      const stride = width >> (level - 1);
      let out = 0;
      for (let y = 0; y < rows; y += 2) {
        let a = y * stride;
        let b = Math.min(y + 1, rows - 1) * stride;
        for (let x = 0; x < stride; x += 2, a += 2, b += 2)
          grid[out++] = Math.max(source[a]!, source[a + 1]!, source[b]!, source[b + 1]!);
      }
      rows = (rows + 1) >> 1;
    }
  }

  private covered({ min, max }: Box3) {
    let x0 = width - 1,
      x1 = 0,
      y0 = height - 1,
      y1 = 0,
      near = 1;
    for (let i = 0; i < 8; i++) {
      const p = this.clip
        .set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z, 1)
        .applyMatrix4(this.projection);
      if (p.w <= 0 || (this.reversed ? p.z >= p.w : p.z <= this.minimum * p.w)) return false;
      const x = (p.x / p.w + 1) * (width / 2);
      const y = (p.y / p.w + 1) * (height / 2);
      x0 = Math.min(x0, x - this.guardX);
      y0 = Math.min(y0, y - this.guardY);
      x1 = Math.max(x1, x + this.guardX);
      y1 = Math.max(y1, y + this.guardY);
      near = Math.min(near, this.depth());
    }
    x0 = Math.max(0, Math.floor(x0));
    y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(width - 1, Math.floor(x1));
    y1 = Math.min(height - 1, Math.floor(y1));
    let level = 0;
    while (x1 - x0 > 1 || y1 - y0 > 1) {
      x0 >>= 1;
      x1 >>= 1;
      y0 >>= 1;
      y1 >>= 1;
      level++;
    }
    const grid = this.levels[level]!;
    const stride = width >> level;
    return (
      near - epsilon >
      Math.max(
        grid[y0 * stride + x0]!,
        grid[y0 * stride + x1]!,
        grid[y1 * stride + x0]!,
        grid[y1 * stride + x1]!,
      )
    );
  }

  select(draws: readonly Drawable[], camera: Camera, w: number, h: number, measure: boolean) {
    this.minimum = minSpatialNdc(camera);
    this.reversed = camera.reversedDepth;
    this.guardX = width / (8 * w);
    this.guardY = height / (8 * h);
    this.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projection, camera.coordinateSystem, this.reversed);
    this.levels[0]!.fill(1);
    this.triangles = 0;
    this.batches.collect(draws, camera);
    const { rows } = this.batches;
    for (let i = 0; i < rows.length && this.triangles < triangleLimit; i++) {
      const row = rows[i]!;
      this.occluders(row.draw, row.mesh);
    }
    let members = 0;
    if (this.triangles) {
      this.reduce();
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        if (!this.frustum.intersectsBox(row.bounds) || !this.covered(row.bounds)) continue;
        members += row.members;
        this.masks[this.hidden.length] = row.mesh.layers.mask;
        this.hidden.push(row.mesh);
        // Layer filtering keeps descendants and their independent visibility intact.
        row.mesh.layers.disableAll();
      }
    }
    if (!measure) return undefined;
    return {
      mode: "software",
      testedBatches: rows.length,
      occludedBatches: this.hidden.length,
      occludedMembers: members,
    } satisfies SpatialOcclusionDiagnostic;
  }

  restore() {
    for (let i = 0; i < this.hidden.length; i++) this.hidden[i]!.layers.mask = this.masks[i]!;
    this.hidden.length = 0;
  }
}
