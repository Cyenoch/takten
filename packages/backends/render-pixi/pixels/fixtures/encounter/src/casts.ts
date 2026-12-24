import { surfaceHandle } from "@takten/render";
import { ARC_SPATIAL_SHADER, LENS_SHADER } from "@project/shaders.gen";
import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { bindParticles3D, createRibbon3D, Surface3D, Primitive3D } from "@takten/graphics3d";
import { detCos, detSin, type Vec3 } from "@takten/math";
import { Particles, type CompiledParticleProgram } from "@takten/particles";
import { Render, type ModelSurface } from "@takten/render";
import { Transform3D } from "@takten/transform";
import { arc, debris, dust, fracture, vortex } from "./programs";
import { volumes } from "./volumes";
import { plume } from "./plume";
import { Guardian, hazardRadius, hazardX } from "./rules";

export function casts(
  app: App,
  owner: EntityId,
  entity: (name: string) => EntityId,
  visuals: boolean,
) {
  const fluid = visuals && import.meta.env.PLATFORM === "web" ? volumes(app) : undefined;
  const smoke = visuals ? plume(app) : undefined;
  const world = app.presentation;
  const texture = app.get(Assets).asset("texture", "glow.png");
  const particles = app.get(Particles);
  const point = (name: string) => ({ world, entity: entity(name) });
  const base = point("bladeBase"),
    tip = point("bladeTip");
  const lens = entity("lens");
  const { spatial } = app.get(Render);
  const warning = entity("warning"),
    player = entity("player"),
    sword = entity("blade");
  const pylons = [point("beacon-1"), point("beacon1")];
  const guardian = point("core");
  const wellOrigin = { x: 0, y: 1.45, z: 0 };
  function start(
    id: string,
    program: CompiledParticleProgram,
    origin?: (tick: number) => Vec3,
    surface?: ModelSurface,
  ) {
    const scene = particles.programScene();
    const play = scene.play(id, program, {
      seed: 42,
      sources: origin
        ? {
            ...(surface
              ? {
                  shell: {
                    kind: "surface" as const,
                    sample: () => ({ revision: id, value: surface.detach }),
                  },
                }
              : {}),
            origin: {
              kind: "transform",
              sample(tick) {
                return {
                  revision: id,
                  value: {
                    ...origin(tick),
                    qx: 0,
                    qy: 0,
                    qz: 0,
                    qw: 1,
                    scaleX: 1,
                    scaleY: 1,
                    scaleZ: 1,
                  },
                };
              },
            },
          }
        : undefined,
    });
    const outputs: (() => void)[] = [];
    return {
      scene,
      play,
      outputs,
      release() {
        for (const release of outputs) release();
        scene.cancel();
      },
    };
  }
  type Cast = ReturnType<typeof start>;
  let motes: ReturnType<typeof particles.compute> | undefined;
  let fire: Cast | undefined,
    well: Cast | undefined,
    bolt: Cast | undefined,
    burst: Cast | undefined;
  let trail: ReturnType<typeof createRibbon3D> | undefined;
  let lastFireAge = 0;
  let swingEnd = 0,
    wellEnd = 0,
    chainEnd = 0;
  const tails = new Map<Cast, number>();
  function release() {
    for (const cast of [fire, well, bolt, burst, ...tails.keys()]) cast?.release();
    fluid?.release();
    smoke?.release();
    motes?.cancel();
    motes = undefined;
    fire = well = bolt = burst = undefined;
    trail?.release();
    trail = undefined;
    tails.clear();
    swingEnd = wellEnd = chainEnd = 0;
  }
  const unbind = app.onTimelineSeek(release);
  return {
    release() {
      unbind();
      release();
      if (spatial.kind === "rendered" && world.isAlive(lens))
        world.setField(lens, Surface3D, "shader", 0);
    },
    pose() {
      const g = app.world.get(owner, Guardian);
      const time = (g.ticks + g.defeat) * app.stepDt;
      world.setField(player, Transform3D, "x", g.playerX);
      world.setField(sword, Primitive3D, "visible", g.swing > 0);
      for (const [i, pylon] of pylons.entries()) {
        world.setField(pylon.entity, Primitive3D, "visible", i < g.pylons);
        world.setField(pylon.entity, Transform3D, "y", 2.83 + 0.18 * detSin(time * 3 + i * 2));
      }
      world.setField(warning, Primitive3D, "visible", g.vortex > 0);
      if (g.vortex) {
        const age = g.vortex * app.stepDt;
        world.set(warning, Transform3D, {
          x: hazardX(age),
          scaleX: 2 * hazardRadius,
          scaleZ: 2 * hazardRadius,
        });
      }
      if (g.swing) {
        const angle = (30 - g.swing) * 0.15 - 2.1;
        const blade = (length: number) => ({
          x: g.playerX + length * detCos(angle),
          y: 0.7 + length * 0.35,
          z: 2 - length * detSin(angle),
        });
        const yaw = angle / 2,
          tilt = 0.16833741;
        world.set(sword, Transform3D, {
          ...blade(1.095),
          qx: detSin(yaw) * detSin(tilt),
          qy: detSin(yaw) * detCos(tilt),
          qz: detCos(yaw) * detSin(tilt),
          qw: detCos(yaw) * detCos(tilt),
        });
        world.set(base.entity, Transform3D, blade(0.24));
        world.set(tip.entity, Transform3D, blade(1.95));
      }
      if (!visuals) return;
      if (fluid?.sample(g.vortex, g.defeat, g)) smoke?.release();
      else smoke?.sample(g.defeat, g, g.orbit);
      if (g.vortex) {
        if (!fire) {
          fire = start("vortex", vortex, (tick) => ({
            x: hazardX((tick + 2) / 60),
            y: 0.13,
            z: 2,
          }));
          fire.outputs.push(
            bindParticles3D(app, fire.play.view("embers"), [
              {
                kind: "billboard",
                texture,
                drawableShare: 0.6,
                size: 0.44,
                color: 0xff5210,
                opacity: "fade",
              },
              {
                kind: "billboard",
                texture,
                drawableShare: 0.2,
                order: 1,
                size: 0.14,
                color: 0xffdb64,
              },
              { kind: "light", color: 0xff5419, intensity: 2, range: 2, limit: 2 },
            ]),
            bindParticles3D(app, fire.play.view("smoke"), [
              {
                kind: "billboard",
                texture,
                drawableShare: 0.15,
                size: 0.58,
                color: 0x987975,
                opacity: "fade",
              },
            ]),
          );
        }
        fire.scene.sample((g.vortex - 2) * app.stepDt);
      } else if (fire) {
        fire.scene.stop();
        tails.set(fire, time - lastFireAge - app.stepDt);
        fire = undefined;
      }
      lastFireAge = Math.max(0, (g.vortex - 2) * app.stepDt);
      for (const [cast, started] of tails) {
        if (cast.play.complete) {
          cast.release();
          tails.delete(cast);
        } else cast.scene.sample(time - started);
      }
      if (!g.swing || g.ticks + g.swing !== swingEnd) {
        trail?.release();
        trail = undefined;
      }
      if (g.swing) {
        trail ??= createRibbon3D(app, {
          from: base,
          to: tip,
          texture,
          seconds: 0.24,
          maxPoints: 24,
          color: 0xffcf69,
          breakDistance: 1,
        });
        trail.sample((30 - g.swing) * app.stepDt);
      }
      swingEnd = g.ticks + g.swing;
      if (!g.chain || g.ticks + g.chain !== chainEnd) {
        bolt?.release();
        bolt = undefined;
      }
      if (g.chain) {
        if (!bolt) {
          bolt = start("chain", arc);
          for (const to of pylons.slice(0, g.pylons)) {
            bolt.outputs.push(
              bindParticles3D(app, bolt.play.view("bolt"), [
                {
                  kind: "beam",
                  order: 2,
                  from: guardian,
                  to,
                  width: 0.58,
                  material: { shader: ARC_SPATIAL_SHADER, uniforms: {} },
                },
              ]),
            );
          }
        }
        while (bolt.outputs.length > g.pylons) bolt.outputs.pop()!();
        bolt.scene.sample((90 - g.chain) * app.stepDt);
      }
      chainEnd = g.ticks + g.chain;
      if (!g.well || g.ticks + g.well !== wellEnd) {
        motes?.cancel();
        motes = undefined;
        well?.release();
        well = undefined;
      }
      const shock = g.defeat > 0 && g.defeat <= 32;
      const visible = shock || g.well > 0;
      world.setField(lens, Primitive3D, "visible", visible);
      if (visible && spatial.kind === "rendered") {
        const diameter = shock ? 0.9 + g.defeat * 0.16 : 3.9;
        const energy = shock ? 1 - g.defeat / 32 : Math.min(1, (181 - g.well) / 12, g.well / 20);
        world.set(lens, Transform3D, {
          x: shock ? g.x : 0,
          y: shock ? g.y : 1.45,
          z: shock ? g.z : 0,
          scaleX: diameter,
          scaleY: diameter,
          scaleZ: diameter,
        });
        world.set(lens, Surface3D, {
          shader: surfaceHandle(LENS_SHADER),
          sourceAlpha: "premultiplied",
        });
        spatial.bindUniforms({ world: "presentation", entity: lens }, LENS_SHADER).commit({
          time,
          uniforms: { collapse: shock ? 0 : 1, energy },
        });
      }
      if (g.well) {
        if (!well) {
          well = start("well", debris, () => wellOrigin);
          well.outputs.push(
            bindParticles3D(app, well.play.view("debris"), [
              {
                kind: "mesh",
                lit: true,
                size: { x: 0.07, y: 0.08, z: 0.19 },
                rotation: "rotation",
                color: 0xbd91ff,
              },
            ]),
          );
        }
        const age = (180 - g.well) * app.stepDt;
        well.scene.sample(age);
        if (import.meta.env.PLATFORM === "web" && dust) {
          if (particles.computeAvailable)
            motes ??= particles.compute(dust, {
              seed: 42,
              outputs: {
                dust: { layer: 0, origin: wellOrigin, size: 0.017, color: 0xf4dfff, opacity: 0.7 },
              },
            });
          if (motes?.execution === "compute" && motes.cancelled) motes = undefined;
          motes?.sample(age);
        }
      }
      wellEnd = g.ticks + g.well;

      if (g.defeat && g.defeat <= 70 && spatial.kind === "rendered") {
        if (!burst) {
          const { x, y, z } = g;
          const pose = spatial.modelSurface(world, guardian.entity, { alpha: 1 });
          burst = start("defeat", fracture, () => ({ x, y, z }), pose);
          burst.outputs.push(
            bindParticles3D(app, burst.play.view("shards"), [
              {
                kind: "mesh",
                size: { x: 0.05, y: 0.14, z: 0.07 },
                rotation: "velocity",
                lit: true,
                color: 0x60faff,
                opacity: "fade",
              },
            ]),
            bindParticles3D(app, burst.play.view("plume"), [
              { kind: "billboard", texture, size: 0.85, color: 0xffaa48, opacity: "fade" },
            ]),
          );
        }
        burst.scene.sample((g.defeat - 1) * app.stepDt);
      } else if (burst) {
        burst.release();
        burst = undefined;
      }
    },
  };
}
