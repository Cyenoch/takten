import { OFFSET } from "./layout";
import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { affine3D } from "@takten/math";
import { headlessForTests } from "@takten/platform/testing";
import {
  Emitter,
  type PlatformInput,
  type PointerInputEvent,
  type RawInputEvent,
} from "@takten/platform";
import {
  headlessRender,
  intersectPlane3D,
  project3D,
  Render,
  view2D,
  view3D,
} from "@takten/render";

import {
  button,
  defineActions,
  inputPlugin,
  floatingJoystick,
  isValidInput,
  LiveInput,
  playerInput,
  POINTER3D_PLANE_BYTES,
  POINTER3D_RAY_BYTES,
  POINTER3D_TAG,
  readInput,
  readInputBlock,
  vector,
  writePointer3DSample,
} from "./index";

const baseDefs = {
  move: vector({ left: ["KeyA"], right: ["KeyD"], up: ["KeyW"], down: ["KeyS"] }),
  fire: button({ pointerButtons: ["primary"], keys: ["Space"] }),
};

const moveMouse = (
  platform: ReturnType<typeof headlessForTests>,
  x: number,
  y: number,
  type: "pointermove" | "pointerdown" | "pointerup" | "pointercancel" = "pointermove",
  buttons = 0,
) => {
  platform.input.emit({
    type,
    id: 1,
    pointerType: "mouse",
    x,
    y,
    buttons,
    pressure: buttons ? 1 : 0,
  } as PointerInputEvent);
};

test("Inspect both layouts: v4 unchanged when disabled, v5 +36 ray / +16 plane, canonical plane signature, and seat reassembly", () => {
  for (const worldPointer of [false, true]) {
    const v4 = defineActions(baseDefs, { players: 2, worldPointer });
    const ray = defineActions(baseDefs, { players: 2, worldPointer, worldPointer3D: true });
    const rayExplicit = defineActions(baseDefs, {
      players: 2,
      worldPointer,
      worldPointer3D: { mode: "ray" },
    });
    const planeA = defineActions(baseDefs, {
      players: 2,
      worldPointer,
      worldPointer3D: {
        mode: "plane",
        plane: { point: { x: 0, y: 2, z: -0 }, normal: { x: -0, y: 3, z: 0 } },
      },
    });
    const planeB = defineActions(baseDefs, {
      players: 2,
      worldPointer,
      worldPointer3D: {
        mode: "plane",
        plane: { point: { x: 12, y: 2, z: -7 }, normal: { x: 0, y: -5, z: 0 } },
      },
    });
    const planeDifferent = defineActions(baseDefs, {
      players: 2,
      worldPointer,
      worldPointer3D: {
        mode: "plane",
        plane: { point: { x: 0, y: 3, z: 0 }, normal: { x: 0, y: 1, z: 0 } },
      },
    });

    // Disabled retains v4 signature, stride, -1 offset, and history layout byte-for-byte
    expect(v4.layout.signature.startsWith("v4x2")).toBe(true);
    expect(v4.layout.worldPointer3D).toBe(-1);
    expect(v4.layout.worldPointer3DMode).toBe("none");

    // Ray mode adds 36 bytes per seat at 4-byte boundary and selects v5
    expect(ray.layout.signature.startsWith("v5x2")).toBe(true);
    expect(ray.layout.signature).toBe(rayExplicit.layout.signature);
    expect(ray.layout.worldPointer3D % 4).toBe(0);
    expect(ray.layout.stride - v4.layout.stride).toBe(POINTER3D_RAY_BYTES);
    expect(ray.layout.byteLength - v4.layout.byteLength).toBe(POINTER3D_RAY_BYTES * 2);

    // Plane mode adds 16 bytes per seat and canonicalizes sign, scale, point-on-plane, and -0
    expect(planeA.layout.signature.startsWith("v5x2")).toBe(true);
    expect(planeA.layout.stride - v4.layout.stride).toBe(POINTER3D_PLANE_BYTES);
    expect(planeA.layout.signature).toBe(planeB.layout.signature);
    expect(planeA.layout.signature).not.toBe(planeDifferent.layout.signature);
    expect(planeA.layout.signature).not.toContain("-0");
  }

  // Invalid planes rejected at definition time
  expect(() =>
    defineActions(baseDefs, {
      worldPointer3D: {
        mode: "plane",
        plane: { point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 0, z: 0 } },
      },
    }),
  ).toThrow(/nonzero/);
  expect(() =>
    defineActions(baseDefs, {
      worldPointer3D: {
        mode: "plane",
        plane: { point: { x: NaN, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 } },
      },
    }),
  ).toThrow(/finite/);

  // Seat extraction and reassembly reproduce recorded bytes exactly
  const duo = defineActions(baseDefs, { players: 2, worldPointer3D: true });
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const app = buildTestApp(
    createApp().use(headlessRender({ platform })).use(inputPlugin(duo, platform.input)),
  );
  app.get(LiveInput).assignDevices(0, ["mouse"]);
  app.get(LiveInput).assignDevices(1, ["mouse"]);
  const v0 = view3D({
    pose: { ...affine3D.identity(), m23: 10 },
    projection: { kind: "perspective", fovY: Math.PI / 3, near: 0.5, far: 200 },
    viewport: { x: 0, y: 0, width: 400, height: 400 },
    clearColor: 0,
    seat: 0,
  });
  const v1 = view3D({
    pose: { ...affine3D.identity(), m03: 5, m23: 10 },
    projection: { kind: "orthographic", height: 10, near: 0.5, far: 200 },
    viewport: { x: 0, y: 0, width: 400, height: 400 },
    clearColor: 0,
    seat: 1,
  });
  app.get(Render).setViews([v0, v1]);
  app.frame(0);
  moveMouse(platform, 220, 180);
  app.step();

  const fullBefore = app.world.readRawResource(duo.resource).slice();
  const seat0 = playerInput(app, duo, 0).slice();
  const seat1 = playerInput(app, duo, 1).slice();
  expect(isValidInput(duo, seat0)).toBe(true);
  expect(isValidInput(duo, seat1)).toBe(true);

  const reassembled = new Uint8Array(duo.layout.byteLength);
  reassembled.set(seat0, 0);
  reassembled.set(seat1, duo.layout.stride);
  expect(reassembled).toEqual(fullBefore);
  expect(readInputBlock(duo, seat0).pointer.worldPointer3D()).toEqual(
    readInput(app, duo, 0).pointer.worldPointer3D(),
  );
  expect(readInputBlock(duo, seat1).pointer.worldPointer3D()).toEqual(
    readInput(app, duo, 1).pointer.worldPointer3D(),
  );
});

