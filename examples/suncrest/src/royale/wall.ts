import { RING_SHADER } from "@project/shaders.gen";
import type { App } from "@takten/core";
import { Read, type EntityId } from "@takten/ecs";
import { bindParticles3D, Primitive3D, Surface3D, type ParticleRows3D } from "@takten/graphics3d";
import { detCos, detSin } from "@takten/math";
import { BlendMode, trackRenderTimeline } from "@takten/render";
import type { SceneContext } from "@takten/scene/runtime";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Pickup } from "./items";
import { Source } from "./layout";
import { RecoveryRight, Ring } from "./match";
import { createBeaconMotesRig } from "./vfxPrograms";

interface PillarSlot {
  readonly core: EntityId;
  readonly sheath: EntityId;
}

const PACKAGE_BEAM_HEIGHT = 96;
const RECOVERY_BEAM_HEIGHT = 54;

/** A vertical strip closes back on its first edge. There are no top or bottom caps. */
export function stormWall(app: App, context: SceneContext, match: EntityId) {
  const sides = 128;
  const circle = Array.from({ length: sides + 1 }, (_, i) => {
    const theta = ((i % sides) * Math.PI * 2) / sides;
    return {
      x: detCos(theta),
      z: detSin(theta),
      base: { x: 0, y: -4, z: 0 },
      top: { x: 0, y: 220, z: 0 },
    };
  });
  const uniforms = { closing: 0, danger: 0, circumference: 1 };
  let visible = false;
  let time = 0;
  const rows: ParticleRows3D = {
    emitter: "storm-wall",
    priority: "impact",
    get count() {
      return visible ? circle.length : 0;
    },
    worldPosition: (i) => circle[i]!.base,
    value(name, i) {
      if (name === "edge") return circle[i]!.top;
      if (name === "clock") return time;
      throw Error("Unknown storm wall attribute " + name);
    },
  };
  const bind = () =>
    bindParticles3D(app, rows, [
      {
        kind: "ribbon",
        edge: "edge",
        material: { shader: RING_SHADER, sourceAlpha: "premultiplied", time: "clock", uniforms },
      },
    ]);
  let release = bind();
  let current = trackRenderTimeline(app);

  const sources = app.world.query(Read(Source), Read(Transform3D));
  const pickups = app.world.query(Read(Pickup));
  const recoveries = app.world.query(Read(RecoveryRight), Read(Transform3D));
  const packagePickups = new Set<EntityId>();
  const pillars: PillarSlot[] = [];
  const beaconMotes = createBeaconMotesRig(app);
  let lastStep = app.world.tick;
  let prevPillars = 0;

  function ensurePillar(index: number): PillarSlot {
    const existing = pillars[index];
    if (existing) return existing;
    const spawnCylinder = (opacity: number, emissiveIntensity: number) => {
      const entity = app.presentation.spawn();
      addTransform3D(app.presentation, entity, {});
      app.presentation.add(entity, Primitive3D, {
        kind: "cylinder",
        castShadow: false,
        receiveShadow: false,
        visible: false,
      });
      app.presentation.add(entity, Surface3D, {
        kind: "standard",
        color: 0xffd060,
        emissive: 0xffb838,
        emissiveIntensity,
        roughness: 1,
        metalness: 0,
        alphaMode: "blend",
        opacity,
        blend: BlendMode.Add,
      });
      return entity;
    };
    const slot: PillarSlot = {
      core: spawnCylinder(0.32, 2.8),
      sheath: spawnCylinder(0.14, 1.8),
    };
    pillars.push(slot);
    return slot;
  }

  function hidePillars(from = 0) {
    if (app.presentation.disposed) return;
    for (let i = from; i < pillars.length; i++) {
      const { core, sheath } = pillars[i]!;
      for (const entity of [core, sheath]) {
        if (app.presentation.isAlive(entity)) {
          app.presentation.setField(entity, Primitive3D, "visible", false);
        }
      }
    }
  }

  context.onCleanup(() => {
    release();
    beaconMotes.dispose();
    if (!app.presentation.disposed) {
      for (const { core, sheath } of pillars) {
        for (const entity of [core, sheath]) {
          if (app.presentation.isAlive(entity)) app.presentation.destroyImmediate(entity);
        }
      }
    }
    pillars.length = 0;
  });

  return function update(step: number) {
    if (!current()) {
      release();
      release = bind();
      current = trackRenderTimeline(app);
    }
    const stepDelta = Math.max(0, step - lastStep);
    lastStep = step;
    const { centerX, centerZ, radius, phase, round } = app.world.get(match, Ring);
    time = step / 60;
    visible = radius > 0 && (phase === "waiting" || phase === "closing");
    if (visible) {
      uniforms.closing = Number(phase === "closing");
      uniforms.danger = (round - 1) / 5;
      uniforms.circumference = Math.max(1, Math.round(radius * 2)) * Math.PI;
      for (const point of circle) {
        point.base.x = point.top.x = centerX + radius * point.x;
        point.base.z = point.top.z = centerZ + radius * point.z;
      }
    }

    // Dual-layer translucent HDR sky pillars + rising @takten/particles energy motes
    let used = 0;
    packagePickups.clear();
    pickups.each((_, pickup) => {
      if (pickup.source && pickup.quantity > 0) packagePickups.add(pickup.source);
    });
    const pulse = 0.85 + 0.15 * detSin(time * 3.4);
    const emitMotes = stepDelta > 0 && (step % 4 === 0 || used > prevPillars);
    sources.each((id, source, at) => {
      if (source.kind !== "package") return;
      const active =
        source.state === "falling" || (source.state === "open" && packagePickups.has(id));
      if (!active) return;
      const slotIndex = used++;
      const { core, sheath } = ensurePillar(slotIndex);
      const coreDiameter = (source.state === "falling" ? 0.56 : 0.42) * (0.94 + 0.06 * pulse);
      const sheathDiameter = coreDiameter * 2.1;
      for (const [entity, diam, intensity, opacity] of [
        [core, coreDiameter, (source.state === "falling" ? 3.1 : 2.5) * pulse, 0.3],
        [sheath, sheathDiameter, 1.6 * pulse, 0.12],
      ] as const) {
        app.presentation.set(entity, Transform3D, {
          x: at.x,
          y: at.y + PACKAGE_BEAM_HEIGHT * 0.5,
          z: at.z,
          scaleX: diam,
          scaleY: PACKAGE_BEAM_HEIGHT,
          scaleZ: diam,
        });
        app.presentation.setField(entity, Primitive3D, "visible", true);
        app.presentation.set(entity, Surface3D, {
          color: 0xffd570,
          emissive: 0xffb432,
          emissiveIntensity: intensity,
          opacity,
        });
      }
      if (emitMotes || slotIndex >= prevPillars)
        beaconMotes.emit({ x: at.x, y: at.y + 0.4, z: at.z }, 0xffd570);
    });

    recoveries.each((_, right, at) => {
      if (right.state !== "available") return;
      const slotIndex = used++;
      const { core, sheath } = ensurePillar(slotIndex);
      const coreDiameter = 0.32 * (0.92 + 0.08 * pulse);
      const sheathDiameter = coreDiameter * 2.0;
      for (const [entity, diam, intensity, opacity] of [
        [core, coreDiameter, 2.7 * pulse, 0.28],
        [sheath, sheathDiameter, 1.45 * pulse, 0.11],
      ] as const) {
        app.presentation.set(entity, Transform3D, {
          x: at.x,
          y: at.y + RECOVERY_BEAM_HEIGHT * 0.5,
          z: at.z,
          scaleX: diam,
          scaleY: RECOVERY_BEAM_HEIGHT,
          scaleZ: diam,
        });
        app.presentation.setField(entity, Primitive3D, "visible", true);
        app.presentation.set(entity, Surface3D, {
          color: 0x45ffcf,
          emissive: 0x26e8b8,
          emissiveIntensity: intensity,
          opacity,
        });
      }
      if (emitMotes || slotIndex >= prevPillars)
        beaconMotes.emit({ x: at.x, y: at.y + 0.3, z: at.z }, 0x45ffcf);
    });
    prevPillars = used;
    hidePillars(used);
    beaconMotes.advance(stepDelta / 60);
  };
}
