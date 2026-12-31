import { planFluidField, type FluidVolumeBinding } from "@takten/particles";
import type { Texture } from "pixi.js";
import { AmbientLight, OrthographicCamera, Scene } from "three";
import type { SpatialDevice } from "../three/device";
import { prepareSpatialCamera } from "../three/depth";

/** Exercise dispatch, 3D filtering, depth reconstruction and the mixed compositor. */
export function probeVolume(spatial: SpatialDevice, check: (texture: Texture) => void) {
  const volumes = spatial.volumes!;
  const { bindings } = volumes.computed!;
  const field = { width: 2, height: 2, depth: 2, pressureIterations: 1 };
  const binding: FluidVolumeBinding = {
    plan: planFluidField("webgpu", field),
    options: {
      field,
      min: { x: -1, y: -1, z: -1 },
      size: { x: 2, y: 2, z: 2 },
      layer: 0,
      fire: 0,
      smoke: 0x3366cc,
      emission: 0,
      extinction: 64,
      lighting: 1,
      samples: 4,
      maxSteps: 1,
      onOverflow: "error",
    },
    tick: 1,
    source: { revision: "probe", injection: () => ({ x: 0, y: 0, z: 0, radius: 16, density: 1 }) },
  };
  const scene = new Scene();
  scene.add(new AmbientLight(0xffffff, 1));
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  prepareSpatialCamera(camera, spatial.renderer);
  camera.position.z = 2;
  camera.updateMatrixWorld();
  bindings.add(binding);
  try {
    spatial.beginFrame(0);
    check(
      spatial.draw(scene, camera, binding, 4, 4, {
        clearAlpha: 0,
        clearColor: 0,
        exposure: 1,
        toneMapping: "linear",
      }),
    );
  } finally {
    spatial.release(binding);
    bindings.delete(binding);
    volumes.beginFrame();
  }
}
