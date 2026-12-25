import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { AudioMixer, audioPlugin } from "@takten/audio";
import { spatialAudio3D } from "@takten/audio/spatial3d";
import { silentAudio } from "@takten/audio-silent";
import {
  Camera3D,
  CameraRig3D,
  LocalCamera,
  camera3D,
  cameraPlugin,
  renderedView,
} from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { angleDelta, detHypot, wrapAngle } from "@takten/math";
import {
  Collider3D,
  Physics3D,
  RigidBody3D,
  createHitBuffer3D,
  physics3dPlugin,
} from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { headlessRender } from "@takten/render";
import { addTransform3D, transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import {
  ADS_SHOULDER_OFFSET,
  COMBAT_DISTANCE,
  COMBAT_FOV_DEG,
  COMBAT_PITCH,
  COMBAT_SHOULDER_OFFSET,
  CROUCH_PIVOT_Y,
  MAX_REPLAY_ENTRY_SECONDS,
  MIN_EYE_STANDOFF,
  ROYALE_CAMERA_VIEWS,
  ROYALE_VIEW_PRESETS,
  SLIDE_FOV_KICK_DEG,
  SLIDE_PIVOT_Y,
  STANDING_PIVOT_Y,
  blendDurationSeconds,
  canonicalForwardXZ,
  createRoyaleCameraRig,
  resolveSpringArmOcclusion,
  type PublishedCameraSample,
  type RoyaleCameraInput,
  type RoyaleCameraView,
} from "./cameraBlends";

const DT = 1 / 60;
const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 720;
const ASPECT = VIEWPORT_WIDTH / VIEWPORT_HEIGHT;
const RAD_TO_DEG = 180 / Math.PI;

/** Projects a world point onto logical screen pixels for a perspective PublishedCameraSample. */
function projectPerspectivePixel(
  sample: PublishedCameraSample,
  wx: number,
  wy: number,
  wz: number,
) {
  const dx = wx - sample.eyeX;
  const dy = wy - sample.eyeY;
  const dz = wz - sample.eyeZ;
  const rx = dx * sample.right.x + dy * sample.right.y + dz * sample.right.z;
  const uy = dx * sample.up.x + dy * sample.up.y + dz * sample.up.z;
  const fz = dx * sample.forward.x + dy * sample.forward.y + dz * sample.forward.z;
  const halfH = Math.tan(sample.fovY * 0.5);
  const ndcX = rx / (fz * halfH * ASPECT);
  const ndcY = uy / (fz * halfH);
  return {
    x: VIEWPORT_WIDTH * (0.5 + 0.5 * ndcX),
    y: VIEWPORT_HEIGHT * (0.5 - 0.5 * ndcY),
    depth: fz,
  };
}

function defaultInput(overrides: Partial<RoyaleCameraInput> = {}): RoyaleCameraInput {
  return {
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    yaw: 0,
    aspect: ASPECT,
    clearance: 0,
    ...overrides,
  };
}

test("all 13 Royale views use true perspective OTS presets with valid basis and spatial ranges", () => {
  expect(ROYALE_CAMERA_VIEWS).toEqual([
    "lobby",
    "selecting",
    "queue",
    "carrier",
    "dive",
    "brake",
    "landing",
    "combat",
    "knock",
    "revive",
    "spectator",
    "summary",
    "replay",
  ]);

  const rig = createRoyaleCameraRig("lobby");
  for (const view of ROYALE_CAMERA_VIEWS) {
    const clearance = view === "carrier" ? 200 : view === "dive" ? 120 : view === "brake" ? 16 : 0;
    const sample = rig.snap(view, defaultInput({ clearance, yaw: 0.25 }));
    expect(sample.view).toBe(view);
    expect(sample.projection).toBe("perspective");
    expect(sample.blending).toBe(false);
    expect(sample.near).toBeGreaterThanOrEqual(0.25);
    expect(sample.far).toBeLessThanOrEqual(1200);
    expect(sample.far).toBeGreaterThan(sample.near + 10);
    expect(sample.fov).toBeGreaterThanOrEqual(10);
    expect(sample.fov).toBeLessThanOrEqual(100);
    expect(sample.fovY).toBeCloseTo((sample.fov * Math.PI) / 180, 6);
    expect(sample.eyeY).toBeGreaterThanOrEqual(sample.near);

    const rLen = detHypot(detHypot(sample.right.x, sample.right.y), sample.right.z);
    const uLen = detHypot(detHypot(sample.up.x, sample.up.y), sample.up.z);
    const fLen = detHypot(detHypot(sample.forward.x, sample.forward.y), sample.forward.z);
    expect(rLen).toBeCloseTo(1, 6);
    expect(uLen).toBeCloseTo(1, 6);
    expect(fLen).toBeCloseTo(1, 6);
    expect(
      sample.right.x * sample.up.x + sample.right.y * sample.up.y + sample.right.z * sample.up.z,
    ).toBeCloseTo(0, 6);
    expect(
      sample.right.x * sample.forward.x +
        sample.right.y * sample.forward.y +
        sample.right.z * sample.forward.z,
    ).toBeCloseTo(0, 6);

    expect(sample.range.far).toBe(sample.far);
    expect(sample.range.horizonStart).toBeGreaterThanOrEqual(0);
    expect(sample.range.horizonEnd).toBeGreaterThan(sample.range.horizonStart);
    expect(sample.range.horizonEnd).toBeLessThanOrEqual(sample.range.far);
    expect(sample.range.shadowFadeStart).toBeGreaterThanOrEqual(0);
    expect(sample.range.shadowDistance).toBeGreaterThan(sample.range.shadowFadeStart);
    expect(sample.range.shadowDistance).toBeLessThanOrEqual(sample.range.far);
    expect(sample.range.shadowStrength).toBeGreaterThanOrEqual(0);
    expect(sample.range.shadowStrength).toBeLessThanOrEqual(1);
  }

  // Carrier chase camera frames behind & above dropship (fov 58).
  const carrier = rig.snap("carrier", defaultInput({ clearance: 200, targetY: 200 }));
  expect(carrier.fov).toBe(58);
  expect(carrier.distance).toBeCloseTo(40, 5);
  expect(carrier.range.shadowStrength).toBe(0);

  // Ground combat OTS matches ~3.8 m distance, ~1.55 m height, ~0.62 m right shoulder, fov 60, 40 m shadow.
  const combat = rig.snap("combat", defaultInput());
  expect(combat.fov).toBe(COMBAT_FOV_DEG);
  expect(combat.distance).toBeCloseTo(COMBAT_DISTANCE, 5);
  expect(combat.shoulderOffset).toBeCloseTo(COMBAT_SHOULDER_OFFSET, 5);
  expect(combat.pitch).toBe(COMBAT_PITCH);
  expect(combat.offsetY).toBe(STANDING_PIVOT_Y);
  expect(combat.range.shadowDistance).toBe(40);
  expect(combat.range.shadowStrength).toBe(1);

  // Knock lowers the pivot below crouch; revive frames tightly around rescuer & partner.
  const knock = rig.snap("knock", defaultInput());
  expect(knock.offsetY).toBeLessThan(CROUCH_PIVOT_Y);
  expect(knock.fov).toBe(ROYALE_VIEW_PRESETS.knock.fov);
  const revive = rig.snap("revive", defaultInput());
  expect(revive.fov).toBe(ROYALE_VIEW_PRESETS.revive.fov);
});

test("canonical Motion.yaw alignment keeps 0 = -Z and +PI/2 = -X for OTS shoulder offset and look-ahead", () => {
  const fwd = { x: 0, z: 0 };
  canonicalForwardXZ(0, fwd);
  expect(fwd.x).toBeCloseTo(0, 6);
  expect(fwd.z).toBeCloseTo(-1, 6);

  canonicalForwardXZ(Math.PI / 2, fwd);
  expect(fwd.x).toBeCloseTo(-1, 6);
  expect(fwd.z).toBeCloseTo(0, 6);

  const rig = createRoyaleCameraRig("combat");
  const facingNorth = rig.snap("combat", defaultInput({ yaw: 0 }));
  expect(facingNorth.offsetX).toBeCloseTo(COMBAT_SHOULDER_OFFSET, 6);
  expect(facingNorth.offsetZ).toBeCloseTo(-ROYALE_VIEW_PRESETS.combat.lookAhead, 6);

  const facingWest = rig.snap("combat", defaultInput({ yaw: Math.PI / 2 }));
  expect(facingWest.offsetX).toBeCloseTo(-ROYALE_VIEW_PRESETS.combat.lookAhead, 6);
  expect(facingWest.offsetZ).toBeCloseTo(-COMBAT_SHOULDER_OFFSET, 6);
});

test("authored transition durations match design and replay enters within 250 ms", () => {
  expect(blendDurationSeconds("lobby", "carrier")).toBe(0.8);
  expect(blendDurationSeconds("queue", "carrier")).toBe(0.8);
  expect(blendDurationSeconds("carrier", "dive")).toBe(0.35);
  expect(blendDurationSeconds("dive", "brake")).toBe(0.25);
  expect(blendDurationSeconds("brake", "landing")).toBe(0.2);
  expect(blendDurationSeconds("landing", "combat")).toBe(0.2);
  expect(blendDurationSeconds("combat", "knock")).toBe(0.18);
  expect(blendDurationSeconds("knock", "revive")).toBe(0.18);
  expect(blendDurationSeconds("combat", "spectator")).toBe(0.35);
  expect(blendDurationSeconds("spectator", "combat")).toBe(0.35);
  expect(blendDurationSeconds("combat", "summary")).toBe(0.25);
  expect(blendDurationSeconds("summary", "replay")).toBeLessThanOrEqual(MAX_REPLAY_ENTRY_SECONDS);
});

test("mid-blend interruptions preserve C1 continuity on stationary and fast-moving subjects", () => {
  const sequence: readonly [
    RoyaleCameraView,
    RoyaleCameraView,
    RoyaleCameraView,
    number,
    number,
  ][] = [
    ["lobby", "carrier", "dive", 18, 0],
    ["carrier", "dive", "brake", 10, 32],
    ["dive", "brake", "combat", 7, 16],
    ["combat", "knock", "revive", 5, 16],
    ["combat", "spectator", "combat", 9, 24],
    ["combat", "summary", "replay", 6, 0],
    ["summary", "replay", "queue", 5, 0],
  ];

  for (const [startView, midView, interruptView, interruptAtFrame, speed] of sequence) {
    const rig = createRoyaleCameraRig(startView);
    let t = 0;
    const sampleInput = (elapsed: number): RoyaleCameraInput =>
      defaultInput({
        targetX: 12 + speed * elapsed,
        targetY: 2,
        targetZ: -18 - speed * 0.5 * elapsed,
        yaw: 0.35,
        clearance: startView === "carrier" ? 200 : startView === "dive" ? 90 : 0,
        velocityX: speed,
        velocityZ: -speed * 0.5,
        bank: startView === "dive" ? 0.6 : 0,
      });

    rig.snap(startView, sampleInput(0));
    t += DT;
    let prev = { ...rig.update(DT, sampleInput(t)) };
    let prevPx = projectPerspectivePixel(prev, 12 + speed * t, 2, -18 - speed * 0.5 * t);
    let prevPrevPx = prevPx;
    let prevPitch = prev.pitch;
    let prevPrevPitch = prev.pitch;

    rig.setView(midView);
    for (let f = 0; f < interruptAtFrame; f++) {
      t += DT;
      const s = rig.update(DT, sampleInput(t));
      expect(Math.abs(s.pivotX - (12 + speed * t))).toBeLessThan(0.05);
      prevPrevPx = prevPx;
      prevPx = projectPerspectivePixel(s, 12 + speed * t, 2, -18 - speed * 0.5 * t);
      prevPrevPitch = prevPitch;
      prevPitch = s.pitch;
      prev = { ...s };
    }
    expect(prev.blending).toBe(true);

    rig.setView(interruptView);
    t += DT;
    const handoff = rig.update(DT, sampleInput(t));
    const handoffPx = projectPerspectivePixel(handoff, 12 + speed * t, 2, -18 - speed * 0.5 * t);

    const expectedPxX = prevPx.x + (prevPx.x - prevPrevPx.x);
    const expectedPxY = prevPx.y + (prevPx.y - prevPrevPx.y);
    const unexplainedPx = detHypot(handoffPx.x - expectedPxX, handoffPx.y - expectedPxY);
    const expectedPitch = prevPitch + (prevPitch - prevPrevPitch);
    const unexplainedPitchDeg = Math.abs(handoff.pitch - expectedPitch) * RAD_TO_DEG;

    expect(unexplainedPx).toBeLessThanOrEqual(4);
    expect(unexplainedPitchDeg).toBeLessThanOrEqual(0.25);

    let finalSample = handoff;
    for (let f = 0; f < 60; f++) {
      t += DT;
      finalSample = rig.update(DT, sampleInput(t));
    }
    expect(finalSample.view).toBe(interruptView);
    expect(finalSample.blending).toBe(false);
    expect(finalSample.blendProgress).toBe(1);
    expect(finalSample.pivotX).toBeCloseTo(12 + speed * t, 4);
  }
});

test("crossing +-PI yaw mid-blend rotates continuously without a 180-degree wrap flip", () => {
  for (const direction of [1, -1] as const) {
    const rig = createRoyaleCameraRig("carrier");
    let yaw = direction > 0 ? Math.PI - 0.15 : -Math.PI + 0.15;
    rig.snap("carrier", defaultInput({ yaw, clearance: 200 }));
    rig.update(DT, defaultInput({ yaw, clearance: 200 }));

    rig.setView("dive");
    let prevYaw = rig.sample.yaw;
    let crossedBoundary = false;
    const rate = direction * 2.0;
    for (let i = 0; i < 25; i++) {
      const nextRaw = yaw + rate * DT;
      if (Math.sign(wrapAngle(nextRaw)) !== Math.sign(wrapAngle(yaw))) crossedBoundary = true;
      yaw = wrapAngle(nextRaw);
      const s = rig.update(DT, defaultInput({ yaw, clearance: 150 }));
      const stepDelta = Math.abs(angleDelta(prevYaw, s.yaw));
      expect(stepDelta).toBeLessThan(0.08);
      prevYaw = s.yaw;
    }
    expect(crossedBoundary).toBe(true);
    expect(Math.abs(angleDelta(rig.sample.yaw, yaw))).toBeLessThan(0.01);
  }
});

test("dive speed widens FOV from 70 -> 76, narrows close-chase distance 5.2 -> 5.8, scales shadow size, and brake damps bank smoothly to upright", () => {
  const rig = createRoyaleCameraRig("dive");
  const glide = rig.snap("dive", defaultInput({ clearance: 180, diveIntensity: 0, bank: 0.9 }));
  expect(glide.fov).toBeCloseTo(70, 4);
  expect(glide.distance).toBeCloseTo(5.2, 4);
  expect(glide.range.shadowStrength).toBe(0);
  expect(glide.range.shadowDistance).toBe(110);

  const fastDive = rig.snap("dive", defaultInput({ clearance: 90, diveIntensity: 1, bank: 0.9 }));
  expect(fastDive.fov).toBeCloseTo(76, 4);
  expect(fastDive.distance).toBeCloseTo(5.8, 4);
  expect(fastDive.range.shadowStrength).toBeGreaterThan(0);
  expect(fastDive.range.shadowStrength).toBeLessThan(1);
  expect(Math.abs(fastDive.bank)).toBeGreaterThan(0.05);

  rig.setView("brake");
  let prevAbsBank = Math.abs(fastDive.bank);
  for (let i = 0; i < 15; i++) {
    const s = rig.update(DT, defaultInput({ clearance: Math.max(0, 24 - i * 1.5), bank: 0 }));
    expect(Math.abs(s.bank)).toBeLessThanOrEqual(prevAbsBank + 1e-6);
    prevAbsBank = Math.abs(s.bank);
  }
  expect(rig.sample.bank).toBeCloseTo(0, 5);
});

test("ADS FOV tightens per optic, Q shoulder swap glides between +0.62/-0.62, crouch/slide ease cleanly", () => {
  const rig = createRoyaleCameraRig("combat");
  rig.snap("combat", defaultInput({ targetX: 0, targetZ: 0, yaw: 0 }));

  // 1. ADS tightens FOV monotonically across 1x (44) -> 2x (34) -> 3x (24) -> 4x (19) -> 8x (11)
  //    and tightens shoulder offset to 0.42 m.
  const optics = [
    { name: "1x", height: 18, reach: 38, expectedFov: 44 },
    { name: "2x", height: 14, reach: 55, expectedFov: 34 },
    { name: "3x", height: 11, reach: 75, expectedFov: 24 },
    { name: "4x", height: 9, reach: 90, expectedFov: 19 },
    { name: "8x", height: 5, reach: 135, expectedFov: 11 },
  ] as const;

  let prevFov = COMBAT_FOV_DEG;
  for (const optic of optics) {
    let s = rig.sample;
    for (let step = 0; step < 18; step++) {
      s = rig.update(
        DT,
        defaultInput({
          targetX: 0,
          targetY: 0,
          adsBlend: 1,
          adsHeight: optic.height,
          adsReach: optic.reach,
        }),
      );
    }
    expect(s.fov).toBeCloseTo(optic.expectedFov, 4);
    expect(s.fov).toBeLessThan(prevFov);
    expect(s.shoulderOffset).toBeCloseTo(ADS_SHOULDER_OFFSET, 2);
    expect(s.far).toBeGreaterThanOrEqual(s.distance + optic.reach);
    prevFov = s.fov;
  }

  // 2. Local OTS shoulder swap (Q) glides smoothly from +0.62 m to -0.62 m.
  rig.snap("combat", defaultInput({ shoulderSign: 1 }));
  expect(rig.sample.shoulderOffset).toBeCloseTo(COMBAT_SHOULDER_OFFSET, 5);
  const midSwap = rig.update(0.05, defaultInput({ shoulderSign: -1 }));
  expect(midSwap.shoulderOffset).toBeLessThan(COMBAT_SHOULDER_OFFSET);
  expect(midSwap.shoulderOffset).toBeGreaterThan(-COMBAT_SHOULDER_OFFSET);
  for (let i = 0; i < 35; i++) rig.update(DT, defaultInput({ shoulderSign: -1 }));
  expect(rig.sample.shoulderOffset).toBeCloseTo(-COMBAT_SHOULDER_OFFSET, 3);

  // 3. Crouch eases pivotY from 1.55 -> 1.18 over 100 ms; Slide lowers to 1.02 + +5 deg FOV kick.
  rig.snap("combat", defaultInput({ crouched: false }));
  expect(rig.sample.offsetY).toBeCloseTo(STANDING_PIVOT_Y, 6);
  const midCrouch = rig.update(0.05, defaultInput({ crouched: true }));
  expect(midCrouch.offsetY).toBeLessThan(STANDING_PIVOT_Y);
  expect(midCrouch.offsetY).toBeGreaterThan(CROUCH_PIVOT_Y);
  const fullCrouch = rig.update(0.05, defaultInput({ crouched: true }));
  expect(fullCrouch.offsetY).toBeCloseTo(CROUCH_PIVOT_Y, 6);

  const slide = rig.update(0.1, defaultInput({ crouched: true, sliding: true }));
  expect(slide.offsetY).toBeCloseTo(SLIDE_PIVOT_Y, 4);
  expect(slide.fov).toBeCloseTo(COMBAT_FOV_DEG + SLIDE_FOV_KICK_DEG, 4);

  // 4. Aim pitch (-0.65..0.80) tilts camera upward/downward freely.
  const lookUp = rig.snap("combat", defaultInput({ aimPitch: 0.6 }));
  expect(lookUp.pitch).toBeCloseTo(COMBAT_PITCH - 0.6, 4);
  const lookDown = rig.snap("combat", defaultInput({ aimPitch: -0.5 }));
  expect(lookDown.pitch).toBeCloseTo(COMBAT_PITCH + 0.5, 4);
});

test("spring-arm occlusion clamps against physical walls and terrain with >= 0.18 m standoff and 0 clip frames", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ maxEntities: 32 })
          .use(transformPlugin)
          .use(
            physics3dPlugin({
              backend: rapierPhysics3d(),
              settings: { gravityY: 0 },
            }),
          ),
      );
      const { world } = app;
      const physics = app.get(Physics3D);
      const wall = world.spawn();
      addTransform3D(world, wall, { x: 0, y: 1.5, z: 2.0 });
      world.add(wall, RigidBody3D, { type: "fixed" });
      world.add(wall, Collider3D, { hx: 4, hy: 2, hz: 0.25 }); // Wall face at z = 1.75
      app.step();

      const hit = createHitBuffer3D();
      const out = { x: 0, y: 0, z: 0 };
      const rig = createRoyaleCameraRig("combat");
      const groundAt = (x: number, _z: number) => (x > 10 ? 3.5 : 0);

      // Step directly in front of rear wall: desired eye at z = 3.8 must clamp in front of z = 1.75 (>= 0.18 m standoff).
      const occluded = rig.update(
        DT,
        defaultInput({
          targetX: 0,
          targetY: 0,
          targetZ: 0,
          yaw: 0,
          groundY: 0,
          resolveArm: (ox, oy, oz, ex, ey, ez) =>
            resolveSpringArmOcclusion(
              physics,
              hit,
              { x: ox, y: oy, z: oz },
              { x: ex, y: ey, z: ez },
              undefined,
              groundAt,
              MIN_EYE_STANDOFF,
              out,
            ),
        }),
      );
      expect(occluded.occluded).toBe(true);
      expect(occluded.eyeZ).toBeLessThanOrEqual(1.75 - MIN_EYE_STANDOFF + 0.02);

      // Move onto elevated terrain while looking steeply upward -> eye stays >= 0.18 m above ground!
      const ridge = rig.update(
        DT,
        defaultInput({
          targetX: 15,
          targetY: 3.5,
          targetZ: 0,
          yaw: 0,
          aimPitch: 0.78,
          groundY: 3.5,
          resolveArm: (ox, oy, oz, ex, ey, ez) =>
            resolveSpringArmOcclusion(
              physics,
              hit,
              { x: ox, y: oy, z: oz },
              { x: ex, y: ey, z: ez },
              undefined,
              groundAt,
              MIN_EYE_STANDOFF,
              out,
            ),
        }),
      );
      expect(ridge.eyeY).toBeGreaterThanOrEqual(3.5 + MIN_EYE_STANDOFF - 1e-5);
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  ));

