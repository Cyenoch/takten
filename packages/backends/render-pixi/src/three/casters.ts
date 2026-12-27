import {
  BufferGeometry,
  type Camera,
  Frustum,
  InstancedMesh,
  type LightShadow,
  Matrix4,
  type Object3D,
  Plane,
  Sphere,
  type Vector3,
} from "three";

const matrix = new Matrix4();
const member = new Sphere();
const distances = new Float64Array(6);
const receivers = new Frustum();

// Synchronous scratch. Cascades replace the two depth planes for each slice.
export function receiverFrustum(camera: Camera) {
  return receivers.setFromProjectionMatrix(
    matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    camera.coordinateSystem,
    camera.reversedDepth,
  );
}

// WebGL asks LightShadow for its frustum. WebGPU projects the same camera through
// the drawing pipeline. Neither a view nor a render target owns these bounds.
export const casterFrustums = new WeakMap<Camera, CasterFrustum>();

export function casterFrustum(shadow: LightShadow) {
  const current = casterFrustums.get(shadow.camera);
  if (current) return current;
  const projection = shadow.getFrustum.bind(shadow);
  const bounds = new CasterFrustum(shadow.camera);
  shadow.getFrustum = () => bounds.copy(projection());
  return bounds;
}

/** Intersect the light projection with the receiver volume swept towards the light. */
export class CasterFrustum extends Frustum {
  private readonly hull: Plane[] = [];
  private count = 0;

  constructor(camera: Camera) {
    super();
    casterFrustums.set(camera, this);
  }

  private addPlane() {
    return (this.hull[this.count++] ??= new Plane());
  }

  extrude(view: Frustum, light: Vector3, local: boolean, padding: number) {
    this.count = 0;
    const planes = view.planes;
    for (let i = 0; i < 6; i++) {
      const p = planes[i]!;
      distances[i] = local ? p.distanceToPoint(light) : p.normal.dot(light);
    }
    for (let i = 0; i < 6; i++) {
      const a = distances[i]!;
      if (a < 0) continue;
      const p = planes[i]!;
      this.addPlane().copy(p).constant += padding;
      // At a silhouette edge a positive combination of the incident planes
      // contains the whole slice and passes through the light (or its direction).
      if (!a) continue;
      for (let j = 0; j < 6; j++) {
        const b = distances[j]!;
        // Three stores opposing faces in adjacent pairs.
        if (b >= 0 || j === (i ^ 1)) continue;
        const q = planes[j]!;
        const edge = this.addPlane();
        const t = a / (a - b);
        edge.normal.lerpVectors(p.normal, q.normal, t);
        edge.constant = p.constant + (q.constant - p.constant) * t;
        edge.normalize().constant += padding;
      }
    }
  }

  clearReceivers() {
    this.count = 0;
  }

  override intersectsSphere(sphere: Sphere) {
    if (!super.intersectsSphere(sphere)) return false;
    for (let i = 0; i < this.count; i++) {
      if (this.hull[i]!.distanceToPoint(sphere.center) < -sphere.radius) return false;
    }
    return true;
  }

  override intersectsObject(object: Object3D) {
    if (!super.intersectsObject(object)) return false;
    // Only Instances' rigid batches have a shared, undeformed local sphere.
    // Their union can span the entire map with no member near this light.
    if (
      !(object instanceof InstancedMesh) ||
      !(object.userData.sourceGeometry instanceof BufferGeometry)
    )
      return true;
    const sphere = object.geometry.boundingSphere;
    if (!sphere) return true;
    for (let i = 0; i < object.count; i++) {
      object.getMatrixAt(i, matrix);
      member.copy(sphere).applyMatrix4(matrix).applyMatrix4(object.matrixWorld);
      if (this.intersectsSphere(member)) return true;
    }
    return false;
  }
}
