import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import { bindParticles3D } from "@takten/graphics3d";
import { detCos, detSin, type Pose3D, type Vec3 } from "@takten/math";
import {
  compileParticleProgram,
  Particles,
  type ParticleProgramScene,
  type ProgramContact,
  type ProgramExpression,
  type ProgramOccurrence,
  type ProgramSource,
} from "@takten/particles";
import { createHitBuffer3D, type Physics3DApi } from "@takten/physics3d";
import { trackRenderTimeline } from "@takten/render";

const HZ = 60;

// Helper to keep compileParticleProgram expression AST concise and type-safe.
const mul = (left: ProgramExpression, right: ProgramExpression): ProgramExpression => ({
  op: "multiply",
  left,
  right,
});
const add = (left: ProgramExpression, right: ProgramExpression): ProgramExpression => ({
  op: "add",
  left,
  right,
});
const sub = (left: ProgramExpression, right: ProgramExpression): ProgramExpression => ({
  op: "subtract",
  left,
  right,
});
const vec3Expr = (
  x: ProgramExpression,
  y: ProgramExpression,
  z: ProgramExpression,
): ProgramExpression =>
  add(
    add(mul({ x: 1, y: 0, z: 0 }, x), mul({ x: 0, y: 1, z: 0 }, y)),
    mul({ x: 0, y: 0, z: 1 }, z),
  );
const rnd = (lane: number): ProgramExpression => ({ op: "random", lane });

/** Builds a signed random offset in `[-half, +half]` from random lane `lane`. */
function signedRnd(lane: number, half: number) {
  return mul(sub(rnd(lane), 0.5), half * 2);
}

/** Smooth bell-curve fade `4 * u * (1 - u)` where `u = age / lifetime`. */
function bellOpacity(invLife: number, peak: number) {
  return mul(mul(mul(mul("age", invLife), sub(1, mul("age", invLife))), 4), peak);
}

export const CASINGS_PROGRAM = compileParticleProgram(
  {
    emitters: [
      {
        id: "shell-casings",
        priority: "secondary",
        capacity: 32,
        lifetime: 0.72,
        collision: { source: "ground", bounce: 0.42 },
        event: [
          { id: "vel", write: "velocity", value: "event.velocity" },
          { id: "spin", write: "spin", value: add(14, mul(rnd(1), 16)) },
          { id: "angle", write: "angle", value: mul(rnd(2), 6.283) },
        ],
        update: [
          { id: "gravity", op: "gravity", acceleration: { x: 0, y: -9.8, z: 0 } },
          { id: "drag", op: "drag", rate: 0.25 },
        ],
        render: [
          {
            id: "rot",
            write: "rot",
            value: mul({ x: 1, y: 1.35, z: 0.75 }, "angle"),
          },
        ],
      },
    ],
  },
  "suncrest/shell-casings",
);

export const FLASH_LIGHTS_PROGRAM = compileParticleProgram(
  {
    emitters: [
      {
        id: "flash-lights",
        priority: "impact",
        capacity: 8,
        lifetime: 0.06,
        event: [
          {
            id: "peak",
            write: "peak",
            value: { op: "dot", left: "event.velocity", right: { x: 1, y: 0, z: 0 } },
          },
          {
            id: "range",
            write: "range",
            value: { op: "dot", left: "event.velocity", right: { x: 0, y: 1, z: 0 } },
          },
          {
            id: "color",
            write: "color",
            value: { op: "dot", left: "event.velocity", right: { x: 0, y: 0, z: 1 } },
          },
        ],
        render: [
          {
            id: "fade",
            write: "intensity",
            value: mul("peak", sub(1, mul("age", 1 / 0.06))),
          },
        ],
      },
    ],
  },
  "suncrest/flash-lights",
);