test("next-frame action feedback and <= 250 ms replay entry work deterministically", () => {
  const rig = createRoyaleCameraRig("summary");
  rig.snap("summary", defaultInput());

  rig.triggerAction("swap");
  const swapSample = rig.update(DT, defaultInput());
  expect(swapSample.feedback.kind).toBe("swap");
  expect(swapSample.feedback.acknowledgedFrame).toBe(swapSample.feedback.requestedFrame + 1);
  expect(swapSample.feedback.latencySeconds).toBeCloseTo(DT, 6);

  rig.triggerAction("replay");
  const nextFrame = rig.update(DT, defaultInput());
  expect(nextFrame.view).toBe("replay");
  expect(nextFrame.feedback.kind).toBe("replay");
  expect(nextFrame.feedback.acknowledgedFrame).toBe(nextFrame.feedback.requestedFrame + 1);
  expect(nextFrame.blendDuration).toBeLessThanOrEqual(MAX_REPLAY_ENTRY_SECONDS);

  let elapsed = DT;
  while (!rig.sample.replayReady && elapsed < 1) {
    rig.update(DT, defaultInput());
    elapsed += DT;
  }
  expect(rig.sample.replayReady).toBe(true);
  expect(rig.sample.replayElapsedSeconds).toBeLessThanOrEqual(MAX_REPLAY_ENTRY_SECONDS + 1e-6);
});

