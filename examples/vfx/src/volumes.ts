import type { App } from "@takten/core";
import { detCos, detSin, type Vec3 } from "@takten/math";
import { bindFluidVolume, type FluidVolume, type FluidVolumeSource } from "@takten/particles";
import { Render } from "@takten/render";
import { hazardX } from "./rules";

const vortexSource: FluidVolumeSource = {
  revision: "vortex-1",
  injection(tick) {
    const angle = tick * 0.31;
    return {
      x: (hazardX(tick / 60) + 3.2) * 7.5 - 0.5,
      y: 0.25,
      z: 7.5,
      radius: 3.8,
      vx: -0.38 * detSin(angle),
      vy: 0.65,
      vz: 0.38 * detCos(angle),
      heat: 0.82,
      density: 0.45,
    };
  },
};

const plumeSource: FluidVolumeSource = {
  revision: "defeat-1",
  injection(tick) {
    if (tick > 10) return;
    return {
      x: 15.5,
      y: 7.5,
      z: 15.5,
      radius: 5 + tick * 0.45,
      vy: 0.25,
      heat: 0.86,
      density: 0.54,
    };
  },
};

export function volumes(app: App) {
  const render = app.get(Render);
  let live: FluidVolume | undefined;
  let cast: "vortex" | "defeat" | undefined;
  let center: Vec3 | undefined;
  function release() {
    live?.release();
    live = cast = center = undefined;
  }
  return {
    release,
    sample(vortex: number, defeat: number, origin: Vec3) {
      if (render.backend !== "webgpu") return release();
      const active = defeat > 0 && defeat <= 60 ? "defeat" : vortex > 0 ? "vortex" : undefined;
      if (
        cast !== active ||
        (active === "defeat" &&
          (center?.x !== origin.x || center.y !== origin.y || center.z !== origin.z))
      )
        release();
      if (!active) return;
      if (!cast) {
        cast = active;
        if (active === "vortex") {
          live = bindFluidVolume(app, {
            field: {
              width: 48,
              height: 24,
              depth: 16,
              pressureIterations: 10,
              dissipation: 0.065,
              buoyancy: 0.085,
            },
            min: { x: -3.2, y: 0, z: 2 - 8 / 7.5 },
            size: { x: 6.4, y: 3.2, z: 16 / 7.5 },
            layer: 0,
            fire: 0xff6312,
            smoke: 0x775958,
            emission: 3.4,
            extinction: 1.7,
            lighting: 0.35,
            samples: 40,
            maxSteps: 96,
            onOverflow: "reset",
          });
        } else {
          center = { x: origin.x, y: origin.y, z: origin.z };
          live = bindFluidVolume(app, {
            field: {
              width: 32,
              height: 32,
              depth: 32,
              pressureIterations: 12,
              dissipation: 0.08,
              buoyancy: 0.09,
            },
            min: { x: origin.x - 2, y: origin.y - 1, z: origin.z - 2 },
            size: { x: 4, y: 4, z: 4 },
            layer: 0,
            fire: 0xff9c38,
            smoke: 0x897889,
            emission: 2.8,
            extinction: 2.3,
            lighting: 0.4,
            samples: 48,
            maxSteps: 60,
            onOverflow: "error",
          });
        }
      }
      if (active === "vortex") live?.sample(vortex, vortexSource);
      else live?.sample(defeat, plumeSource);
      return !!live;
    },
  };
}
