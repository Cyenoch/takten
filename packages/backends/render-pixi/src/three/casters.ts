import {
  PointLight,
  BufferGeometry,
  type Camera,
  Frustum,
  InstancedMesh,
  LightShadow,
  Matrix4,
  type Object3D,
  type OrthographicCamera,
  type PerspectiveCamera,
  Plane,
  Sphere,
  SpotLight,
  type DirectionalLight,
  Vector3,
} from "three";
import { crowds } from "./crowd";
import { foliageMeshes } from "./landscape";

const matrix = new Matrix4();
const spotAxis = new Vector3();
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

class ProjectedShadow<T extends Camera> extends LightShadow<T> {
  readonly casters = new CasterFrustum(this.camera);

  override getFrustum() {
    return this.casters.copy(super.getFrustum());
  }
}

class SunShadow extends ProjectedShadow<OrthographicCamera> {
  readonly isDirectionalLightShadow = true;
}

class PointShadow extends ProjectedShadow<PerspectiveCamera> {
  readonly isPointLightShadow = true;
}

class SpotShadow extends ProjectedShadow<PerspectiveCamera> {
  readonly isSpotLightShadow = true;
  focus = 1;
  aspect = 1;

  override updateMatrices(light: SpotLight) {
    const camera = this.camera;
    // Keep the cotangent representable even for a subnormal authored cone.
    const fov = (360 / Math.PI) * Math.max(1e-6, light.angle * this.focus);
    const aspect = (this.mapSize.x / this.mapSize.y) * this.aspect;
    const far = light.distance || camera.far;
    if (camera.fov !== fov || camera.aspect !== aspect || camera.far !== far) {
      camera.fov = fov;
      camera.aspect = aspect;
      camera.far = far;
      camera.updateProjectionMatrix();
    }
    // Three perturbs the viewing direction when it is parallel to up. That offset
    // can push the center of a narrow cone completely outside its shadow map.
    camera.position.setFromMatrixPosition(light.matrixWorld);
    spotAxis.setFromMatrixPosition(light.target.matrixWorld).sub(camera.position).normalize();
    if (Math.abs(spotAxis.y) > 0.999) camera.up.set(0, 0, 1);
    else camera.up.set(0, 1, 0);
    super.updateMatrices(light);
  }
}

export function casterFrustum(light: DirectionalLight | PointLight | SpotLight) {
  const current = casterFrustums.get(light.shadow.camera);
  if (current) return current;
  const previous = light.shadow;
  const shadow =
    light instanceof SpotLight
      ? new SpotShadow(light.shadow.camera)
      : light instanceof PointLight
        ? new PointShadow(light.shadow.camera)
        : new SunShadow(light.shadow.camera);
  shadow.bias = previous.bias;
  shadow.normalBias = previous.normalBias;
  shadow.mapSize.copy(previous.mapSize);
  shadow.radius = previous.radius;
  shadow.intensity = previous.intensity;
  shadow.filterNode = previous.filterNode;
  light.shadow = shadow;
  return shadow.casters;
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
      crowds.has(object) ||
      !(object.userData.sourceGeometry instanceof BufferGeometry)
    )
      return true;
    for (let i = 0; i < object.count; i++) if (this.intersectsInstance(object, i)) return true;
    return false;
  }

  private intersectsInstance(object: InstancedMesh, index: number) {
    const sphere = object.geometry.boundingSphere;
    if (!sphere) return true;
    object.getMatrixAt(index, matrix);
    member.copy(sphere).applyMatrix4(matrix).applyMatrix4(object.matrixWorld);
    member.radius += foliageMeshes.get(object)?.profile.padding ?? 0;
    return this.intersectsSphere(member);
  }
}