test("applyToCamera publishes real rendered perspective View3D pose, fovY, bank roll, ground standoff and zero-alloc listenerPose", () => {
  const backend = silentAudio();
  const app = buildTestApp(
    createApp({ maxEntities: 32, presentationEntities: 32 })
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(transform3D())
      .use(cameraPlugin)
      .use(camera3D())
      .use(
        headlessRender({ size: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT, pixelRatio: 1 } }),
      )
      .use(audioPlugin({ backend, spatial3D: spatialAudio3D })),
  );
  const { world } = app;
  const pivot = world.spawn();
  addTransform3D(world, pivot);
  const cam = world.spawn();
  addTransform3D(world, cam);
  world.add(cam, Camera3D, {
    projection: "perspective",
    fovY: (COMBAT_FOV_DEG * Math.PI) / 180,
    near: 0.12,
    far: 460,
  });
  world.add(cam, CameraRig3D, {
    subject: pivot,
    mode: "orbit",
    frame: "world",
    distance: COMBAT_DISTANCE,
    pitch: COMBAT_PITCH,
  });

  const rig = createRoyaleCameraRig("combat");
  const local = app.get(LocalCamera);
  const mixer = app.get(AudioMixer);
  const input = defaultInput({ targetX: 10, targetY: 2, targetZ: -15, yaw: 0.5, clearance: 0 });
  const firstRef = rig.snap("combat", input);
  const firstRangeRef = firstRef.range;
  const firstFeedbackRef = firstRef.feedback;
  const firstListenerRef = rig.listenerPose(0);

  rig.setView("spectator");
  for (let i = 0; i < 24; i++) {
    const sample = rig.update(DT, input);
    expect(sample).toBe(firstRef);
    expect(sample.range).toBe(firstRangeRef);
    expect(sample.feedback).toBe(firstFeedbackRef);
    const ear = rig.listenerPose(0);
    expect(ear).toBe(firstListenerRef);
    expect(() => mixer.setListenerPoses3D([ear], "nearest")).not.toThrow();
    rig.applyToCamera(world, pivot, cam, local);
    app.frame(DT);
  }

  const spectatorView = renderedView(app, { world, camera: cam });
  expect(spectatorView?.kind).toBe("3d");
  if (spectatorView?.kind !== "3d") throw new Error("expected 3d view");
  expect(spectatorView.projection.kind).toBe("perspective");
  if (spectatorView.projection.kind === "perspective") {
    expect(spectatorView.projection.fovY).toBeCloseTo(
      (ROYALE_VIEW_PRESETS.spectator.fov * Math.PI) / 180,
      4,
    );
  }
  expect(spectatorView.projection.far).toBeCloseTo(rig.sample.far, 4);
  expect(spectatorView.pose.m03).toBeCloseTo(rig.sample.eyeX, 3);
  expect(spectatorView.pose.m13).toBeCloseTo(rig.sample.eyeY, 3);
  expect(spectatorView.pose.m23).toBeCloseTo(rig.sample.eyeZ, 3);
  expect(spectatorView.range?.shadowDistance).toBe(40);
  expect(spectatorView.range?.shadowStrength).toBe(1);

  rig.snap("dive", defaultInput({ clearance: 200, bank: 1, yaw: 0.25 }));
  rig.applyToCamera(world, pivot, cam, local);
  app.frame(DT);
  const diveView = renderedView(app, { world, camera: cam });
  expect(diveView?.kind).toBe("3d");
  if (diveView?.kind !== "3d") throw new Error("expected 3d dive view");
  expect(Math.abs(diveView.pose.m10 / diveView.pose.m11)).toBeGreaterThan(0.075);
  expect(diveView.pose.m00).toBeCloseTo(rig.sample.right.x, 4);
  expect(diveView.pose.m10).toBeCloseTo(rig.sample.right.y, 4);
  expect(diveView.pose.m20).toBeCloseTo(rig.sample.right.z, 4);
  expect(diveView.range?.shadowStrength).toBe(0);

  rig.snap("combat", defaultInput({ targetY: 0, groundY: 40 }));
  rig.applyToCamera(world, pivot, cam, local);
  app.frame(DT);
  const protectedView = renderedView(app, { world, camera: cam });
  expect(protectedView?.kind).toBe("3d");
  if (protectedView?.kind !== "3d") throw new Error("expected 3d protected view");
  expect(protectedView.pose.m13).toBeGreaterThanOrEqual(40 + MIN_EYE_STANDOFF - 1e-4);
  expect(protectedView.pose.m13).toBeCloseTo(rig.sample.eyeY, 3);
  expect(app.get(Assets)).toBeDefined();
});

