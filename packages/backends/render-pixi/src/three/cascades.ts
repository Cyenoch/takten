import {
  LightShadow,
  Matrix4,
  OrthographicCamera,
  PerspectiveCamera,
  Vector2,
  Vector3,
  Vector4,
} from "three";
import { CasterFrustum, receiverFrustum } from "./casters";
import { prepareSpatialCamera } from "./depth";

export interface CascadeSettings {
  splitLambda: number;
  blend: number;
  margin: number;
}

const orientation = new Matrix4();
const projection = new Matrix4();
const center = new Vector3();
const origin = new Vector3();
const up = new Vector3();
const right = new Vector3();
const sunView = new Vector3();

/** Snap in the light's XY plane. Camera motion along the light stays continuous. */
export function snapShadowCenter(point: Vector3, basis: Matrix4, texel: number) {
  const x = right.setFromMatrixColumn(basis, 0).dot(point);
  const y = up.setFromMatrixColumn(basis, 1).dot(point);
  point.addScaledVector(right, Math.round(x / texel) * texel - x);
  point.addScaledVector(up, Math.round(y / texel) * texel - y);
}

/** A directional light owns one multipass shadow. WebGL renders tiles, WebGPU renders array layers. */
export class CascadedShadow extends LightShadow<OrthographicCamera> {
  readonly isDirectionalLightShadow = true;
  readonly direction = new Vector3();
  readonly atlasSize = new Vector2();
  readonly matrices = Array.from({ length: 4 }, () => new Matrix4());
  /** First covered depth, end, start of the overlap with the next slice, world normal bias. */
  readonly slices = Array.from({ length: 4 }, () => new Vector4(0, 0, 0, 0));
  private readonly cameras: OrthographicCamera[];
  private readonly frustums: CasterFrustum[];
  private readonly tiles: Vector4[];
  private readonly extents: Vector2;

  constructor(
    readonly count: number,
    readonly array: boolean,
  ) {
    super(new OrthographicCamera());
    this.extents = array ? new Vector2(1, 1) : new Vector2(2, Math.ceil(count / 2));
    this.tiles = Array.from(
      { length: count },
      (_, i) => new Vector4(i % 2, Math.floor(i / 2), 1, 1),
    );
    this.cameras = this.tiles.map((_, i) => {
      const camera = i ? new OrthographicCamera() : this.camera;
      camera.layers.enable(1);
      return camera;
    });
    this.frustums = this.cameras.map((camera) => new CasterFrustum(camera));
    this.matrix = this.matrices[0]!;
  }

  override getFrameExtents() {
    return this.extents;
  }

  override getViewportCount() {
    return this.count;
  }

  override getViewport(index: number) {
    return this.tiles[index]!;
  }

  override getCamera(index = 0) {
    return this.cameras[index]!;
  }

  override getFrustum(index = 0) {
    return this.frustums[index]!;
  }

