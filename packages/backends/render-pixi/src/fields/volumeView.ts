import type { FluidVolumeBinding, VolumeTextureBinding } from "@takten/particles";
import { showsLayer, type PhysicalResourceLedger, type View3D } from "@takten/render";
import {
  AmbientLight,
  Box3,
  Color,
  Data3DTexture,
  DirectionalLight,
  Frustum,
  LinearFilter,
  Matrix4,
  Mesh,
  PlaneGeometry,
  Vector3,
  Vector4,
  type Camera,
  type DepthTexture,
  type Material,
  type Scene,
  type Texture,
} from "three";
import { lightingView } from "../three/lightingView";

type Binding = FluidVolumeBinding | VolumeTextureBinding;

export interface VolumeGrid {
  readonly texture: Texture;
  readonly bytes: number;
  update(ledger?: PhysicalResourceLedger): void;
  dispose(ledger?: PhysicalResourceLedger): void;
}

function suppliedGrid(binding: VolumeTextureBinding): VolumeGrid {
  const { data, width, height, depth } = binding.options;
  const texture = new Data3DTexture(data, width, height, depth);
  texture.minFilter = texture.magFilter = LinearFilter;
  let revision = -1;
  let ledger: PhysicalResourceLedger | undefined;
  let allocation: number | undefined;
  let bytes = 0;
  function track() {
    if (bytes && ledger?.tracking && !ledger.isLive(allocation))
      allocation = ledger.create({
        owner: "spatial.volume.texture",
        resourceClass: "texture",
        bytes,
      });
  }
  // Three defers the first upload until a camera actually samples the grid.
  texture.onUpdate = () => {
    bytes = data.byteLength;
    track();
  };
  return {
    texture,
    get bytes() {
      return bytes;
    },
    update(current) {
      ledger = current;
      track();
      if (revision === binding.revision) return;
      texture.needsUpdate = true;
      revision = binding.revision;
    },
    dispose() {
      texture.dispose();
      texture.onUpdate = null;
      texture.image.data = null;
      if (allocation !== undefined) ledger?.release(allocation);
    },
  };
}

class VolumeInputs {
  readonly viewToVolume = new Matrix4();
  readonly extent: Vector3;
  readonly coeff: Vector4;
  readonly fire: Color;
  readonly smoke: Color;
  readonly ambient = new Color();
  readonly sun = new Color();
  readonly toSun = new Vector3();
  readonly anisotropy: number;

  constructor(options: Binding["options"]) {
    this.extent = new Vector3().copy(options.size);
    this.coeff = new Vector4(
      options.emission,
      options.extinction,
      options.lighting,
      options.samples,
    );
    this.fire = new Color(options.fire);
    this.smoke = new Color(options.smoke);
    this.anisotropy = options.anisotropy ?? 0;
  }

  illuminate(scene: Scene) {
    const primary = lightingView(scene)?.sun;
    this.sun.setRGB(0, 0, 0);
    this.ambient.setRGB(0, 0, 0);
    if (primary) {
      this.toSun.subVectors(primary.position, primary.target.position).normalize();
      this.sun.copy(primary.color).multiplyScalar(primary.intensity);
    }
    // Uniform ambient radiance already integrates over the sphere. Secondary
    // directional lights use the isotropic phase until selected as the sun.
    for (const lamp of scene.children) {
      if (lamp === primary || !lamp.visible) continue;
      if (!(lamp instanceof AmbientLight || lamp instanceof DirectionalLight)) continue;
      const scale = lamp instanceof AmbientLight ? lamp.intensity : lamp.intensity / (4 * Math.PI);
      this.ambient.r += lamp.color.r * scale;
      this.ambient.g += lamp.color.g * scale;
      this.ambient.b += lamp.color.b * scale;
    }
  }
}

export type VolumeProgram = (
  grid: Texture,
  inputs: VolumeInputs,
) => {
  material: Material;
  bind(depth: DepthTexture, camera: Camera): void;
};

