import type { ComponentSnapshot } from "@takten/ecs";
import type { PlanarReflection3D } from "@takten/graphics3d";
import type { PhysicalResourceLedger, QualityTier, View3D } from "@takten/render";
import {
  HalfFloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
  Matrix4,
  Plane,
  Vector3,
  Vector4,
  type Frustum,
  type Mesh,
  type OrthographicCamera,
  type PerspectiveCamera,
  type RenderTarget,
  type Sphere,
} from "three";
import { minSpatialNdc, spatialDepthTexture } from "./depth";
import type { TargetFactory } from "./hiz";
import { bytesOf, ViewAttachments } from "./measure";
import type { SurfaceTargets } from "./surface";

type Lens = OrthographicCamera | PerspectiveCamera;
const axis = new Vector3();
const clipping = new Plane();
const equation = new Vector4();
const opposite = new Vector4();

/** Start with a disposable or reset copy of the source lens. Return false at a grazing singularity. */
export function reflectCamera(camera: Lens, plane: Plane, bias: number): boolean {
  const distance = plane.distanceToPoint(camera.position);
  if (Math.abs(distance) <= 1e-6) return false;
  const { matrix, matrixWorldInverse, projectionMatrix, projectionMatrixInverse } = camera;
  camera.position.addScaledVector(plane.normal, -2 * distance);
  // Reflect local X a second time. Projective texture coordinates handle the horizontal flip,
  // keeping the camera right-handed and every material's normal winding intact.
  for (let i = 0; i < 3; i++) {
    axis.setFromMatrixColumn(camera.matrixWorld, i).reflect(plane.normal);
    if (i === 0) axis.negate();
    axis.toArray(matrix.elements, i * 4);
  }
  matrix.setPosition(camera.position);
  camera.quaternion.setFromRotationMatrix(matrix);
  camera.updateMatrixWorld(true);
  const p = projectionMatrix.elements;
  p[8] *= -1;
  p[12] *= -1;
  projectionMatrixInverse.copy(projectionMatrix).invert();
  clipping.copy(plane);
  if (distance < 0) clipping.negate();
  clipping.constant -= bias;
  clipping.applyMatrix4(matrixWorldInverse);
  const { normal, constant } = clipping;
  equation.set(normal.x, normal.y, normal.z, constant);
  const near = camera.reversedDepth ? 1 : minSpatialNdc(camera);
  const far = camera.reversedDepth ? 0 : 1;
  opposite
    .set(Math.sign(normal.x), Math.sign(normal.y), far, 1)
    .applyMatrix4(projectionMatrixInverse);
  const denominator = equation.dot(opposite);
  if (!(denominator > 1e-6) || (p[15] === 1 && Math.abs(normal.z) <= 1e-6)) return false;
  // Require z = near*w on the plane and z = far*w at the opposite frustum corner.
  // The fourth row differs for perspective and orthographic lenses.
  equation.multiplyScalar((far - near) / denominator);
  p[2] = near * p[3] + equation.x;
  p[6] = near * p[7] + equation.y;
  p[10] = near * p[11] + equation.z;
  p[14] = near * p[15] + equation.w;
  projectionMatrixInverse.copy(projectionMatrix).invert();
  return true;
}

export type PlanarSettings = ComponentSnapshot<typeof PlanarReflection3D.schema>;
export interface PlanarReceiver {
  readonly mesh: Mesh;
  readonly plane: Plane;
  readonly bounds: Sphere;
  readonly water?: object;
  readonly settings?: PlanarSettings;
}

export interface PlanarView {
  readonly receiver: PlanarReceiver;
  readonly view: View3D;
  readonly key: string;
  readonly camera: Lens;
}

export function selectPlanars(
  receivers: readonly PlanarReceiver[],
  view: View3D,
  eye: Lens,
  frustum: Frustum,
  tier: QualityTier,
  key: string,
  resetCamera: (key: string) => Lens,
) {
  const selected: PlanarView[] = [];
  if (tier === "low") return selected;
  const candidates = [];
  for (const receiver of receivers) {
    const { mesh, settings } = receiver;
    if (!settings) continue;
    if (
      receiver.water ? !frustum.intersectsSphere(receiver.bounds) : !frustum.intersectsObject(mesh)
    )
      continue;
    const distance = axis.setFromMatrixPosition(mesh.matrixWorld).distanceTo(eye.position);
    if (settings.maxDistance && distance > settings.maxDistance) continue;
    candidates.push({ receiver, settings, distance });
  }
  candidates.sort(
    (a, b) =>
      b.settings.priority - a.settings.priority ||
      a.distance - b.distance ||
      a.receiver.mesh.userData.entity - b.receiver.mesh.userData.entity,
  );
  for (const { receiver, settings } of candidates) {
    const name = key + "/planar/" + selected.length;
    const camera = resetCamera(name);
    if (!reflectCamera(camera, receiver.plane, settings.clipBias)) continue;
    const m = camera.matrixWorld.elements;
    selected.push({
      key: name,
      camera,
      receiver,
      view: {
        ...view,
        layerMask: view.layerMask & settings.layerMask,
        transparency: "sorted",
        pose: {
          m00: m[0],
          m01: m[4],
          m02: m[8],
          m03: m[12],
          m10: m[1],
          m11: m[5],
          m12: m[9],
          m13: m[13],
          m20: m[2],
          m21: m[6],
          m22: m[10],
          m23: m[14],
        },
      },
    });
    if (selected.length === (tier === "high" ? 2 : 1)) break;
  }
  return selected;
}