export const MUZZLE_EMBERS_PROGRAM = compileParticleProgram(
  {
    emitters: [
      {
        id: "muzzle-embers",
        priority: "impact",
        capacity: 48,
        lifetime: 0.16,
        event: [
          {
            id: "vel",
            write: "velocity",
            value: add(
              "event.velocity",
              vec3Expr(signedRnd(10, 1.4), signedRnd(11, 1.1), signedRnd(12, 1.4)),
            ),
          },
          { id: "angle", write: "angle", value: mul(rnd(13), 6.283) },
          { id: "spin", write: "spin", value: signedRnd(14, 10) },
          { id: "baseSize", write: "baseSize", value: add(0.11, mul(rnd(15), 0.12)) },
        ],
        update: [
          { id: "gravity", op: "gravity", acceleration: { x: 0, y: -3.6, z: 0 } },
          { id: "drag", op: "drag", rate: 4.4 },
          { id: "curl", op: "curl", strength: 1.8 },
        ],
        render: [
          {
            id: "shrink",
            write: "size",
            value: mul("baseSize", sub(1, mul("age", 0.55 / 0.16))),
          },
          {
            id: "fade",
            write: "opacity",
            value: mul(sub(1, mul("age", 1 / 0.16)), sub(1, mul("age", 1 / 0.16))),
          },
        ],
      },
    ],
  },
  "suncrest/muzzle-embers",
);

export const IMPACT_BURSTS_PROGRAM = compileParticleProgram(
  {
    emitters: [
      {
        id: "earth-burst",
        priority: "secondary",
        capacity: 48,
        lifetime: 0.42,
        event: [
          {
            id: "vel",
            write: "velocity",
            value: add(
              "event.velocity",
              vec3Expr(signedRnd(20, 1.2), add(0.8, mul(rnd(21), 1.6)), signedRnd(22, 1.2)),
            ),
          },
          { id: "angle", write: "angle", value: mul(rnd(23), 6.283) },
          { id: "spin", write: "spin", value: signedRnd(24, 2.5) },
          { id: "baseSize", write: "baseSize", value: add(0.28, mul(rnd(25), 0.24)) },
        ],
        update: [
          { id: "gravity", op: "gravity", acceleration: { x: 0, y: -2.2, z: 0 } },
          { id: "drag", op: "drag", rate: 3.1 },
          { id: "curl", op: "curl", strength: 1.1 },
        ],
        render: [
          {
            id: "grow",
            write: "size",
            value: mul("baseSize", add(1, mul("age", 1.8 / 0.42))),
          },
          {
            id: "fade",
            write: "opacity",
            value: mul(sub(1, mul("age", 1 / 0.42)), 0.82),
          },
        ],
      },
      {
        id: "water-burst",
        priority: "secondary",
        capacity: 48,
        lifetime: 0.44,
        event: [
          {
            id: "vel",
            write: "velocity",
            value: add(
              "event.velocity",
              vec3Expr(signedRnd(30, 1.4), add(2.2, mul(rnd(31), 2.4)), signedRnd(32, 1.4)),
            ),
          },
          { id: "angle", write: "angle", value: mul(rnd(33), 6.283) },
          { id: "spin", write: "spin", value: signedRnd(34, 4.5) },
          { id: "baseSize", write: "baseSize", value: add(0.18, mul(rnd(35), 0.16)) },
        ],
        update: [
          { id: "gravity", op: "gravity", acceleration: { x: 0, y: -11.5, z: 0 } },
          { id: "drag", op: "drag", rate: 1.1 },
        ],
        render: [
          {
            id: "grow",
            write: "size",
            value: mul("baseSize", add(1, mul("age", 0.6 / 0.44))),
          },
          {
            id: "fade",
            write: "opacity",
            value: mul(sub(1, mul("age", 1 / 0.44)), 0.92),
          },
        ],
      },
      {
        id: "spark-burst",
        priority: "impact",
        capacity: 48,
        lifetime: 0.24,
        collision: { source: "ground", bounce: 0.52 },
        event: [
          {
            id: "vel",
            write: "velocity",
            value: add(
              "event.velocity",
              vec3Expr(signedRnd(40, 2.6), add(1.2, mul(rnd(41), 2.4)), signedRnd(42, 2.6)),
            ),
          },
          { id: "angle", write: "angle", value: mul(rnd(43), 6.283) },
          { id: "spin", write: "spin", value: signedRnd(44, 14) },
          { id: "baseSize", write: "baseSize", value: add(0.14, mul(rnd(45), 0.14)) },
        ],
        update: [
          { id: "gravity", op: "gravity", acceleration: { x: 0, y: -9.8, z: 0 } },
          { id: "drag", op: "drag", rate: 1.8 },
          { id: "curl", op: "curl", strength: 2.2 },
        ],
        render: [
          {
            id: "shrink",
            write: "size",
            value: mul("baseSize", sub(1, mul("age", 0.65 / 0.24))),
          },
          {
            id: "fade",
            write: "opacity",
            value: sub(1, mul("age", 1 / 0.24)),
          },
        ],
      },
    ],
  },
  "suncrest/impact-bursts",
);