test("Aim through a split inset: perspective/orthographic round-trip within 1 mm at 100 m scale, DPR invariance, and planar inset blocks fallthrough", () => {
  const plane = { point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 0, z: 1 } };
  const actionsPlane = defineActions(baseDefs, {
    players: 2,
    worldPointer: true,
    worldPointer3D: { mode: "plane", plane },
  });
  const actionsRay = defineActions(baseDefs, {
    players: 2,
    worldPointer: true,
    worldPointer3D: true,
  });

  const platform = headlessForTests({ viewport: { width: 800, height: 400, devicePixelRatio: 1 } });
  const app = buildTestApp(
    createApp()
      .use(headlessRender({ platform, size: { width: 800, height: 400, pixelRatio: 1 } }))
      .use(inputPlugin(actionsPlane, platform.input)),
  );
  app.get(LiveInput).assignDevices(0, ["mouse"]);
  app.get(LiveInput).assignDevices(1, ["mouse"]);

  // Perspective camera (seat 0) looking at z = 0 from z = 100 m; Orthographic camera (seat 1) on right half
  const persp = view3D({
    pose: { ...affine3D.identity(), m23: 100 },
    projection: { kind: "perspective", fovY: Math.PI / 3, near: 1, far: 200 },
    viewport: { x: 0, y: 0, width: 400, height: 400 },
    clearColor: 0,
    seat: 0,
  });
  const ortho = view3D({
    pose: { ...affine3D.identity(), m23: 100 },
    projection: { kind: "orthographic", height: 40, near: 1, far: 200 },
    viewport: { x: 400, y: 0, width: 400, height: 400 },
    clearColor: 0,
    seat: 1,
  });
  // Planar 2D inset sitting ON TOP of the bottom-left corner of seat 0's 3D view
  const planarInset = view2D({
    x: 50,
    y: 60,
    zoom: 2,
    rotation: 0,
    viewport: { x: 0, y: 300, width: 100, height: 100 },
    clearColor: 0,
    seat: 0,
  });

  const render = app.get(Render);
  render.setViews([persp, ortho, planarInset]);
  app.frame(0); // publish displayedViews

  // Target world point at 100 m depth: project through perspective and ortho and verify < 1 mm round-trip!
  const targetA = { x: 12.345, y: -7.89, z: 0 };
  const projA = project3D(persp, targetA);
  if (projA.kind !== "visible") throw new Error("expected visible in persp");
  moveMouse(platform, projA.x, projA.y);
  app.step();

  const p0 = readInput(app, actionsPlane, 0).pointer;
  const outPt = { x: 0, y: 0, z: 0 };
  expect(p0.point3D(outPt)).toBe(true);
  expect(Math.hypot(outPt.x - targetA.x, outPt.y - targetA.y, outPt.z - targetA.z)).toBeLessThan(
    0.001,
  );
  // Active 3D view keeps planar world bytes zeroed!
  expect(p0.world()).toEqual({ x: 0, y: 0 });
  // Change DPR -> logical coordinates and recovered world point stay identical within 1 mm
  render.resize(800, 400, 2);
  app.frame(0);
  app.step();
  const outDpr = { x: 0, y: 0, z: 0 };
  expect(p0.point3D(outDpr)).toBe(true);
  expect(Math.hypot(outDpr.x - targetA.x, outDpr.y - targetA.y, outDpr.z - targetA.z)).toBeLessThan(
    0.001,
  );

  // Seat 1 aims through orthographic camera
  const targetB = { x: -4.25, y: 6.5, z: 0 };
  const projB = project3D(ortho, targetB);
  if (projB.kind !== "visible") throw new Error("expected visible in ortho");
  moveMouse(platform, projB.x, projB.y);
  app.step();
  const p1 = readInput(app, actionsPlane, 1).pointer;
  const outOrtho = { x: 0, y: 0, z: 0 };
  expect(p1.point3D(outOrtho)).toBe(true);
  expect(
    Math.hypot(outOrtho.x - targetB.x, outOrtho.y - targetB.y, outOrtho.z - targetB.z),
  ).toBeLessThan(0.001);

  // Clicking inside the planar 2D inset over seat 0's 3D view NEVER falls through to the 3D view!
  moveMouse(platform, 50, 350); // exact center of planarInset
  app.step();
  expect(p0.worldPointer3D()).toEqual({ kind: "noView" });
  expect(p0.point3D(outPt)).toBe(false); // does NOT overwrite outPt
  expect(outPt.x).toBeCloseTo(targetA.x, 3);
  expect(p0.world()).toEqual({ x: 50, y: 60 });

  // Verify ray mode: perspective rays diverge from eye, orthographic origins shift with parallel directions
  const appRay = buildTestApp(
    createApp()
      .use(headlessRender({ platform, size: { width: 800, height: 400, pixelRatio: 1 } }))
      .use(inputPlugin(actionsRay, platform.input)),
  );
  appRay.get(LiveInput).assignDevices(0, ["mouse"]);
  appRay.get(LiveInput).assignDevices(1, ["mouse"]);
  appRay.get(Render).setViews([persp, ortho]);
  appRay.frame(0);
  const rayReader0 = readInput(appRay, actionsRay, 0).pointer;
  const rayReader1 = readInput(appRay, actionsRay, 1).pointer;

  moveMouse(platform, 100, 200);
  appRay.step();
  const rPerspA = rayReader0.worldPointer3D();
  moveMouse(platform, 300, 200);
  appRay.step();
  const rPerspB = rayReader0.worldPointer3D();
  if (rPerspA.kind !== "ray" || rPerspB.kind !== "ray") throw new Error("expected rays");
  expect(rPerspA.ray.origin).toEqual(rPerspB.ray.origin);
  expect(rPerspA.ray.direction.x).toBeLessThan(0);
  expect(rPerspB.ray.direction.x).toBeGreaterThan(0);
  // Ray intersection with plane recovers point accurately
  const hitA = intersectPlane3D(rPerspA.ray, plane.point, plane.normal)!;
  expect(hitA.z).toBeCloseTo(0, 4);

  moveMouse(platform, 500, 200);
  appRay.step();
  const rOrthoA = rayReader1.worldPointer3D();
  moveMouse(platform, 700, 200);
  appRay.step();
  const rOrthoB = rayReader1.worldPointer3D();
  if (rOrthoA.kind !== "ray" || rOrthoB.kind !== "ray") throw new Error("expected ortho rays");
  expect(rOrthoA.ray.origin.x).not.toBeCloseTo(rOrthoB.ray.origin.x, 3);
  expect(rOrthoA.ray.direction).toEqual(rOrthoB.ray.direction);
});