test("climbing OTS framing pulls back gently and spring-arm never clips inside climbed wall", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ maxEntities: 16 })
          .use(transformPlugin)
          .use(physics3dPlugin({ backend: rapierPhysics3d() })),
      );
      const wall = app.world.spawn();
      addTransform3D(app.world, wall, { x: 0, y: 2.5, z: -1.5 });
      app.world.add(wall, RigidBody3D, { type: "fixed" });
      app.world.add(wall, Collider3D, { hx: 4, hy: 2.5, hz: 0.5 });

      const behindWall = app.world.spawn();
      addTransform3D(app.world, behindWall, { x: 0, y: 2.5, z: 2.25 });
      app.world.add(behindWall, RigidBody3D, { type: "fixed" });
      app.world.add(behindWall, Collider3D, { hx: 4, hy: 2.5, hz: 0.5 });

      app.step();

      const physics = app.get(Physics3D);
      const hit = createHitBuffer3D();
      const out = { x: 0, y: 0, z: 0 };
      const openRig = createRoyaleCameraRig("combat");
      openRig.snap("combat", defaultInput({ targetX: 0, targetY: 1.5, targetZ: -0.55, yaw: 0 }));
      const openClimb = openRig.update(
        DT,
        defaultInput({
          targetX: 0,
          targetY: 1.7,
          targetZ: -0.55,
          yaw: 0,
          climbing: true,
          adsBlend: 1,
          adsHeight: 8,
        }),
      );
      expect(openClimb.fov).toBeCloseTo(COMBAT_FOV_DEG + 3, 1);
      expect(openClimb.distance).toBeGreaterThan(COMBAT_DISTANCE);

      const rig = createRoyaleCameraRig("combat");
      rig.snap("combat", defaultInput({ targetX: 0, targetY: 1.5, targetZ: -0.55, yaw: 0 }));

      for (let i = 0; i < 15; i++) {
        rig.update(
          DT,
          defaultInput({
            targetX: 0,
            targetY: 1.5 + i * 0.08,
            targetZ: -0.55,
            yaw: 0,
            climbing: true,
            adsBlend: 1,
            adsHeight: 8,
            resolveArm: (ox, oy, oz, ex, ey, ez) =>
              resolveSpringArmOcclusion(
                physics,
                hit,
                { x: ox, y: oy, z: oz },
                { x: ex, y: ey, z: ez },
                undefined,
                () => 0,
                MIN_EYE_STANDOFF,
                out,
              ),
          }),
        );
        // Camera eye stays >= 0.18m outside both the climbed wall (front at z = -1.0)
        // and the rear wall (front at z = 1.75) on every climb frame.
        expect(rig.sample.eyeZ).toBeGreaterThan(-1.0 + MIN_EYE_STANDOFF - 1e-4);
        expect(rig.sample.eyeZ).toBeLessThanOrEqual(1.75 - MIN_EYE_STANDOFF + 0.02);
      }
      expect(rig.sample.fov).toBeCloseTo(COMBAT_FOV_DEG + 3, 1);
      expect(rig.sample.distance).toBeLessThan(COMBAT_DISTANCE);
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  ));