export const WIND_MOTES_PROGRAM = compileParticleProgram(
  {
    emitters: [
      {
        id: "wind-motes",
        priority: "ambient",
        capacity: 32,
        lifetime: 2.6,
        rate: 12,
        transform: "cameraAnchor",
        shape: { kind: "box", halfSize: { x: 13, y: 4.5, z: 13 } },
        spawn: [
          {
            id: "vel",
            write: "velocity",
            value: vec3Expr(
              signedRnd(50, 0.35),
              add(0.05, mul(rnd(51), 0.14)),
              signedRnd(52, 0.35),
            ),
          },
          { id: "angle", write: "angle", value: mul(rnd(53), 6.283) },
          { id: "spin", write: "spin", value: signedRnd(54, 1.1) },
          { id: "size", write: "size", value: add(0.14, mul(rnd(55), 0.14)) },
        ],
        update: [
          { id: "breeze", op: "field", source: "wind" },
          { id: "curl", op: "curl", strength: 0.72 },
          { id: "drag", op: "drag", rate: 0.85 },
        ],
        render: [{ id: "fade", write: "opacity", value: bellOpacity(1 / 2.6, 0.48) }],
      },
    ],
  },
  "suncrest/wind-motes",
);

export const BEACON_MOTES_PROGRAM = compileParticleProgram(
  {
    emitters: [
      {
        id: "beacon-motes",
        priority: "secondary",
        capacity: 48,
        lifetime: 1.4,
        event: [
          {
            id: "vel",
            write: "velocity",
            value: vec3Expr(signedRnd(60, 0.25), add(2.6, mul(rnd(61), 1.8)), signedRnd(62, 0.25)),
          },
          { id: "angle", write: "angle", value: mul(rnd(63), 6.283) },
          { id: "spin", write: "spin", value: signedRnd(64, 3.2) },
          { id: "size", write: "size", value: add(0.24, mul(rnd(65), 0.2)) },
          {
            id: "color",
            write: "color",
            value: { op: "dot", left: "event.normal", right: { x: 1, y: 0, z: 0 } },
          },
        ],
        update: [
          { id: "drag", op: "drag", rate: 0.45 },
          { id: "curl", op: "curl", strength: 0.9 },
        ],
        render: [{ id: "fade", write: "opacity", value: bellOpacity(1 / 1.4, 0.85) }],
      },
    ],
  },
  "suncrest/beacon-motes",
);

interface QueuedSpawn {
  readonly emitter: string;
  readonly position: Readonly<Vec3>;
  readonly velocity: Readonly<Vec3>;
  readonly normal?: Readonly<Vec3>;
}