  fit(view: PerspectiveCamera | OrthographicCamera, reach: number, settings: CascadeSettings) {
    const { near } = view;
    const sun = this.direction;
    up.set(0, 1, 0);
    if (Math.abs(sun.y) > 0.99) up.set(0, 0, 1);
    orientation.lookAt(sun, origin, up);
    const m = view.projectionMatrix.elements;
    const corner = Math.hypot(1 / m[0], 1 / m[5]);
    const perspective = view instanceof PerspectiveCamera;
    sunView.copy(sun).transformDirection(view.matrixWorldInverse);
    const span = Math.abs(sunView.x / m[0]) + Math.abs(sunView.y / m[5]);
    const receivers = receiverFrustum(view);
    const size = this.mapSize.x;
    let crossesTile = !this.array && !!(m[8] || m[9] || m[12] || m[13]);
    let start = near;
    let firstTexel = 0;
    for (const [index, camera] of this.cameras.entries()) {
      const fraction = (index + 1) / this.count;
      const linear = near + (reach - near) * fraction;
      const logarithmic = near * (reach / near) ** fraction;
      const end =
        index === this.count - 1 ? reach : linear + (logarithmic - linear) * settings.splitLambda;
      const fade = index === this.count - 1 ? end : end - (end - start) * settings.blend;
      const begin = index ? this.slices[index - 1]!.z : start;
      // For a symmetric projection the far corners bound all eight slice corners
      // about their mean. Keep a half texel for snapping and a PCF guard band.
      const halfDepth = (end - begin) / 2;
      const nearScale = perspective ? begin : 1;
      const farScale = perspective ? end : 1;
      const radius =
        Math.hypot(farScale * corner, halfDepth) / (1 - (2 * Math.ceil(this.radius) + 3) / size);
      const texel = (2 * radius) / size;
      if (!index) firstTexel = texel;
      this.slices[index]!.set(begin, end, fade, (this.normalBias * texel) / firstTexel);
      center.set(0, 0, -(begin + end) / 2).applyMatrix4(view.matrixWorld);
      snapShadowCenter(center, orientation, texel);

      // Project both end rectangles onto the sun axis. Only the light-facing
      // plane needs extra depth for casters outside the camera frustum.
      const axial = halfDepth * sunView.z;
      const front = Math.max(nearScale * span + axial, farScale * span - axial) + settings.margin;
      const back = Math.max(nearScale * span - axial, farScale * span + axial);
      camera.position.copy(center).addScaledVector(sun, front + this.camera.near);
      camera.quaternion.setFromRotationMatrix(orientation);
      camera.left = camera.bottom = -radius;
      camera.right = camera.top = radius;
      camera.near = this.camera.near;
      camera.far = front + back + camera.near;
      prepareSpatialCamera(camera, view);
      camera.updateMatrixWorld();

      const bias = Math.abs(this.slices[index]!.w);
      const guard = bias + (this.radius + 2) * texel;
      // A large normal offset can read an adjacent WebGL tile. Bound both
      // projected end rectangles before narrowing any of the atlas frustums.
      if (!this.array && !crossesTile) {
        for (let i = 0; i < 2; i++) {
          const axis = right
            .setFromMatrixColumn(orientation, i)
            .transformDirection(view.matrixWorldInverse);
          const extent = Math.abs(axis.x / m[0]) + Math.abs(axis.y / m[5]);
          if (halfDepth * Math.abs(axis.z) + farScale * extent + guard + texel / 2 >= radius)
            crossesTile = true;
        }
      }
      const z = view.matrixWorldInverse.elements;
      receivers.planes[4]!.setComponents(z[2], z[6], z[10], z[14] + end).normalize();
      receivers.planes[5]!.setComponents(-z[2], -z[6], -z[10], -z[14] - begin).normalize();
      this.frustums[index]!.extrude(
        receivers,
        sun,
        false,
        guard + Math.abs(this.bias) * (front + back),
      );
      start = end;
    }
    if (crossesTile) for (const frustum of this.frustums) frustum.clearReceivers();
    this.needsUpdate = true;
  }

  override updateMatrices() {
    const { x, y } = this.extents;
    this.atlasSize.copy(this.mapSize).multiply(this.extents);
    for (const [i, camera] of this.cameras.entries()) {
      projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      this.frustums[i]!.setFromProjectionMatrix(
        projection,
        camera.coordinateSystem,
        camera.reversedDepth,
      );
      const tile = this.tiles[i]!;
      const transform = this.matrices[i]!;
      if (this.array) {
        // WebGPU stores depth in [0, 1] and reads the top row first.
        transform.makeScale(0.5, -0.5, 1).setPosition(0.5, 0.5, 0);
      } else {
        transform
          .makeScale(0.5 / x, 0.5 / y, camera.reversedDepth ? 1 : 0.5)
          .setPosition((tile.x + 0.5) / x, (tile.y + 0.5) / y, camera.reversedDepth ? 0 : 0.5);
      }
      transform.multiply(projection);
    }
  }

  override dispose() {
    super.dispose();
    for (const camera of this.cameras) camera.dispose();
  }
}