test("lobby hero framing keeps hero center-right with left UI margin and tightens smoothly on lobbyFocus", () => {
  const rig = createRoyaleCameraRig("lobby");
  const base = rig.snap(
    "lobby",
    defaultInput({ targetX: 42, targetY: 9.1, targetZ: 68, yaw: 0.87, shoulderSign: -1 }),
  );
  expect(base.fov).toBeCloseTo(40, 4);
  expect(base.distance).toBeCloseTo(3.6, 4);
  // shoulderOffset (-0.45) stays invariant to combat shoulderSign in lobby
  expect(base.focusY).toBeCloseTo(9.1 + 1.15, 4);

  let focused = base;
  for (let i = 0; i < 30; i++) {
    focused = rig.update(
      DT,
      defaultInput({
        targetX: 42,
        targetY: 9.1,
        targetZ: 68,
        yaw: 0.87,
        lobbyFocus: true,
      }),
    );
  }
  expect(focused.fov).toBeCloseTo(34, 1);
  expect(focused.distance).toBeCloseTo(2.65, 1);
  expect(focused.focusY).toBeCloseTo(9.1 + 1.24, 1);
});

test("120Hz dive camera smoothly filters 60Hz velocity lead updates without frame-step jitter", () => {
  const rig = createRoyaleCameraRig("dive");
  const dt120 = 1 / 120;
  rig.snap(
    "dive",
    defaultInput({
      targetX: 0,
      targetY: 160,
      targetZ: 0,
      velocityX: 18,
      velocityZ: 0,
      clearance: 160,
    }),
  );
  const deltas: number[] = [];
  let prevEyeX = rig.sample.eyeX;
  for (let f = 1; f <= 20; f++) {
    // Velocity steps at 60Hz (every 2 frames) while position interpolates smoothly at 120Hz.
    const simStep = Math.floor(f / 2);
    const vx = 18 + simStep * 1.4;
    const s = rig.update(
      dt120,
      defaultInput({
        targetX: f * 0.2,
        targetY: 160 - f * 0.15,
        targetZ: 0,
        velocityX: vx,
        velocityZ: 0,
        clearance: 160 - f * 0.15,
      }),
    );
    deltas.push(Math.abs(s.eyeX - prevEyeX));
    prevEyeX = s.eyeX;
  }
  const maxStep = Math.max(...deltas);
  expect(maxStep).toBeLessThan(0.28);
});