export function createGroundContactSource(
  physics: Physics3DApi,
  elevationAt: (x: number, z: number) => number,
): ProgramSource {
  const hit = createHitBuffer3D();
  const dir = { x: 0, y: 0, z: 0 };
  const contacts: ProgramContact[] = [];
  return {
    kind: "contacts",
    space: "world",
    sample: () => ({
      revision: "ground",
      value(from, to) {
        contacts.length = 0;
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const dz = to.z - from.z;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist > 1e-5 && physics.stepIndex !== undefined) {
          dir.x = dx / dist;
          dir.y = dy / dist;
          dir.z = dz / dist;
          if (physics.rayFirst(from, dir, dist, hit, { layers: 1 }) && !hit.initialOverlap) {
            contacts.push({
              fraction: Math.max(0, Math.min(1, hit.distance / dist)),
              collider: "world",
              normal: { ...hit.normal },
            });
            return contacts;
          }
        }
        const groundY = elevationAt(to.x, to.z);
        if (from.y > groundY && to.y <= groundY) {
          const fraction = (from.y - groundY) / Math.max(1e-5, from.y - to.y);
          contacts.push({
            fraction: Math.max(0, Math.min(1, fraction)),
            collider: "terrain",
            normal: { x: 0, y: 1, z: 0 },
          });
        }
        return contacts;
      },
    }),
  };
}

export function createEventStream(
  queue: QueuedSpawn[],
): (tick: number) => readonly ProgramOccurrence[] {
  let ordinal = 0;
  return (tick) => {
    if (!queue.length) return [];
    const at = tick / HZ;
    const out = queue.map((item) => ({
      emitter: item.emitter,
      ordinal: ordinal++,
      at,
      position: item.position,
      velocity: item.velocity,
      ...(item.normal && { normal: item.normal }),
    }));
    queue.length = 0;
    return out;
  };
}

export interface CombatParticleRig {
  emitCasing(position: Vec3, velocity: Vec3): void;
  emitFlashLight(position: Vec3, intensity: number, range: number, color: number): void;
  emitMuzzleEmbers(position: Vec3, forward: Vec3, count?: number): void;
  emitImpact(kind: "earth" | "water" | "hard", position: Vec3, normal?: Vec3): void;
  advance(dt: number): void;
  clear(): void;
  dispose(): void;
}