class Capture<T extends RenderTarget> {
  readonly target: T;
  readonly attachments = new ViewAttachments();
  readonly projection = new Matrix4();
  readonly depthBytes: number;
  receiver?: PlanarReceiver;
  contact?: SurfaceTargets<T>;

  constructor(
    Target: TargetFactory<T>,
    width: number,
    height: number,
    reversed: boolean,
    mipmaps: boolean,
  ) {
    const depthTexture = spatialDepthTexture(width, height, reversed);
    this.target = new Target(width, height, {
      type: HalfFloatType,
      depthTexture,
      generateMipmaps: mipmaps,
      minFilter: mipmaps ? LinearMipmapLinearFilter : LinearFilter,
    });
    this.depthBytes = bytesOf(depthTexture);
    this.attachments.add("spatial.view.planar", bytesOf(this.target.texture) + this.depthBytes);
  }

  dispose(ledger?: PhysicalResourceLedger) {
    this.contact?.dispose(ledger);
    this.attachments.release(ledger);
    this.target.dispose();
  }
}

/** Reuse compatible camera-local slots across priority changes. A held view retains its own projections. */
export class PlanarTargets<T extends RenderTarget> {
  private readonly slots: Capture<T>[] = [];
  mirrorBytes = 0;
  contactBytes = 0;
  depthBytes = 0;

  get bytes() {
    return this.mirrorBytes + this.contactBytes;
  }

  get(receiver: PlanarReceiver) {
    return this.slots.find((slot) => slot.receiver === receiver);
  }

  update(
    Target: TargetFactory<T>,
    width: number,
    height: number,
    views: readonly PlanarView[],
    render: (pass: PlanarView, slot: Capture<T>) => void,
    ledger?: PhysicalResourceLedger,
  ) {
    this.mirrorBytes = this.contactBytes = this.depthBytes = 0;
    for (const [i, pass] of views.entries()) {
      const { resolutionScale, blur } = pass.receiver.settings!;
      const w = Math.max(1, Math.round(width * resolutionScale));
      const h = Math.max(1, Math.round(height * resolutionScale));
      const mipmaps = blur > 0 && (w > 1 || h > 1);
      const index = this.slots.findIndex(
        ({ target }, j) =>
          j >= i &&
          target.width === w &&
          target.height === h &&
          target.texture.generateMipmaps === mipmaps,
      );
      if (index < 0)
        this.slots.splice(i, 0, new Capture(Target, w, h, pass.camera.reversedDepth, mipmaps));
      else if (i !== index)
        [this.slots[i], this.slots[index]] = [this.slots[index]!, this.slots[i]!];
      const slot = this.slots[i]!;
      slot.receiver = pass.receiver;
      slot.projection.multiplyMatrices(
        pass.camera.projectionMatrix,
        pass.camera.matrixWorldInverse,
      );
      this.mirrorBytes += slot.attachments.bytes;
      this.depthBytes += slot.depthBytes;
      if (ledger?.tracking) slot.attachments.track(ledger);
      render(pass, slot);
      if (slot.contact) {
        this.contactBytes += slot.contact.bytes;
        this.depthBytes += bytesOf(slot.contact.target.depthTexture!);
      }
    }
    while (this.slots.length > views.length) this.slots.pop()!.dispose(ledger);
  }

  track(ledger: PhysicalResourceLedger) {
    for (const slot of this.slots) {
      slot.attachments.track(ledger);
      slot.contact?.track(ledger);
    }
  }

  dispose(ledger?: PhysicalResourceLedger) {
    for (const slot of this.slots) slot.dispose(ledger);
    this.slots.length = 0;
    this.mirrorBytes = this.contactBytes = this.depthBytes = 0;
  }
}