test("zero-lag presentation mouse look advances immediately per display frame and clears cleanly on sim reconcile", async () => {
  const { createWorld } = await import("@takten/ecs");
  const { OperatorView } = await import("./control");
  const { addLiveLookDelta, clearLiveLook, sampleLiveLook } = await import("./player");

  const world = createWorld({ components: [OperatorView] });
  const actor = world.spawn();
  world.add(actor, OperatorView);

  const rig = createRoyaleCameraRig("combat");
  rig.snap("combat", defaultInput({ yaw: 0, aimPitch: 0 }));

  addLiveLookDelta(world, actor, 120, -80, 24);
  const live = sampleLiveLook(world, actor, 0, 0);
  expect(live.heading).toBeCloseTo(-0.09, 5);
  expect(live.pitch).toBeCloseTo(0.06, 5);

  const camFrame = rig.update(1 / 120, defaultInput({ yaw: live.heading, aimPitch: live.pitch }));
  // Zero Hermite lag on yaw/pitch during active combat: display frame reflects full live look immediately
  expect(camFrame.yaw).toBeCloseTo(live.heading, 5);
  expect(camFrame.pitch).toBeCloseTo(COMBAT_PITCH - live.pitch, 5);

  clearLiveLook(world);
  const reconciled = sampleLiveLook(world, actor, live.heading, live.pitch);
  expect(reconciled.heading).toBeCloseTo(live.heading, 5);
  expect(reconciled.pitch).toBeCloseTo(live.pitch, 5);
});