export function createCombatParticleRig(
  app: App,
  physics: Physics3DApi,
  elevationAt: (x: number, z: number) => number,
): CombatParticleRig {
  const particles = app.get(Particles);
  const assets = app.get(Assets);
  const smokeTex = assets.asset("texture", "smoke.png");
  const sparkTex = assets.asset("texture", "spark.png");
  const releaseAssets = assets.retain([smokeTex, sparkTex]);

  const groundSource = createGroundContactSource(physics, elevationAt);
  const casingQueue: QueuedSpawn[] = [];
  const lightQueue: QueuedSpawn[] = [];
  const emberQueue: QueuedSpawn[] = [];
  const impactQueue: QueuedSpawn[] = [];

  let scene: ParticleProgramScene | undefined;
  let bindings: (() => void)[] = [];
  let sceneTime = 0;
  let cleared = true;
  let epoch = trackRenderTimeline(app);

  function mount() {
    for (const unbind of bindings) unbind();
    bindings.length = 0;
    scene = particles.programScene();
    sceneTime = 0;
    cleared = false;

    const casings = scene.play("combat-casings", CASINGS_PROGRAM, {
      events: createEventStream(casingQueue),
      sources: { ground: groundSource },
    });
    const lights = scene.play("combat-lights", FLASH_LIGHTS_PROGRAM, {
      events: createEventStream(lightQueue),
    });
    const embers = scene.play("combat-embers", MUZZLE_EMBERS_PROGRAM, {
      events: createEventStream(emberQueue),
    });
    const impacts = scene.play("combat-impacts", IMPACT_BURSTS_PROGRAM, {
      events: createEventStream(impactQueue),
      sources: { ground: groundSource },
    });

    bindings = [
      bindParticles3D(app, casings.view("shell-casings"), [
        {
          kind: "mesh",
          shape: "box",
          size: { x: 0.026, y: 0.026, z: 0.072 },
          rotation: "rot",
          color: 0xd8ad4a,
          lit: true,
        },
      ]),
      bindParticles3D(app, lights.view("flash-lights"), [
        {
          kind: "light",
          color: "color",
          intensity: "intensity",
          range: "range",
          limit: 4,
        },
      ]),
      bindParticles3D(app, embers.view("muzzle-embers"), [
        {
          kind: "billboard",
          texture: sparkTex,
          size: "size",
          rotation: "angle",
          color: 0xffd275,
          opacity: "opacity",
          blend: "add",
          drawableShare: 0.25,
        },
      ]),
      bindParticles3D(app, impacts.view("earth-burst"), [
        {
          kind: "billboard",
          texture: smokeTex,
          size: "size",
          rotation: "angle",
          color: 0xb0926a,
          opacity: "opacity",
          drawableShare: 0.25,
        },
      ]),
      bindParticles3D(app, impacts.view("water-burst"), [
        {
          kind: "billboard",
          texture: sparkTex,
          size: "size",
          rotation: "angle",
          color: 0x5ae8f7,
          opacity: "opacity",
          drawableShare: 0.25,
        },
      ]),
      bindParticles3D(app, impacts.view("spark-burst"), [
        {
          kind: "billboard",
          texture: sparkTex,
          size: "size",
          rotation: "angle",
          color: 0xffba49,
          opacity: "opacity",
          blend: "add",
          drawableShare: 0.25,
        },
      ]),
    ];
  }

  mount();
  const offClear = particles.onClear(() => {
    cleared = true;
    casingQueue.length = lightQueue.length = emberQueue.length = impactQueue.length = 0;
  });

  function ensure() {
    if (cleared || !epoch()) {
      scene?.cancel();
      epoch = trackRenderTimeline(app);
      mount();
    }
  }

  return {
    emitCasing(position, velocity) {
      ensure();
      casingQueue.push({
        emitter: "shell-casings",
        position: { ...position },
        velocity: { ...velocity },
      });
    },
    emitFlashLight(position, intensity, range, color) {
      ensure();
      lightQueue.push({
        emitter: "flash-lights",
        position: { ...position },
        velocity: { x: intensity, y: range, z: color },
      });
    },
    emitMuzzleEmbers(position, forward, count = 4) {
      ensure();
      const velocity = { x: forward.x * 5.2, y: forward.y * 5.2 + 0.4, z: forward.z * 5.2 };
      for (let i = 0; i < count; i++) {
        emberQueue.push({ emitter: "muzzle-embers", position: { ...position }, velocity });
      }
    },
    emitImpact(kind, position, normal = { x: 0, y: 1, z: 0 }) {
      ensure();
      const emitter =
        kind === "water" ? "water-burst" : kind === "hard" ? "spark-burst" : "earth-burst";
      const speed = kind === "hard" ? 3.2 : kind === "water" ? 2.4 : 1.6;
      const velocity = { x: normal.x * speed, y: normal.y * speed, z: normal.z * speed };
      const count = kind === "hard" ? 5 : 4;
      for (let i = 0; i < count; i++) {
        impactQueue.push({ emitter, position: { ...position }, velocity });
      }
    },
    advance(dt) {
      ensure();
      if (dt > 0) sceneTime += dt;
      scene?.sample(sceneTime);
    },
    clear() {
      casingQueue.length = lightQueue.length = emberQueue.length = impactQueue.length = 0;
      scene?.cancel();
      cleared = true;
    },
    dispose() {
      offClear();
      for (const unbind of bindings) unbind();
      bindings.length = 0;
      scene?.cancel();
      scene = undefined;
      releaseAssets();
    },
  };
}

export interface AmbientWindRig {
  sample(anchor: Vec3, dt: number): void;
  clear(): void;
  dispose(): void;
}