test("Clear an unusable sample: absent, noView before first display, outside, miss, cancel, and UI capture", () => {
  const plane = { point: { x: 0, y: 0, z: -200 }, normal: { x: 0, y: 0, z: 1 } }; // beyond far=50!
  const actions = defineActions(baseDefs, { worldPointer3D: { mode: "plane", plane } });
  const platform = headlessForTests({ viewport: { width: 400, height: 400 } });
  let capturePointerInUi = false;
  const routed = new Emitter<RawInputEvent>();
  platform.input.onEvent((event) => {
    if (
      capturePointerInUi &&
      (event.type === "pointerdown" ||
        event.type === "pointermove" ||
        event.type === "pointerup" ||
        event.type === "pointercancel")
    ) {
      return;
    }
    routed.emit(event);
  });
  const uiInput: PlatformInput & { readonly devices: PlatformInput } = Object.assign(
    Object.create(platform.input) as PlatformInput,
    {
      devices: platform.input,
      onEvent: (listener: (event: RawInputEvent) => void) => routed.on(listener),
    },
  );
  const app = buildTestApp(
    createApp()
      .use(headlessRender({ platform, size: { width: 400, height: 400, pixelRatio: 1 } }))
      .use(inputPlugin(actions, uiInput)),
  );
  const pointer = readInput(app, actions).pointer;
  const sentinel = { x: 99, y: 99, z: 99 };

  // 1. Before any pointer event -> absent
  app.step();
  expect(pointer.worldPointer3D()).toEqual({ kind: "absent" });
  expect(pointer.point3D(sentinel)).toBe(false);
  expect(sentinel).toEqual({ x: 99, y: 99, z: 99 });

  // 2. Pointer arrives BEFORE first display (displayedViews is empty) -> noView
  moveMouse(platform, 100, 100);
  app.step();
  expect(pointer.worldPointer3D()).toEqual({ kind: "noView" });

  // 3. Publish a 3D canvas view occupying [0..200, 0..200] with far=50; pointer outside [200, 100] -> outside (exclusive right edge!)
  app.get(Render).setViews([
    view3D({
      pose: { ...affine3D.identity(), m23: 10 },
      projection: { kind: "perspective", fovY: Math.PI / 3, near: 1, far: 50 },
      viewport: { x: 0, y: 0, width: 200, height: 200 },
      clearColor: 0,
    }),
  ]);
  app.frame(0);
  moveMouse(platform, 200, 100); // exact right edge is exclusive -> outside
  app.step();
  expect(pointer.worldPointer3D()).toEqual({ kind: "outside" });

  // 4. Inside viewport, but plane at z=-200 is beyond far=50 -> miss with zero payload
  moveMouse(platform, 100, 100);
  app.step();
  expect(pointer.worldPointer3D()).toEqual({ kind: "miss" });
  expect(isValidInput(actions, playerInput(app, actions, 0))).toBe(true);

  // 5. UI captures pointer -> absent with zero payload
  capturePointerInUi = true;
  moveMouse(platform, 100, 100, "pointerdown", 1);
  app.step();
  expect(pointer.worldPointer3D()).toEqual({ kind: "absent" });
  expect(isValidInput(actions, playerInput(app, actions, 0))).toBe(true);
  capturePointerInUi = false;

  // 6. Fresh pointer returns, then pointer cancelled -> absent with zero payload
  moveMouse(platform, 100, 100, "pointermove", 0);
  app.step();
  expect(pointer.worldPointer3D()).toEqual({ kind: "miss" });
  moveMouse(platform, 100, 100, "pointercancel", 0);
  app.step();
  expect(pointer.worldPointer3D()).toEqual({ kind: "absent" });
  expect(isValidInput(actions, playerInput(app, actions, 0))).toBe(true);
});

