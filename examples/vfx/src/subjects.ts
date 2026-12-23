import { Assets } from "@takten/assets";
import { affine3D } from "@takten/math";
import type { VfxSubject } from "@takten/animation/vfx";
import { Primitive3D, Surface3D } from "@takten/graphics3d";
import { Render } from "@takten/render";
import { Transform3D, addTransform3D } from "@takten/transform";
import { drawShield, shieldFile } from "./shield";
import { volumes } from "./volumes";

const contributions = ["rim", "refraction", "caustics", "curtain"];

export const vfxSubjects: Record<string, VfxSubject> = {
  "plume.vfx.json": {
    contributions: ["plume"],
    bakeable: ["plume"],
    mount(app) {
      const fluid = volumes(app);
      return (sample, muted) => {
        if (muted.has("plume")) {
          fluid.release();
          return { plume: "muted" };
        }
        const active = fluid.sample(0, Math.floor(sample.age * 60) + 1, { x: 0, y: 0, z: 0 });
        if (active) return { plume: true };
        return {
          plume:
            app.get(Render).backend === "webgpu"
              ? "outside the plume lifetime"
              : "live volume requires WebGPU",
        };
      };
    },
  },
  [shieldFile]: {
    contributions,
    mount(app) {
      const world = app.presentation;
      const map = app.get(Assets).texture("glow.png");
      const shell = world.spawn();
      addTransform3D(world, shell);
      world.add(shell, Primitive3D, { kind: "sphere" });
      world.add(shell, Surface3D, {
        color: 0x83dcff,
        alphaMode: "blend",
        opacity: 0.22,
        roughness: 0.14,
      });
      const bars = Array.from({ length: 21 }, (_, i) => {
        const id = world.spawn();
        addTransform3D(world, id, { z: -4, scaleX: 0.35, scaleY: 16, scaleZ: 0.28 });
        world.add(id, Primitive3D, { kind: "box" });
        world.add(id, Surface3D, { color: i % 4 === 0 ? 0x2b5674 : 0x13253e });
        return id;
      });
      return (sample, muted, shaders) => {
        const { anchor, parameters } = sample;
        const d = Number(parameters.radius) * 2;
        world.set(shell, Transform3D, {
          ...affine3D.decompose(anchor),
          scaleX: d,
          scaleY: d,
          scaleZ: d,
        });
        bars.forEach((id, i) => world.setField(id, Transform3D, "x", i - 10 + (sample.age % 4)));
        const mask = parameters.layers as readonly number[];
        const layers = contributions.map((id, i) => (muted.has(id) ? 0 : mask[i]!));
        const shader = shaders.get("shield");
        if (!shader) throw new Error(shieldFile + ": missing shader shield");
        drawShield(app, shell, { ...sample, parameters: { ...parameters, layers } }, shader, map);
        return Object.fromEntries(
          contributions.map((id, i) => [id, layers[i] ? true : "disabled by layer mask"]),
        );
      };
    },
    hit({ anchor, parameters }, origin, direction) {
      const x = origin.x - anchor.m03,
        y = origin.y - anchor.m13,
        z = origin.z - anchor.m23;
      const radius = Number(parameters.radius);
      const along = -(x * direction.x + y * direction.y + z * direction.z);
      const square = along * along + radius * radius - (x * x + y * y + z * z);
      if (square < 0 || along < 0) return;
      const distance = along - Math.sqrt(square);
      const point = [
        origin.x + direction.x * distance,
        origin.y + direction.y * distance,
        origin.z + direction.z * distance,
      ] as const;
      const local = affine3D.transformPoint(
        { x: 0, y: 0, z: 0 },
        affine3D.invert(affine3D.identity(), anchor),
        { x: point[0], y: point[1], z: point[2] },
      );
      return {
        name: "impact",
        point,
        values: { strength: 1, direction: [local.x / radius, local.y / radius, local.z / radius] },
      };
    },
  },
};
