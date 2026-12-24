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
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { angleDelta, detHypot, wrapAngle } from "@takten/math";
import { headlessRender } from "@takten/render";
import { addTransform3D, transform3D, transformPlugin } from "@takten/transform";
import {
  blendDurationSeconds,
  canonicalForwardXZ,
  carrierFrameHeight,
  COMBAT_HIP_HEIGHT,
  COMBAT_PITCH,
  createRoyaleCameraRig,
  CROUCH_PIVOT_Y,
  MAX_REPLAY_ENTRY_SECONDS,
  ROYALE_CAMERA_VIEWS,
  ROYALE_VIEW_PRESETS,
  STANDING_PIVOT_Y,
  VALLEY_HALF_EXTENT,
  VALLEY_SPAN,
  type PublishedCameraSample,
  type RoyaleCameraInput,
  type RoyaleCameraView,
} from "./cameraBlends";

const DT = 1 / 60;
const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 720;
const ASPECT = VIEWPORT_WIDTH / VIEWPORT_HEIGHT;
const RAD_TO_DEG = 180 / Math.PI;

/** Projects a world point onto logical screen pixels for an orthographic PublishedCameraSample. */
function projectOrthoPixel(sample: PublishedCameraSample, wx: number, wy: number, wz: number) {
  const dx = wx - sample.focusX;
  const dy = wy - sample.focusY;
  const dz = wz - sample.focusZ;
  const rx = dx * sample.right.x + dy * sample.right.y + dz * sample.right.z;
  const uy = dx * sample.up.x + dy * sample.up.y + dz * sample.up.z;
  const pxPerMetre = VIEWPORT_HEIGHT / sample.height;
  return {
    x: VIEWPORT_WIDTH * 0.5 + rx * pxPerMetre,
    y: VIEWPORT_HEIGHT * 0.5 - uy * pxPerMetre,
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

test("all 12 Royale views frame within design tolerances and keep an orthographic lens", () => {
  expect(ROYALE_CAMERA_VIEWS).toEqual([
    "lobby",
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
    expect(sample.projection).toBe("orthographic");
    expect(sample.blending).toBe(false);
    expect(sample.near).toBeGreaterThan(0);
    expect(sample.far).toBeGreaterThan(sample.near + 10);
    expect(sample.height).toBeGreaterThanOrEqual(5);
    expect(sample.pitch).toBeGreaterThanOrEqual(0.5);
    expect(sample.pitch).toBeLessThanOrEqual(1.2);
    expect(sample.eyeY).toBeGreaterThan(sample.focusY + sample.near);

    // Orthonormal camera basis check (right, up, forward unit & mutually orthogonal).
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

    // SpatialRange tuple invariants match Camera3D.setRange3D validation.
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

  // Carrier frames the full 512 m terrain bounds across aspect ratios.
  for (const aspect of [4 / 3, 16 / 9, 21 / 9]) {
    const carrier = rig.snap("carrier", defaultInput({ aspect, clearance: 200, targetY: 100 }));
    for (const z of [-256, 256])
      for (const y of [0, 200]) {
        const corner = projectOrthoPixel(carrier, 0, y, z);
        expect(corner.y).toBeGreaterThanOrEqual(-0.001);
        expect(corner.y).toBeLessThanOrEqual(VIEWPORT_HEIGHT + 0.001);
      }
    expect(carrier.height * aspect).toBeGreaterThanOrEqual(VALLEY_SPAN - 1e-6);
    expect(carrier.height).toBeCloseTo(carrierFrameHeight(aspect), 6);
    expect(carrier.range.shadowStrength).toBe(0);
  }

  // Ground combat matches design.md 24 m hip height & 0.87 rad pitch with full shadows.
  const combat = rig.snap("combat", defaultInput());
  expect(combat.height).toBe(COMBAT_HIP_HEIGHT);
  expect(combat.pitch).toBe(COMBAT_PITCH);
  expect(combat.offsetY).toBe(STANDING_PIVOT_Y);
  expect(combat.range.shadowDistance).toBe(45);
  expect(combat.range.shadowStrength).toBe(1);

  // Knock lowers the pivot below standing combat; revive frames tightly around rescuer & partner.
  const knock = rig.snap("knock", defaultInput());
  expect(knock.offsetY).toBeLessThan(CROUCH_PIVOT_Y);
  expect(knock.height).toBe(ROYALE_VIEW_PRESETS.knock.height);
  const revive = rig.snap("revive", defaultInput());
  expect(revive.height).toBe(ROYALE_VIEW_PRESETS.revive.height);
});

test("canonical Motion.yaw alignment keeps 0 = -Z and +PI/2 = -X for look-ahead and basis", () => {
  const fwd = { x: 0, z: 0 };
  canonicalForwardXZ(0, fwd);
  expect(fwd.x).toBeCloseTo(0, 6);
  expect(fwd.z).toBeCloseTo(-1, 6);

  canonicalForwardXZ(Math.PI / 2, fwd);
  expect(fwd.x).toBeCloseTo(-1, 6);
  expect(fwd.z).toBeCloseTo(0, 6);

  const rig = createRoyaleCameraRig("combat");
  const facingNorth = rig.snap("combat", defaultInput({ yaw: 0 }));
  expect(facingNorth.offsetX).toBeCloseTo(0, 6);
  expect(facingNorth.offsetZ).toBeCloseTo(-ROYALE_VIEW_PRESETS.combat.lookAhead, 6);

  const facingWest = rig.snap("combat", defaultInput({ yaw: Math.PI / 2 }));
  expect(facingWest.offsetX).toBeCloseTo(-ROYALE_VIEW_PRESETS.combat.lookAhead, 6);
  expect(facingWest.offsetZ).toBeCloseTo(0, 6);
});

test("authored transition durations match design.md and replay enters within 250 ms", () => {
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

test("mid-blend interruptions preserve C1 continuity on stationary and fast-moving subjects (16-32 m/s) within <= 1 px and <= 0.1 deg", () => {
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

    // Warm one settled frame so moving subjects establish exact tracking velocity before blending.
    rig.snap(startView, sampleInput(0));
    t += DT;
    let prev = { ...rig.update(DT, sampleInput(t)) };
    let prevPx = projectOrthoPixel(prev, 12 + speed * t, 2, -18 - speed * 0.5 * t);
    let prevPrevPx = prevPx;
    let prevPitch = prev.pitch;
    let prevPrevPitch = prev.pitch;

    rig.setView(midView);
    for (let f = 0; f < interruptAtFrame; f++) {
      t += DT;
      const s = rig.update(DT, sampleInput(t));
      // Pivot must track moving subjects without rubber-banding behind them.
      expect(Math.abs(s.pivotX - (12 + speed * t))).toBeLessThan(0.05);
      prevPrevPx = prevPx;
      prevPx = projectOrthoPixel(s, 12 + speed * t, 2, -18 - speed * 0.5 * t);
      prevPrevPitch = prevPitch;
      prevPitch = s.pitch;
      prev = { ...s };
    }
    expect(prev.blending).toBe(true);

    // Interrupt mid-blend!
    rig.setView(interruptView);
    t += DT;
    const handoff = rig.update(DT, sampleInput(t));
    const handoffPx = projectOrthoPixel(handoff, 12 + speed * t, 2, -18 - speed * 0.5 * t);

    // Predicted linear continuation from prior frame's velocity:
    const expectedPxX = prevPx.x + (prevPx.x - prevPrevPx.x);
    const expectedPxY = prevPx.y + (prevPx.y - prevPrevPx.y);
    const unexplainedPx = detHypot(handoffPx.x - expectedPxX, handoffPx.y - expectedPxY);
    const expectedPitch = prevPitch + (prevPitch - prevPrevPitch);
    const unexplainedPitchDeg = Math.abs(handoff.pitch - expectedPitch) * RAD_TO_DEG;

    expect(unexplainedPx).toBeLessThanOrEqual(1);
    expect(unexplainedPitchDeg).toBeLessThanOrEqual(0.1);

    // Advance until settled and verify exact target arrival without lag.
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
    const rate = direction * 2.0; // rad/s across +/-PI during the 350 ms blend.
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

test("dive clearance drives framing continuously and brake damps bank smoothly to upright", () => {
  const rig = createRoyaleCameraRig("dive");
  const highSnap = rig.snap("dive", defaultInput({ clearance: 200, bank: 0.9, velocityZ: -26 }));
  const high = { ...highSnap, range: { ...highSnap.range } };
  const ground = projectOrthoPixel(high, 0, -200, 0);
  expect(ground.y).toBeLessThan(VIEWPORT_HEIGHT);
  const midSnap = rig.snap("dive", defaultInput({ clearance: 100, bank: 0.9, velocityZ: -26 }));
  const mid = { ...midSnap, range: { ...midSnap.range } };
  const lowSnap = rig.snap("dive", defaultInput({ clearance: 24, bank: 0.9, velocityZ: -26 }));
  const low = { ...lowSnap, range: { ...lowSnap.range } };

  expect(high.height).toBeGreaterThan(mid.height);
  expect(mid.height).toBeGreaterThan(low.height);
  expect(high.range.shadowStrength).toBe(0);
  expect(mid.range.shadowStrength).toBeGreaterThan(0);
  expect(mid.range.shadowStrength).toBeLessThan(1);
  expect(low.range.shadowStrength).toBe(1);
  expect(Math.abs(low.bank)).toBeGreaterThan(0.05);

  // Transition into brake: bank damps monotonically toward 0 over the 250 ms flare.
  rig.setView("brake");
  let prevAbsBank = Math.abs(low.bank);
  for (let i = 0; i < 15; i++) {
    const s = rig.update(DT, defaultInput({ clearance: Math.max(0, 24 - i * 1.5), bank: 0 }));
    expect(Math.abs(s.bank)).toBeLessThanOrEqual(prevAbsBank + 1e-6);
    prevAbsBank = Math.abs(s.bank);
  }
  expect(rig.sample.bank).toBeCloseTo(0, 5);
  expect(rig.sample.pitch).toBeCloseTo(COMBAT_PITCH, 5);
});

test("ADS zoom keeps 8x 135 m targets inside the viewport, clamps to map edges, and eases crouch over 100 ms", () => {
  const rig = createRoyaleCameraRig("combat");
  rig.snap("combat", defaultInput({ targetX: 0, targetZ: 0, yaw: 0 }));

  const optics = [
    { name: "iron", height: 20, reach: 32 },
    { name: "1x", height: 18, reach: 38 },
    { name: "2x", height: 14, reach: 55 },
    { name: "3x", height: 11, reach: 75 },
    { name: "4x", height: 9, reach: 90 },
    { name: "8x", height: 5, reach: 135 },
  ] as const;

  let prevHeight = COMBAT_HIP_HEIGHT;
  let prevLead = 0;
  for (const optic of optics) {
    const s = rig.update(
      DT,
      defaultInput({
        targetX: 0,
        targetZ: 0,
        aimX: 0,
        aimZ: -1,
        adsBlend: 1,
        adsHeight: optic.height,
        adsReach: optic.reach,
      }),
    );
    expect(s.height).toBeCloseTo(optic.height, 6);
    expect(s.height).toBeLessThan(prevHeight);
    expect(-s.offsetZ).toBeGreaterThan(prevLead);
    expect(s.far).toBeGreaterThanOrEqual(s.distance + optic.reach);
    prevHeight = s.height;
    prevLead = -s.offsetZ;

    // Directional aim target at full sight reach projects cleanly inside the viewport!
    const dirPx = projectOrthoPixel(s, 0, STANDING_PIVOT_Y, -optic.reach);
    expect(dirPx.x).toBeGreaterThanOrEqual(0);
    expect(dirPx.x).toBeLessThanOrEqual(VIEWPORT_WIDTH);
    expect(dirPx.y).toBeGreaterThanOrEqual(0);
    expect(dirPx.y).toBeLessThanOrEqual(VIEWPORT_HEIGHT);
  }

  // Explicit 8x aimPoint at 135 m projects right onto the viewport center!
  const scoped = rig.update(
    DT,
    defaultInput({
      targetX: 0,
      targetZ: 0,
      aimX: 0,
      aimZ: -1,
      aimPointX: 0,
      aimPointZ: -135,
      adsBlend: 1,
      adsHeight: 5,
      adsReach: 135,
    }),
  );
  const targetPx = projectOrthoPixel(scoped, 0, STANDING_PIVOT_Y, -135);
  expect(targetPx.x).toBeCloseTo(VIEWPORT_WIDTH * 0.5, 3);
  expect(targetPx.y).toBeCloseTo(VIEWPORT_HEIGHT * 0.5, 3);

  // Forward focus clamps cleanly to the 512 m valley boundary [-256, 256].
  const edge = rig.update(
    DT,
    defaultInput({
      targetX: 0,
      targetZ: -250,
      aimX: 0,
      aimZ: -1,
      adsBlend: 1,
      adsHeight: 5,
      adsReach: 135,
    }),
  );
  expect(edge.focusZ).toBeGreaterThanOrEqual(-VALLEY_HALF_EXTENT);

  // Crouch eases pivotY over 100 ms (6 steps at 60 Hz).
  rig.snap("combat", defaultInput({ crouched: false }));
  expect(rig.sample.offsetY).toBeCloseTo(STANDING_PIVOT_Y, 6);
  const midCrouch = rig.update(0.05, defaultInput({ crouched: true }));
  expect(midCrouch.offsetY).toBeLessThan(STANDING_PIVOT_Y);
  expect(midCrouch.offsetY).toBeGreaterThan(CROUCH_PIVOT_Y);
  const fullCrouch = rig.update(0.05, defaultInput({ crouched: true }));
  expect(fullCrouch.offsetY).toBeCloseTo(CROUCH_PIVOT_Y, 6);
});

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

test("applyToCamera publishes real rendered View3D pose (including bank roll and minEyeY lift), projection, range and zero-alloc listenerPose", () => {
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
  world.add(cam, Camera3D, { projection: "orthographic", height: 24, near: 0.1, far: 160 });
  world.add(cam, CameraRig3D, {
    subject: pivot,
    mode: "orbit",
    frame: "world",
    distance: 42,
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

  // 1. Blend to spectator and step real frames: verify zero allocation & real rendered View3D!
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
  expect(spectatorView.projection.kind).toBe("orthographic");
  if (spectatorView.projection.kind === "orthographic") {
    expect(spectatorView.projection.height).toBeCloseTo(ROYALE_VIEW_PRESETS.spectator.height, 4);
  }
  expect(spectatorView.projection.far).toBeCloseTo(rig.sample.far, 4);
  expect(spectatorView.pose.m03).toBeCloseTo(rig.sample.eyeX, 3);
  expect(spectatorView.pose.m13).toBeCloseTo(rig.sample.eyeY, 3);
  expect(spectatorView.pose.m23).toBeCloseTo(rig.sample.eyeZ, 3);
  expect(spectatorView.range?.shadowDistance).toBe(45);
  expect(spectatorView.range?.shadowStrength).toBe(1);

  // 2. Banked dive propagates actual roll onto the published View3D right/up basis!
  rig.snap("dive", defaultInput({ clearance: 140, bank: 1, yaw: 0.25 }));
  rig.applyToCamera(world, pivot, cam, local);
  app.frame(DT);
  const diveView = renderedView(app, { world, camera: cam });
  expect(diveView?.kind).toBe("3d");
  if (diveView?.kind !== "3d") throw new Error("expected 3d dive view");
  // The vertical component contracts with pitch. Recover roll from the right/up pair.
  expect(Math.abs(diveView.pose.m10 / diveView.pose.m11)).toBeGreaterThan(0.075);
  expect(diveView.pose.m00).toBeCloseTo(rig.sample.right.x, 4);
  expect(diveView.pose.m10).toBeCloseTo(rig.sample.right.y, 4);
  expect(diveView.pose.m20).toBeCloseTo(rig.sample.right.z, 4);
  expect(diveView.range?.shadowStrength).toBe(0);

  // 3. Elevated groundY lifts pitch/distance so real rendered View3D eye stays safely above terrain!
  rig.snap("combat", defaultInput({ targetY: 0, groundY: 40 }));
  rig.applyToCamera(world, pivot, cam, local);
  app.frame(DT);
  const protectedView = renderedView(app, { world, camera: cam });
  expect(protectedView?.kind).toBe("3d");
  if (protectedView?.kind !== "3d") throw new Error("expected 3d protected view");
  expect(protectedView.pose.m13).toBeGreaterThanOrEqual(40 + rig.sample.near + 0.34);
  expect(protectedView.pose.m13).toBeCloseTo(rig.sample.eyeY, 3);

  expect(app.get(Assets)).toBeDefined();
});