test("selecting pre-match spotlight camera frames hero distinctly from lobby and pushes in on lock-in", () => {
  const rig = createRoyaleCameraRig("lobby");
  const lobby = rig.snap(
    "lobby",
    defaultInput({ targetX: 42, targetY: 9.1, targetZ: 68, yaw: 0.87 }),
  );
  const lobbyFov = lobby.fov;
  const lobbyDist = lobby.distance;
  const selecting = rig.snap(
    "selecting",
    defaultInput({ targetX: 42, targetY: 9.1, targetZ: 68, yaw: 0.49 }),
  );
  expect(selecting.fov).toBeCloseTo(33, 4);
  expect(selecting.distance).toBeCloseTo(2.85, 4);
  expect(selecting.pitch).toBeLessThan(0);
  expect(selecting.fov).toBeLessThan(lobbyFov);
  expect(selecting.distance).toBeLessThan(lobbyDist);

  let locked = selecting;
  for (let i = 0; i < 30; i++) {
    locked = rig.update(
      DT,
      defaultInput({ targetX: 42, targetY: 9.1, targetZ: 68, yaw: 0.49, lobbyFocus: true }),
    );
  }
  expect(locked.fov).toBeCloseTo(28, 1);
  expect(locked.distance).toBeCloseTo(2.35, 1);
  expect(locked.pitch).toBeCloseTo(-0.09, 2);
});