export function createAmbientWindRig(app: App): AmbientWindRig {
  const particles = app.get(Particles);
  const assets = app.get(Assets);
  const smokeTex = assets.asset("texture", "smoke.png");
  const releaseAsset = assets.retain([smokeTex]);

  const anchorPose: Pose3D = {
    x: 0,
    y: 0,
    z: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    scaleX: 1,
    scaleY: 1,
    scaleZ: 1,
  };
  let scene: ParticleProgramScene | undefined;
  let unbind: (() => void) | undefined;
  let sceneTime = 0;
  let cleared = true;
  let epoch = trackRenderTimeline(app);

  const cameraAnchor: ProgramSource = {
    kind: "transform",
    space: "world",
    sample: () => ({ revision: "cam", value: { ...anchorPose } }),
  };
  const windField: ProgramSource = {
    kind: "field",
    space: "world",
    sample: (tick) => {
      const t = tick / HZ;
      const gx = 0.85 + 0.32 * detSin(t * 0.45);
      const gz = -0.35 + 0.28 * detCos(t * 0.38);
      return {
        revision: "w-" + tick,
        value: () => ({ x: gx, y: 0.08, z: gz }),
      };
    },
  };

  function mount() {
    unbind?.();
    scene = particles.programScene();
    sceneTime = 0;
    cleared = false;
    const play = scene.play("ambient-wind", WIND_MOTES_PROGRAM, {
      sources: { cameraAnchor, wind: windField },
    });
    unbind = bindParticles3D(app, play.view("wind-motes"), [
      {
        kind: "billboard",
        texture: smokeTex,
        size: "size",
        rotation: "angle",
        color: 0xfff0c4,
        opacity: "opacity",
        blend: "add",
        drawableShare: 0.25,
      },
    ]);
  }

  mount();
  const offClear = particles.onClear(() => {
    cleared = true;
  });

  return {
    sample(anchor, dt) {
      anchorPose.x = anchor.x;
      anchorPose.y = anchor.y;
      anchorPose.z = anchor.z;
      if (cleared || !epoch()) {
        scene?.cancel();
        epoch = trackRenderTimeline(app);
        mount();
      }
      if (dt > 0) sceneTime += dt;
      scene?.sample(sceneTime);
    },
    clear() {
      scene?.cancel();
      cleared = true;
    },
    dispose() {
      offClear();
      unbind?.();
      unbind = undefined;
      scene?.cancel();
      scene = undefined;
      releaseAsset();
    },
  };
}

export interface BeaconMotesRig {
  emit(position: Vec3, color: number): void;
  advance(dt: number): void;
  dispose(): void;
}

export function createBeaconMotesRig(app: App): BeaconMotesRig {
  const particles = app.get(Particles);
  const assets = app.get(Assets);
  const sparkTex = assets.asset("texture", "spark.png");
  const releaseAsset = assets.retain([sparkTex]);

  const queue: QueuedSpawn[] = [];
  let scene: ParticleProgramScene | undefined;
  let unbind: (() => void) | undefined;
  let sceneTime = 0;
  let cleared = true;
  let epoch = trackRenderTimeline(app);

  function mount() {
    unbind?.();
    scene = particles.programScene();
    sceneTime = 0;
    cleared = false;
    const play = scene.play("beacon-motes", BEACON_MOTES_PROGRAM, {
      events: createEventStream(queue),
    });
    unbind = bindParticles3D(app, play.view("beacon-motes"), [
      {
        kind: "billboard",
        texture: sparkTex,
        size: "size",
        rotation: "angle",
        color: "color",
        opacity: "opacity",
        blend: "add",
        drawableShare: 0.2,
      },
    ]);
  }

  mount();
  const offClear = particles.onClear(() => {
    cleared = true;
    queue.length = 0;
  });

  return {
    emit(position, color) {
      if (cleared || !epoch()) {
        scene?.cancel();
        epoch = trackRenderTimeline(app);
        mount();
      }
      queue.push({
        emitter: "beacon-motes",
        position: { ...position },
        velocity: { x: 0, y: 0, z: 0 },
        normal: { x: color, y: 0, z: 0 },
      });
    },
    advance(dt) {
      if (cleared || !epoch()) {
        scene?.cancel();
        epoch = trackRenderTimeline(app);
        mount();
      }
      if (dt > 0) sceneTime += dt;
      scene?.sample(sceneTime);
    },
    dispose() {
      offClear();
      unbind?.();
      unbind = undefined;
      scene?.cancel();
      scene = undefined;
      releaseAsset();
    },
  };
}