test("Reject malformed input: stride, tag/mode, padding, nonzero invalid payload, nonfinite, clip bounds, direction tolerance, and -0 canonicalization", () => {
  const rayActions = defineActions(baseDefs, { worldPointer: true, worldPointer3D: true });
  const planeActions = defineActions(baseDefs, {
    worldPointer3D: {
      mode: "plane",
      plane: { point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 } },
    },
  });

  const makeValidRay = () => {
    const block = new Uint8Array(rayActions.layout.stride);
    const view = new DataView(block.buffer);
    writePointer3DSample(block, view, rayActions.layout.worldPointer3D, "ray", {
      kind: "ray",
      ray: {
        origin: { x: -0, y: 2, z: -0 },
        direction: { x: 0, y: -0, z: -1 },
        near: 0.1,
        far: 100,
      },
    });
    return block;
  };

  const validRay = makeValidRay();
  expect(isValidInput(rayActions, validRay)).toBe(true);
  // Writer canonicalized -0 to +0 (0x00000000, not 0x80000000)
  const rayView = new DataView(validRay.buffer);
  const off = rayActions.layout.worldPointer3D;
  expect(rayView.getUint32(off + 4, true)).toBe(0);
  expect(rayView.getUint32(off + 12, true)).toBe(0);
  expect(rayView.getUint32(off + 20, true)).toBe(0);

  // Wrong stride
  expect(isValidInput(rayActions, new Uint8Array(rayActions.layout.stride - 1))).toBe(false);
  expect(isValidInput(rayActions, new Uint8Array(planeActions.layout.stride))).toBe(false);

  // Wrong tag for mode (point tag 5 in ray mode; ray tag 4 in plane mode; unknown tag 6)
  const wrongTagRay = makeValidRay();
  wrongTagRay[off] = POINTER3D_TAG.point;
  expect(isValidInput(rayActions, wrongTagRay)).toBe(false);

  const wrongTagPlane = new Uint8Array(planeActions.layout.stride);
  wrongTagPlane[planeActions.layout.worldPointer3D] = POINTER3D_TAG.ray;
  expect(isValidInput(planeActions, wrongTagPlane)).toBe(false);

  const unknownTag = makeValidRay();
  unknownTag[off] = 6;
  expect(isValidInput(rayActions, unknownTag)).toBe(false);

  // Nonzero padding bytes 1..3
  for (const pad of [1, 2, 3]) {
    const badPad = makeValidRay();
    badPad[off + pad] = 1;
    expect(isValidInput(rayActions, badPad)).toBe(false);
  }

  // Nonzero payload bytes on inactive tag (absent / noView / outside / miss)
  for (const tag of [0, 1, 2, 3]) {
    const badInactive = new Uint8Array(rayActions.layout.stride);
    badInactive[off] = tag;
    expect(isValidInput(rayActions, badInactive)).toBe(true);
    badInactive[off + 4] = 1;
    expect(isValidInput(rayActions, badInactive)).toBe(false);
  }

  // Nonfinite values (NaN / Infinity)
  const nanRay = makeValidRay();
  new DataView(nanRay.buffer).setFloat32(off + 4, NaN, true);
  expect(isValidInput(rayActions, nanRay)).toBe(false);

  // Reversed or negative clip distances
  const reversedClip = makeValidRay();
  new DataView(reversedClip.buffer).setFloat32(off + 28, 10, true);
  new DataView(reversedClip.buffer).setFloat32(off + 32, 10, true);
  expect(isValidInput(rayActions, reversedClip)).toBe(false);

  const negativeNear = makeValidRay();
  new DataView(negativeNear.buffer).setFloat32(off + 28, -0.1, true);
  expect(isValidInput(rayActions, negativeNear)).toBe(false);

  // Direction squared length error > 0.0001
  const badDir = makeValidRay();
  new DataView(badDir.buffer).setFloat32(off + 24, -1.001, true); // lenSq ≈ 1.002 -> error > 0.0001
  expect(isValidInput(rayActions, badDir)).toBe(false);

  // Simultaneous active planar and spatial payload rejected
  const bothActive = makeValidRay();
  new DataView(bothActive.buffer).setFloat32(rayActions.layout.worldPointer, 12.5, true);
  expect(isValidInput(rayActions, bothActive)).toBe(false);
});

