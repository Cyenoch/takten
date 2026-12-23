import { compileParticleProgram, ParticleBudget } from "@takten/particles";
import { OrthographicCamera, Scene, WebGPUCoordinateSystem } from "three";
import type { Texture } from "pixi.js";
import type { SpatialDevice } from "../three/device";

/** Exercise a partial group, retirement, depth ties and the actual Three -> Pixi handoff. */
export async function probeParticles(spatial: SpatialDevice, check: (texture: Texture) => void) {
  const plan = compileParticleProgram({
    emitters: [
      {
        id: "probe",
        capacity: 274,
        priority: "impact",
        lifetime: 2 / 60,
        bursts: [
          { at: 0, count: 17 },
          { at: 1 / 60, count: 257 },
          { at: 2 / 60, count: 17 },
        ],
      },
    ],
  });
  const play = spatial.particleCompute!.create(
    plan,
    { outputs: { probe: { layer: 0, size: 3, color: 0x3366cc } } },
    new ParticleBudget({ low: 274, medium: 274, high: 274 }),
    () => {},
  );
  if (typeof play === "string") throw new Error(play);
  try {
    play.sample(2 / 60);
    while (play.pending) {
      play.prepare();
      play.admit("impact");
      play.finish();
    }
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    camera.coordinateSystem = WebGPUCoordinateSystem;
    camera.updateProjectionMatrix();
    camera.position.z = 1;
    camera.updateMatrixWorld();
    check(
      spatial.draw(new Scene(), camera, play, 4, 4, {
        clearAlpha: 0,
        clearColor: 0,
        exposure: 1,
        filmic: false,
      }),
    );
    const read = await play.inspect("probe", 256, 18);
    if (
      read.visible !== 274 ||
      read.order?.length !== 18 ||
      read.order.some((id, i) => id !== 273 + i) ||
      read.rows.some((p, i) => p.id !== 273 + i)
    )
      throw new Error("particle probe: unexpected occupancy or unstable draw indices");
  } finally {
    spatial.release(play);
    play.cancel();
  }
}