function volumeView(grid: VolumeGrid, options: Binding["options"], program: VolumeProgram) {
  const inputs = new VolumeInputs(options);
  const corner = new Vector3().copy(options.min);
  const box = new Box3(corner, corner.clone().add(inputs.extent));
  const { material, bind } = program(grid.texture, inputs);
  const mesh = new Mesh(new PlaneGeometry(2, 2), material);
  box.getCenter(mesh.position);
  mesh.updateMatrixWorld();
  mesh.frustumCulled = false;
  return {
    box,
    mesh,
    grid,
    attach(scene: Scene, camera: Camera, capture: DepthTexture) {
      // Subtract the origin in double precision before uploading metre-scale ray positions.
      inputs.viewToVolume
        .makeTranslation(-corner.x, -corner.y, -corner.z)
        .multiply(camera.matrixWorld);
      inputs.illuminate(scene);
      bind(capture, camera);
      scene.add(mesh);
    },
    dispose(ledger?: PhysicalResourceLedger) {
      mesh.removeFromParent();
      material.dispose();
      mesh.geometry.dispose();
      grid.dispose(ledger);
    },
  };
}

type ComputeGrid = (binding: FluidVolumeBinding) => VolumeGrid;

export class FluidVolumes {
  readonly computed?: { bindings: Set<FluidVolumeBinding>; create: ComputeGrid };
  textures = new Set<VolumeTextureBinding>();
  private readonly live = new Map<Binding, ReturnType<typeof volumeView>>();
  private readonly visible: ReturnType<typeof volumeView>[] = [];
  private readonly frustum = new Frustum();
  private readonly projection = new Matrix4();

  constructor(
    private readonly program: VolumeProgram,
    compute?: ComputeGrid,
  ) {
    if (compute) this.computed = { bindings: new Set(), create: compute };
  }

  private update<B extends Binding>(
    binding: B,
    create: (binding: B) => VolumeGrid,
    ledger?: PhysicalResourceLedger,
  ) {
    let volume = this.live.get(binding);
    if (!volume) {
      const grid = create(binding);
      try {
        volume = volumeView(grid, binding.options, this.program);
      } catch (error) {
        grid.dispose();
        throw error;
      }
      this.live.set(binding, volume);
    }
    try {
      volume.grid.update(ledger);
    } catch (error) {
      volume.dispose(ledger);
      this.live.delete(binding);
      throw error;
    }
  }

  beginFrame(ledger?: PhysicalResourceLedger) {
    const { computed, textures } = this;
    for (const [binding, volume] of this.live) {
      const active =
        "tick" in binding ? binding.tick && computed?.bindings.has(binding) : textures.has(binding);
      if (!active) {
        volume.dispose(ledger);
        this.live.delete(binding);
      }
    }
    if (computed)
      for (const binding of computed.bindings) {
        if (binding.tick) this.update(binding, computed.create, ledger);
        else binding.published = undefined;
      }
    for (const binding of textures) this.update(binding, suppliedGrid, ledger);
  }

  select(camera: Camera, view?: View3D) {
    if (!this.live.size) return false;
    this.frustum.setFromProjectionMatrix(
      this.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
      camera.reversedDepth,
    );
    for (const [binding, volume] of this.live) {
      if (
        (!view || showsLayer(view, binding.options.layer)) &&
        this.frustum.intersectsBox(volume.box)
      )
        this.visible.push(volume);
    }
    return this.visible.length > 0;
  }

  draw(scene: Scene, camera: Camera, depth: DepthTexture) {
    for (const view of this.visible) view.attach(scene, camera, depth);
  }

  detach() {
    for (const view of this.visible) view.mesh.removeFromParent();
    this.visible.length = 0;
  }

  bytes() {
    let bytes = 0;
    for (const volume of this.live.values()) bytes += volume.grid.bytes;
    return bytes;
  }

  dispose(ledger?: PhysicalResourceLedger) {
    this.detach();
    for (const volume of this.live.values()) volume.dispose(ledger);
    this.live.clear();
  }
}