test("Suspend a pending pointer: replay/scrub suspension keeps recorded bytes read-only and discards pre-suspend or scrub pointer samples on resume", async () => {
  const actions = defineActions(
    { fire: button({ keys: ["Space"] }) },
    {
      worldPointer3D: {
        mode: "plane",
        plane: { point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 } },
      },
    },
  );
  const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true })
      .use(headlessRender({ platform }))
      .use(inputPlugin(actions, platform.input)),
  );
  try {
    const render = app.get(Render);
    const reader = readInput(app, actions);
    const lookDownPose = (x: number) =>
      affine3D.fromTRS(affine3D.identity(), {
        x,
        y: 5,
        z: 0,
        qx: -Math.SQRT1_2,
        qy: 0,
        qz: 0,
        qw: Math.SQRT1_2,
        scaleX: 1,
        scaleY: 1,
        scaleZ: 1,
      });
    const viewA = view3D({
      pose: lookDownPose(0),
      projection: { kind: "perspective", fovY: Math.PI / 3, near: 0.1, far: 100 },
      viewport: { x: 0, y: 0, width: 800, height: 600 },
      clearColor: 0,
    });
    const viewB = view3D({
      pose: lookDownPose(20),
      projection: { kind: "perspective", fovY: Math.PI / 3, near: 0.1, far: 100 },
      viewport: { x: 0, y: 0, width: 800, height: 600 },
      clearColor: 0,
    });
    render.setViews([viewA]);
    app.frame(0);

    // Live routed pointer event -> sampled into step 0
    platform.input.emit({
      type: "pointermove",
      pointerType: "mouse",
      id: 1,
      x: 400,
      y: 300,
      buttons: 0,
    });
    app.step();
    const hitA = { x: 0, y: 0, z: 0 };
    expect(reader.pointer.point3D(hitA)).toBe(true);
    expect(hitA.x).toBeCloseTo(0, 2);
    const recordedBytes = app.world.readRawResource(actions.resource).slice();

    // Emit another live pointer event right before suspending for scrub
    platform.input.emit({
      type: "pointermove",
      pointerType: "mouse",
      id: 1,
      x: 500,
      y: 300,
      buttons: 0,
    });

    // Suspend input.sample for scrub/replay and emit a pointer event during scrub
    const resume = app.suspendStepHook("input.sample");
    app.setExecutionPhase("scrub_resim");
    platform.input.emit({
      type: "pointermove",
      pointerType: "mouse",
      id: 1,
      x: 200,
      y: 200,
      buttons: 0,
    });
    // Stepping while suspended leaves the recorded input bytes untouched (read-only history)
    app.step();
    expect(app.world.readRawResource(actions.resource)).toEqual(recordedBytes);

    // Move camera and publish new displayedViews before returning to live play
    render.setViews([viewB]);
    app.frame(0);
    app.setExecutionPhase("playing");
    resume();

    // First live step without a fresh pointer event discards pre-suspend & scrub pointer -> absent
    app.step();
    expect(reader.pointer.worldPointer3D()).toEqual({ kind: "absent" });

    // A fresh live pointer event after resuming uses ONLY the current published viewB (x ≈ 20)
    platform.input.emit({
      type: "pointermove",
      pointerType: "mouse",
      id: 1,
      x: 400,
      y: 300,
      buttons: 0,
    });
    app.step();
    const hitB = { x: 0, y: 0, z: 0 };
    expect(reader.pointer.point3D(hitB)).toBe(true);
    expect(hitB.x).toBeCloseTo(20, 2);
  } finally {
    // buildTestApp disposes scoped resources automatically
  }
});

test("scaled oblique planes share a signature", () => {
  const signature = (scale: number) =>
    defineActions(baseDefs, {
      worldPointer3D: {
        mode: "plane",
        plane: {
          point: { x: 0, y: 0, z: 1 },
          normal: { x: scale, y: scale * 2, z: scale * 3 },
        },
      },
    }).layout.signature;
  expect(signature(1)).toBe(signature(5));
  expect(signature(1)).toBe(signature(-1e200));
});

test("only a winning planar view can supply a planar point in hybrid input", () => {
  const actions = defineActions(baseDefs, { worldPointer: true, worldPointer3D: true });
  const bytes = new Uint8Array(actions.layout.stride);
  bytes[OFFSET.pointerSeen] = 1;
  new DataView(bytes.buffer).setFloat32(actions.layout.worldPointer, 5, true);
  for (const tag of [
    POINTER3D_TAG.absent,
    POINTER3D_TAG.outside,
    POINTER3D_TAG.miss,
    POINTER3D_TAG.noView,
  ]) {
    bytes[actions.layout.worldPointer3D] = tag;
    expect(isValidInput(actions, bytes)).toBe(tag === POINTER3D_TAG.noView);
  }
});

function aimSession() {
  const actions = defineActions(
    { ...baseDefs, move: vector({ joystick: floatingJoystick({ radius: 50, deadzone: 0 }) }) },
    { worldPointer3D: true },
  );
  const platform = headlessForTests({ viewport: { width: 400, height: 400 } });
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(headlessRender({ platform }))
      .use(inputPlugin(actions, platform.input)),
  );
  const publish = () => {
    app.get(Render).setViews([
      view3D({
        pose: affine3D.identity(),
        projection: { kind: "perspective", fovY: 1, near: 0.1, far: 100 },
        viewport: { x: 0, y: 0, width: 400, height: 400 },
        clearColor: 0,
      }),
    ]);
    app.frame(0);
  };
  publish();
  return { app, platform, publish, reader: readInput(app, actions) };
}

test("fresh aim survives the first live step after seek, restore and suspended steps", () => {
  const { app, platform, publish, reader } = aimSession();
  const snapshot = app.world.snapshot();
  for (const change of [
    () => app.notifyTimelineSeek(-3),
    () => app.world.restore(snapshot),
    () => {
      const resume = app.suspendStepHook("input.sample");
      app.stepN(2);
      resume();
    },
  ]) {
    change();
    publish();
    moveMouse(platform, 100, 100);
    app.step();
    expect(reader.pointer.worldPointer3D().kind).toBe("ray");
  }
});

test("suspending and resuming without a frame clears old aim", () => {
  const { app, platform, reader } = aimSession();
  moveMouse(platform, 100, 100);
  app.step();
  expect(reader.pointer.worldPointer3D().kind).toBe("ray");
  app.suspendStepHook("input.sample")();
  app.step();
  expect(reader.pointer.worldPointer3D().kind).toBe("absent");
  moveMouse(platform, 100, 100);
  app.step();
  app.time.hold(0).release();
  app.step();
  expect(reader.pointer.worldPointer3D().kind).toBe("absent");
});

test("moving or cancelling a joystick finger preserves another finger's aim", () => {
  const { app, platform, reader } = aimSession();
  const touch = (type: "pointerdown" | "pointermove" | "pointercancel", id: number, x: number) =>
    platform.input.emit({
      type,
      pointerType: "touch",
      id,
      x,
      y: 300,
      buttons: type === "pointercancel" ? 0 : 1,
    });
  touch("pointerdown", 1, 50);
  touch("pointerdown", 2, 350);
  app.step();
  const aim = reader.pointer.worldPointer3D();
  expect(aim.kind).toBe("ray");
  touch("pointermove", 1, 90);
  app.step();
  expect(reader.pressed("fire")).toBe(true);
  expect(reader.pointer.worldPointer3D()).toEqual(aim);
  touch("pointercancel", 1, 90);
  app.step();
  expect(reader.pointer.worldPointer3D()).toEqual(aim);
});
