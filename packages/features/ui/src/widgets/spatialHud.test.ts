import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp, ROLLBACK_WINDOW } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineEvent, NULL_ENTITY, type EntityId } from "@takten/ecs";
import { affine3D, type Affine3D, type Rect } from "@takten/math";
import { headlessForTests } from "@takten/platform/testing";
import {
  headlessRender,
  projectUnclipped3D,
  registerSpatialPointSampler3D,
  Render,
  resolveViewRef,
  view3D,
  viewRefOf,
  type View3D,
  type VisualPoint,
} from "@takten/render";
import { textPlugin } from "@takten/text";
import { addTransform3D, sampleTransform3D, Transform3D, transform3D } from "@takten/transform";

import {
  Box,
  FloatingNumberLayer,
  FloatingNumbers,
  Follow,
  Offscreen,
  signal,
  UiApi,
  uiPlugin,
  type PointerState,
  type ReadSignal,
  type UiNode,
} from "../index";

const STEP = 1 / 60;

function yawPitchQuat(yaw: number, pitch: number) {
  const cy = Math.cos(yaw / 2);
  const sy = Math.sin(yaw / 2);
  const cp = Math.cos(pitch / 2);
  const sp = Math.sin(pitch / 2);
  // qYaw * qPitch (Y then X)
  return {
    qx: cy * sp,
    qy: sy * cp,
    qz: -sy * sp,
    qw: cy * cp,
  };
}

function lookPose(eye: { x: number; y: number; z: number }, yaw = 0, pitch = 0): Affine3D {
  return affine3D.fromTRS(affine3D.identity(), {
    ...eye,
    ...yawPitchQuat(yaw, pitch),
    scaleX: 1,
    scaleY: 1,
    scaleZ: 1,
  });
}

function makeView3D(
  viewport: Rect,
  eye: { x: number; y: number; z: number },
  options: {
    yaw?: number;
    pitch?: number;
    fovY?: number;
    near?: number;
    far?: number;
    camera?: EntityId;
    seat?: number;
  } = {},
): View3D {
  return view3D({
    viewport,
    clearColor: 0x000000,
    pose: lookPose(eye, options.yaw ?? 0, options.pitch ?? 0),
    projection: {
      kind: "perspective",
      fovY: options.fovY ?? Math.PI / 3,
      near: options.near ?? 0.5,
      far: options.far ?? 100,
    },
    camera: options.camera ?? NULL_ENTITY,
    ...(options.seat !== undefined && { seat: options.seat }),
  });
}

describe("Spatial Follow, Offscreen indicators, and FloatingNumbers (Change #11)", () => {
  test("Orbit an actor under a scaled panel (split seats, rotating socket, zoom/UI scale, slot reuse)", () => {
    const platform = headlessForTests({
      viewport: {
        width: 1200,
        height: 600,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        occluded: [],
      },
    });
    const ui_ = uiPlugin({ platform, scale: 1.5 });
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(assetsPlugin)
        .use(transform3D())
        .use(headlessRender())
        .use(textPlugin())
        .use(ui_),
    );
    const render = app.get(Render);
    render.resize(1200, 600, 1);

    const actor = app.world.spawn();
    addTransform3D(app.world, actor, { x: 0, y: 0, z: -10 });

    let socketYaw = 0;
    let socketPresent = true;
    const socketOffset = { x: 0, y: 0.75, z: 0.25 };
    const socketPose = (): Affine3D =>
      affine3D.fromTRS(affine3D.identity(), {
        x: 1.2,
        y: 0.8,
        z: -10,
        ...yawPitchQuat(socketYaw, 0),
        scaleX: 1,
        scaleY: 1,
        scaleZ: 1,
      });
    registerSpatialPointSampler3D(app.world, {
      sample: (world, eid, socket, alpha) => {
        if (!world.isActive(eid)) return undefined;
        if (socket !== undefined) {
          return eid === actor && socket === "head" && socketPresent ? socketPose() : undefined;
        }
        return world.has(eid, Transform3D) ? sampleTransform3D(world, eid, alpha) : undefined;
      },
    });

    const cam0 = app.world.spawn();
    const cam1 = app.world.spawn();
    let v0 = makeView3D(
      { x: 0, y: 0, width: 600, height: 600 },
      { x: 0, y: 0, z: 0 },
      { camera: cam0, seat: 0 },
    );
    let v1 = makeView3D(
      { x: 600, y: 0, width: 600, height: 600 },
      { x: 3, y: 1, z: 1 },
      { yaw: 0.15, camera: cam1, seat: 1 },
    );
    render.setViews([v0, v1]);

    const visibleSig = signal(true);
    const targetSig = signal<VisualPoint | undefined>({
      world: "game",
      entity: actor,
      socket: "head",
      offset: socketOffset,
    });
    const literalSig = signal<VisualPoint | undefined>({ x: -1, y: 0.5, z: -8 });

    let label0!: UiNode;
    let label1!: UiNode;
    let literalLabel!: UiNode;
    const ui = app.get(UiApi);
    ui.mount(
      () =>
        Box({ position: "absolute", left: 40, top: 20, width: 500, height: 400, scale: 1.25 }, [
          (label0 = Follow(
            {
              space: "3d",
              at: targetSig,
              view: () => v0,
              origin: { x: 0.5, y: 1 },
              visible: visibleSig,
            },
            Box({ width: 48, height: 16 }),
          )),
          (label1 = Follow(
            {
              space: "3d",
              at: targetSig,
              view: () => v1,
              origin: { x: 0.5, y: 0.5 },
              visible: visibleSig,
            },
            Box({ width: 32, height: 20 }),
          )),
          (literalLabel = Follow(
            {
              space: "3d",
              at: literalSig,
              view: () => v0,
              origin: { x: 0, y: 0 },
            },
            Box({ width: 20, height: 10 }),
          )),
        ]),
      { safeArea: false },
    );

    app.frame(STEP);

    const checkOrigin = (
      node: UiNode,
      view: View3D,
      worldPt: { x: number; y: number; z: number },
      origin: { x: number; y: number },
    ) => {
      const proj = projectUnclipped3D(view, worldPt);
      expect(proj.kind).toBe("inside");
      if (proj.kind !== "inside") return;
      const scale = ui.viewport.peek().scale;
      const r = ui.rectOf(node);
      const actualX = r.x + r.width * origin.x;
      const actualY = r.y + r.height * origin.y;
      expect(Math.abs(actualX - proj.x / scale)).toBeLessThanOrEqual(1);
      expect(Math.abs(actualY - proj.y / scale)).toBeLessThanOrEqual(1);
    };

    const currentSocketWorld = () =>
      affine3D.transformPoint({ x: 0, y: 0, z: 0 }, socketPose(), socketOffset);

    expect(label0.concealed).toBe(false);
    expect(label1.concealed).toBe(false);
    expect(literalLabel.concealed).toBe(false);
    checkOrigin(label0, v0, currentSocketWorld(), { x: 0.5, y: 1 });
    checkOrigin(label1, v1, currentSocketWorld(), { x: 0.5, y: 0.5 });
    checkOrigin(literalLabel, v0, { x: -1, y: 0.5, z: -8 }, { x: 0, y: 0 });

    // Orbit socket, move cameras, change fovY (zoom), and verify zero unrelated layout.
    let layoutsDuringOrbit = 0;
    for (let i = 1; i <= 6; i++) {
      socketYaw = i * 0.45;
      v0 = makeView3D(
        { x: 0, y: 0, width: 600, height: 600 },
        { x: i * 0.15, y: 0.2, z: 0.5 },
        { yaw: -0.05 * i, fovY: Math.PI / 3 - i * 0.03, camera: cam0, seat: 0 },
      );
      v1 = makeView3D(
        { x: 600, y: 0, width: 600, height: 600 },
        { x: 2.5 - i * 0.1, y: 1, z: 1.5 },
        { yaw: 0.12, fovY: Math.PI / 3 + i * 0.02, camera: cam1, seat: 1 },
      );
      render.setViews([v0, v1]);
      app.frame(STEP);
      layoutsDuringOrbit += ui.lastPlacements;
      checkOrigin(label0, v0, currentSocketWorld(), { x: 0.5, y: 1 });
      checkOrigin(label1, v1, currentSocketWorld(), { x: 0.5, y: 0.5 });
    }
    expect(layoutsDuringOrbit).toBe(0);

    // Change UI zoom (effective UI scale changes) and verify alignment within 1 UI px.
    ui.zoom.set(1.2);
    app.frame(STEP);
    checkOrigin(label0, v0, currentSocketWorld(), { x: 0.5, y: 1 });
    checkOrigin(label1, v1, currentSocketWorld(), { x: 0.5, y: 0.5 });

    // Game-provided visibility gate conceals without layout.
    visibleSig.set(false);
    app.frame(STEP);
    expect(ui.lastPlacements).toBe(0);
    expect(label0.concealed).toBe(true);
    expect(label1.concealed).toBe(true);
    visibleSig.set(true);
    app.frame(STEP);
    expect(label0.concealed).toBe(false);

    // Missing socket hides marker.
    socketPresent = false;
    app.frame(STEP);
    expect(label0.concealed).toBe(true);
    socketPresent = true;
    app.frame(STEP);
    expect(label0.concealed).toBe(false);

    // Destroy actor and recycle its slot immediately: old generational EntityId must stay concealed!
    app.world.destroyImmediate(actor);
    const replacement = app.world.spawn();
    expect(replacement).not.toBe(actor);
    addTransform3D(app.world, replacement, { x: 0, y: 0, z: -10 });
    app.frame(STEP);
    expect(label0.concealed).toBe(true);
    expect(label1.concealed).toBe(true);

    // Pointing at the live replacement entity (without socket) works immediately.
    targetSig.set({ world: "game", entity: replacement, offset: { x: 0, y: 0.5, z: 0 } });
    app.frame(STEP);
    expect(label0.concealed).toBe(false);
    checkOrigin(label0, v0, { x: 0, y: 0.5, z: -10 }, { x: 0.5, y: 1 });
  });

  test("Aim past the host menu (offscreen clearance, extents, clockwise angle, metres, clipped states)", () => {
    const hostMenu: Rect = { x: 690, y: 8, width: 87, height: 32 };
    const safeArea = { top: 6, right: 10, bottom: 12, left: 24 };
    const platform = headlessForTests({
      viewport: {
        width: 800,
        height: 400,
        safeArea,
        occluded: [hostMenu],
      },
    });
    const ui_ = uiPlugin({ platform, scale: 1 });
    const app = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(transform3D())
        .use(headlessRender())
        .use(textPlugin())
        .use(ui_),
    );
    const render = app.get(Render);
    render.resize(800, 400, 1);

    let yaw = 0;
    let camEye = { x: 0, y: 0, z: 0 };
    const getView = () =>
      makeView3D({ x: 0, y: 0, width: 800, height: 400 }, camEye, {
        yaw,
        fovY: Math.PI / 3,
        near: 1,
        far: 60,
      });
    let currentView: View3D | undefined = getView();
    render.setViews([currentView]);

    const targetPos = signal<VisualPoint | undefined>({ x: 14, y: 6, z: -10 });
    let followNode!: UiNode;
    let offscreenNode!: UiNode;
    let pointerState!: ReadSignal<PointerState>;
    const reported: { angle: number; distance: number }[] = [];

    const ui = app.get(UiApi);
    ui.mount(
      () => [
        (followNode = Follow(
          { space: "3d", at: targetPos, view: () => currentView },
          Box({ width: 30, height: 14 }),
        )),
        (offscreenNode = Offscreen(
          {
            space: "3d",
            at: targetPos,
            view: () => currentView,
            inset: 8,
            onDirection: (angle, distance) => reported.push({ angle, distance }),
          },
          (s) => {
            pointerState = s;
            return Box({ width: 32, height: 28 });
          },
        )),
      ],
      { safeArea: false },
    );

    const overlaps = (a: Rect, b: Rect) =>
      a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

    // 1. Target is laterally outside toward top-right obscured host menu corner.
    app.frame(STEP);
    expect(followNode.concealed).toBe(true);
    expect(offscreenNode.concealed).toBe(false);
    const rect = ui.rectOf(offscreenNode);
    // Entire marker stays strictly inside usable safe viewport.
    expect(rect.x).toBeGreaterThanOrEqual(safeArea.left - 1e-3);
    expect(rect.y).toBeGreaterThanOrEqual(safeArea.top - 1e-3);
    expect(rect.x + rect.width).toBeLessThanOrEqual(800 - safeArea.right + 1e-3);
    expect(rect.y + rect.height).toBeLessThanOrEqual(400 - safeArea.bottom + 1e-3);
    // Zero overlap with host menu capsule.
    expect(overlaps(rect, hostMenu)).toBe(false);
    // Distance in metres from displayed eye.
    expect(pointerState().distance).toBeCloseTo(Math.hypot(14, 6, -10), 4);
    expect(reported.length).toBeGreaterThan(0);
    expect(reported[reported.length - 1]!.distance).toBeCloseTo(Math.hypot(14, 6, -10), 4);
    // Angle is top-right (negative Y in UI coords -> between -pi/2 and 0).
    expect(pointerState().angle).toBeLessThan(0);
    expect(pointerState().angle).toBeGreaterThan(-Math.PI / 2);

    // Avoidance depends on the final drawn extents, including parent motion.
    const projected = projectUnclipped3D(currentView, { x: 14, y: 6, z: -10 });
    if (projected.kind !== "outside") throw new Error("expected a point beyond the safe corner");
    offscreenNode.parent!.animate({ scale: [1, 2] }, { duration: 0.1, ease: "linear" });
    for (let i = 0; i < 6; i++) {
      const count = reported.length;
      app.frame(STEP);
      const r = ui.rectOf(offscreenNode);
      const angle = Math.atan2(projected.y - r.y - r.height / 2, projected.x - r.x - r.width / 2);
      expect(reported.length).toBe(count + 1);
      expect(reported.at(-1)!.angle).toBeCloseTo(angle, 8);
      expect(pointerState().angle).toBeCloseTo(angle, 8);
    }
    offscreenNode.parent!.animate({ scale: 1 }, "none");

    // 2. Directly to screen right -> clockwise angle == 0.
    targetPos.set({ x: 30, y: 0, z: -10 });
    app.frame(STEP);
    expect(offscreenNode.concealed).toBe(false);
    expect(pointerState().angle).toBeCloseTo(0, 4);
    expect(pointerState().distance).toBeCloseTo(Math.hypot(30, 0, -10), 4);

    // 3. Directly downward on screen -> clockwise angle == +pi/2.
    targetPos.set({ x: 0, y: -20, z: -10 });
    app.frame(STEP);
    expect(offscreenNode.concealed).toBe(false);
    expect(pointerState().angle).toBeCloseTo(Math.PI / 2, 4);

    // 4. Camera rotates so target is behind eye -> both concealed.
    yaw = Math.PI;
    currentView = getView();
    render.setViews([currentView]);
    app.frame(STEP);
    expect(followNode.concealed).toBe(true);
    expect(offscreenNode.concealed).toBe(true);

    // 5. Reset yaw; test near, far, and invalid (NaN) -> both concealed.
    yaw = 0;
    currentView = getView();
    render.setViews([currentView]);

    targetPos.set({ x: 0, y: 0, z: -0.4 }); // nearer than near (1.0)
    app.frame(STEP);
    expect(followNode.concealed).toBe(true);
    expect(offscreenNode.concealed).toBe(true);

    targetPos.set({ x: 0, y: 0, z: -80 }); // beyond far (60)
    app.frame(STEP);
    expect(followNode.concealed).toBe(true);
    expect(offscreenNode.concealed).toBe(true);

    targetPos.set({ x: Number.NaN, y: 0, z: -10 }); // invalid
    app.frame(STEP);
    expect(followNode.concealed).toBe(true);
    expect(offscreenNode.concealed).toBe(true);

    // 6. Unavailable view -> both concealed.
    targetPos.set({ x: 0, y: 0, z: -10 });
    currentView = undefined;
    app.frame(STEP);
    expect(followNode.concealed).toBe(true);
    expect(offscreenNode.concealed).toBe(true);

    // 7. Return inside view -> Follow shows and Offscreen yields cleanly.
    currentView = getView();
    render.setViews([currentView]);
    app.frame(STEP);
    expect(followNode.concealed).toBe(false);
    expect(offscreenNode.concealed).toBe(true);
  });

  test("Eight targets in one step (dedup, merge window, untargeted distinctness, reprojection)", () => {
    const platform = headlessForTests({
      viewport: {
        width: 1000,
        height: 600,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        occluded: [],
      },
    });
    const ui_ = uiPlugin({ platform, scale: 1 });
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(assetsPlugin)
        .use(transform3D())
        .use(headlessRender())
        .use(textPlugin())
        .use(ui_),
    );
    const render = app.get(Render);
    render.resize(1000, 600, 1);

    const cam = app.world.spawn();
    let v = makeView3D(
      { x: 0, y: 0, width: 1000, height: 600 },
      { x: 0, y: 0, z: 0 },
      { camera: cam, seat: 0 },
    );
    render.setViews([v]);
    const ref = viewRefOf(v, { game: app.world });

    const targets: EntityId[] = [];
    for (let i = 0; i < 8; i++) {
      const e = app.world.spawn();
      addTransform3D(app.world, e, { x: -3.5 + i, y: 0, z: -12 });
      targets.push(e);
    }

    const numbers = new FloatingNumbers({ max: 24, merge: 0.25 });
    const ui = app.get(UiApi);
    ui.mount(() => FloatingNumberLayer(numbers), { safeArea: false });
    app.frame(STEP);

    // Eight simultaneous hits on distinct targets.
    for (let i = 0; i < 8; i++) {
      numbers.push3D({
        space: "3d",
        at: { world: "game", entity: targets[i]! },
        value: 10 + i,
        look: "normal",
        target: { world: "game", entity: targets[i]! },
        view: ref,
        occurrence: `step1-target-${i}`,
      });
    }
    // Repeat exact same occurrence for target 0 -> suppressed!
    numbers.push3D({
      space: "3d",
      at: { world: "game", entity: targets[0]! },
      value: 99,
      look: "normal",
      target: { world: "game", entity: targets[0]! },
      view: ref,
      occurrence: "step1-target-0",
    });
    // New occurrence striking target 0 within merge window -> accumulates (10 + 15 = 25).
    numbers.push3D({
      space: "3d",
      at: { world: "game", entity: targets[0]! },
      value: 15,
      look: "normal",
      target: { world: "game", entity: targets[0]! },
      view: ref,
      occurrence: "step1-target-0-second",
    });
    // Two untargeted entries at the exact same position -> stay separate!
    numbers.push3D({
      space: "3d",
      at: { x: 0, y: 1.5, z: -12 },
      value: 7,
      look: "normal",
      view: ref,
      occurrence: "untargeted-a",
    });
    numbers.push3D({
      space: "3d",
      at: { x: 0, y: 1.5, z: -12 },
      value: 8,
      look: "normal",
      view: ref,
      occurrence: "untargeted-b",
    });

    app.frame(STEP);
    const snap = numbers.inspect();
    expect(snap.active).toBe(10); // 8 targets + 2 untargeted
    expect(snap.visible).toBe(10);
    const t0Item = snap.items.find(
      (item) =>
        typeof item.target === "object" &&
        item.target !== null &&
        item.target.entity === targets[0],
    );
    expect(t0Item?.value).toBe(25);
    const untargetedValues = snap.items
      .filter((item) => item.target === undefined)
      .map((item) => item.value)
      .sort((a, b) => a - b);
    expect(untargetedValues).toEqual([7, 8]);

    // Move actor 0 far away AND pan the camera: the captured hit point stays at original world coordinates and reprojects!
    const beforeX = t0Item!.x;
    app.world.mutate(targets[0]!, Transform3D, (t) => {
      t.x = 50;
    });
    v = makeView3D(
      { x: 0, y: 0, width: 1000, height: 600 },
      { x: 2, y: 0, z: 0 },
      { camera: cam, seat: 0 },
    );
    render.setViews([v]);
    app.frame(STEP);
    const after = numbers
      .inspect()
      .items.find(
        (item) =>
          typeof item.target === "object" &&
          item.target !== null &&
          item.target.entity === targets[0],
      );
    expect(after?.worldX).toBeCloseTo(-3.5, 5);
    expect(after!.x).toBeLessThan(beforeX - 10);
  });

  test("successive hits keep separate moving totals beside the projected point", () => {
    const viewport = { x: 0, y: 0, width: 800, height: 400 };
    const platform = headlessForTests({ viewport });
    const app = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(headlessRender())
        .use(textPlugin())
        .use(uiPlugin({ platform, scale: 1 })),
    );
    const render = app.get(Render);
    render.resize(800, 400, 1);
    const camera = app.world.spawn();
    const view = makeView3D(viewport, { x: 0, y: 0, z: 0 }, { camera });
    render.setViews([view]);
    const pool = new FloatingNumbers({ merge: 0.14 });
    const ui = app.get(UiApi);
    ui.mount(() => FloatingNumberLayer(pool), { safeArea: false });
    app.frame(STEP);
    const target = { world: "game", entity: app.world.spawn() } as const;
    const hit = {
      space: "3d",
      at: { x: 0, y: 0, z: -10 },
      view: viewRefOf(view, { game: app.world }),
      offset: { x: 51, y: -31 },
      target,
    } as const;
    pool.push3D({ ...hit, value: 65, occurrence: 1 });
    app.frame(STEP);
    const first = pool.inspect().items[0]!;
    for (let i = 0; i < 8; i++) app.frame(STEP);
    for (let frame = 0; frame < 22; frame++) {
      if (frame === 0 || frame === 6) {
        pool.push3D({ ...hit, look: "strong", value: 67, occurrence: 2 + frame });
      }
      app.frame(STEP);
      const [a, b] = pool.inspect().items;
      expect(a!.visible && b!.visible).toBeTrue();
      expect(b!.value).toBe(frame < 6 ? 67 : 134);
      expect(Math.abs(a!.x - b!.x) >= 32 || Math.abs(a!.y - b!.y) >= 25).toBeTrue();
    }
    expect(first).toMatchObject({ x: 451, y: 169, worldX: 0, worldY: 0, worldZ: -10 });
    render.setViews([makeView3D(viewport, { x: 0, y: 0, z: 5 }, { camera, fovY: 0.4 })]);
    app.frame(STEP);
    expect(pool.inspect().items[0]!.x).toBeCloseTo(451);

    // A nearby total gaining digits should leave an unrelated hit in place.
    pool.clearTimeline();
    render.setViews([view]);
    pool.push3D({ ...hit, value: 7, occurrence: 5 });
    const second = {
      ...hit,
      offset: { x: 77, y: -31 },
      target: { ...target, entity: app.world.spawn() },
    };
    pool.push3D({ ...second, value: 4, occurrence: 6 });
    app.frame(STEP);
    const original = pool.inspect().items;
    expect(original.map((item) => item.x)).toEqual([451, 477]);
    pool.push3D({ ...second, value: 118, occurrence: 7 });
    app.frame(STEP);
    const [steady, expanded] = pool.inspect().items;
    expect(steady!.x).toBe(451);
    expect(steady!.y).toBeLessThan(original[0]!.y);
    expect(steady!.y).toBeGreaterThan(original[0]!.y - 5);
    expect(expanded!.value).toBe(122);
    expect(
      Math.abs(steady!.x - expanded!.x) >= 32 || Math.abs(steady!.y - expanded!.y) >= 25,
    ).toBeTrue();

    // A smaller incoming number has to clear the larger one, even if the
    // preferred side is outside the camera's split-screen viewport.
    pool.clearTimeline();
    const split = { x: 400, y: 0, width: 400, height: 400 };
    render.setViews([makeView3D(split, { x: 0, y: 0, z: 0 }, { camera })]);
    const edge = { ...hit, at: { x: -5.6, y: 5.6, z: -10 }, offset: { x: -35, y: -31 } };
    pool.push3D({ ...edge, look: "strong", value: 100, occurrence: 10 });
    pool.push3D({ ...edge, value: 9, occurrence: 11 });
    for (let frame = 0; frame < 25; frame++) {
      if (frame === 4) pool.push3D({ ...edge, value: 115, occurrence: 12 });
      app.frame(STEP);
      const [large, small] = pool.inspect().items;
      expect(large!.visible && small!.visible).toBeTrue();
      expect(large!.x).toBeGreaterThanOrEqual(430);
      expect(large!.y).toBeGreaterThanOrEqual(14);
      expect(small!.x).toBeGreaterThanOrEqual(frame < 4 ? 406 : 418);
      expect(small!.y).toBeGreaterThanOrEqual(9);
      expect(Math.abs(large!.x - small!.x) >= 48 || Math.abs(large!.y - small!.y) >= 25).toBeTrue();
    }
    render.setViews([makeView3D(split, { x: 3, y: 0, z: 0 }, { camera })]);
    app.frame(STEP);
    expect(pool.inspect().visible).toBe(0);
  });

  test("a projected total clears the sight on a camera turn and returns after occlusion", () => {
    const viewport = { x: 400, y: 0, width: 400, height: 400 };
    const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
    const app = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(headlessRender())
        .use(textPlugin())
        .use(uiPlugin({ platform, scale: 2 })),
    );
    const render = app.get(Render);
    render.resize(800, 400, 1);
    const camera = app.world.spawn();
    const view = makeView3D(viewport, { x: 0, y: 0, z: 0 }, { camera });
    render.setViews([view]);
    let blocked = { x: 280, y: 80, width: 40, height: 40 };
    const pool = new FloatingNumbers({ avoid: () => [blocked] });
    app.get(UiApi).mount(() => FloatingNumberLayer(pool), { safeArea: false });
    app.frame(STEP);
    const hit = {
      space: "3d",
      at: { x: 0, y: 0, z: -10 },
      view: viewRefOf(view, { game: app.world }),
      offset: { x: 60, y: 0 },
      target: { world: "game", entity: app.world.spawn() },
    } as const;
    pool.push3D({ ...hit, value: 17, occurrence: 1 });
    app.frame(STEP);
    expect(pool.inspect().items[0]!.x).toBeCloseTo(360);
    render.setViews([makeView3D(viewport, { x: 3.46, y: 0, z: 0 }, { camera })]);
    for (let frame = 0; frame < 12; frame++) {
      if (frame === 3) pool.push3D({ ...hit, value: 85, occurrence: 2 });
      app.frame(STEP);
      const item = pool.inspect().items[0]!;
      expect(item.visible).toBeTrue();
      expect(item.value).toBe(frame < 3 ? 17 : 102);
      expect(item.x).toBeGreaterThanOrEqual(215);
      expect(item.x).toBeLessThanOrEqual(385);
      expect(Math.abs(item.x - 300) >= 35 || Math.abs(item.y - 100) >= 30).toBeTrue();
    }
    blocked = { x: 200, y: 0, width: 200, height: 200 };
    app.frame(STEP);
    expect(pool.inspect()).toMatchObject({ active: 1, visible: 0 });
    blocked = { x: 0, y: 0, width: 100, height: 200 };
    app.frame(STEP);
    expect(pool.inspect().items[0]).toMatchObject({ worldX: 0, visible: true, value: 102 });
  });

  test("Rewind across slot reuse (two seats, priority retirement, slot recycling, timeline restore)", () => {
    const platform = headlessForTests({
      viewport: {
        width: 1200,
        height: 600,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        occluded: [],
      },
    });
    const ui_ = uiPlugin({ platform, scale: 1 });
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(assetsPlugin)
        .use(transform3D())
        .use(headlessRender())
        .use(textPlugin())
        .use(ui_),
    );
    const render = app.get(Render);
    render.resize(1200, 600, 1);

    const cam0 = app.world.spawn();
    const cam1 = app.world.spawn();
    const v0 = makeView3D(
      { x: 0, y: 0, width: 600, height: 600 },
      { x: 0, y: 0, z: 0 },
      { camera: cam0, seat: 0 },
    );
    const v1 = makeView3D(
      { x: 600, y: 0, width: 600, height: 600 },
      { x: 0, y: 0, z: 0 },
      { camera: cam1, seat: 1 },
    );
    render.setViews([v0, v1]);
    const ref0 = viewRefOf(v0, { game: app.world });
    const ref1 = viewRefOf(v1, { game: app.world });

    const actor = app.world.spawn();
    addTransform3D(app.world, actor, { x: 0, y: 0, z: -10 });

    const numbers = new FloatingNumbers({
      max: 3,
      merge: 0.5,
      looks: {
        normal: { color: "#ffffff", fontSize: 18, duration: 1.0, pop: 1.2, rise: 24, priority: 0 },
        strong: { color: "#ffd23c", fontSize: 28, duration: 1.2, pop: 1.5, rise: 32, priority: 2 },
      },
    });
    const ui = app.get(UiApi);
    ui.mount(() => FloatingNumberLayer(numbers), { safeArea: false });
    app.frame(STEP);

    const baselineSnap = app.world.snapshot();

    // Two seats display hits on the same actor with the same occurrence ID: independent totals per seat!
    numbers.push3D({
      space: "3d",
      at: { world: "game", entity: actor },
      value: 20,
      look: "normal",
      target: { world: "game", entity: actor },
      view: ref0,
      occurrence: "hit-1",
    });
    numbers.push3D({
      space: "3d",
      at: { world: "game", entity: actor },
      value: 20,
      look: "normal",
      target: { world: "game", entity: actor },
      view: ref1,
      occurrence: "hit-1",
    });
    // Seat 0 receives an extra hit that only accumulates in seat 0.
    numbers.push3D({
      space: "3d",
      at: { world: "game", entity: actor },
      value: 12,
      look: "normal",
      target: { world: "game", entity: actor },
      view: ref0,
      occurrence: "hit-2",
    });
    app.frame(STEP);

    const seat0Item = numbers.inspect().items.find((i) => i.view?.seat === 0);
    const seat1Item = numbers.inspect().items.find((i) => i.view?.seat === 1);
    expect(seat0Item?.value).toBe(32);
    expect(seat1Item?.value).toBe(20);

    // Fill the 3rd slot with a high-priority strong hit, then push a 4th strong hit -> evicts oldest lowest-priority (seat0 or seat1 normal)!
    numbers.push3D({
      space: "3d",
      at: { x: 1, y: 0, z: -10 },
      value: 80,
      look: "strong",
      view: ref0,
      occurrence: "crit-1",
    });
    app.frame(STEP);
    expect(numbers.inspect().active).toBe(3);

    numbers.push3D({
      space: "3d",
      at: { x: -1, y: 0, z: -10 },
      value: 90,
      look: "strong",
      view: ref1,
      occurrence: "crit-2",
    });
    const afterEvict = numbers.inspect();
    expect(afterEvict.active).toBe(3);
    expect(afterEvict.retirements.length).toBe(1);
    expect(afterEvict.retirements[0]!.action).toBe("evicted");
    expect(afterEvict.retirements[0]!.reason).toBe("lower-priority");
    expect(afterEvict.retirements[0]!.victimLook).toBe("normal");
    expect(afterEvict.retirements[0]!.incomingLook).toBe("strong");

    // Fill remaining normal slot with a strong hit so all 3 slots are strong (priority 2).
    numbers.push3D({
      space: "3d",
      at: { x: 0, y: 1, z: -10 },
      value: 100,
      look: "strong",
      view: ref0,
      occurrence: "crit-3",
    });
    // Now push a lower-priority normal hit -> rejected because all active entries have higher priority!
    numbers.push3D({
      space: "3d",
      at: { x: 0, y: -1, z: -10 },
      value: 5,
      look: "normal",
      view: ref0,
      occurrence: "weak-rejected",
    });
    const afterReject = numbers.inspect();
    expect(afterReject.retirements[afterReject.retirements.length - 1]!.action).toBe("rejected");
    expect(afterReject.retirements[afterReject.retirements.length - 1]!.reason).toBe(
      "below-pool-priority",
    );

    // Destroy actor and recycle its slot: replacement actor does not merge with old actor's entry.
    numbers.clear();
    app.frame(STEP);
    numbers.push3D({
      space: "3d",
      at: { world: "game", entity: actor },
      value: 11,
      look: "normal",
      target: { world: "game", entity: actor },
      view: ref0,
      occurrence: "before-recycle",
    });
    app.world.destroyImmediate(actor);
    const recycled = app.world.spawn();
    addTransform3D(app.world, recycled, { x: 0, y: 0, z: -10 });
    numbers.push3D({
      space: "3d",
      at: { world: "game", entity: recycled },
      value: 22,
      look: "normal",
      target: { world: "game", entity: recycled },
      view: ref0,
      occurrence: "after-recycle",
    });
    app.frame(STEP);
    expect(
      numbers
        .inspect()
        .items.map((i) => i.value)
        .sort((a, b) => a - b),
    ).toEqual([11, 22]);

    // Rewind / restore timeline -> clears all stale entries and allows clean occurrence replay on restored timeline!
    app.world.restore(baselineSnap);
    app.frame(STEP);
    expect(numbers.inspect().active).toBe(0);
    expect(numbers.size).toBe(0);
    // Occurrence ID from before rewind is accepted cleanly on the restored timeline.
    numbers.push3D({
      space: "3d",
      at: { x: 0, y: 0, z: -10 },
      value: 33,
      look: "normal",
      view: ref0,
      occurrence: "hit-1",
    });
    app.frame(STEP);
    expect(numbers.inspect().active).toBe(1);
    expect(numbers.inspect().items[0]!.value).toBe(33);
    app.notifyTimelineSeek(-1);
    app.frame(STEP);
    expect(numbers.inspect().active).toBe(0);
  });
});

test("transformed origins and rotated marker bounds respect the displayed target", () => {
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform, scale: 1 })),
  );
  const render = app.get(Render);
  render.resize(800, 400, 1);
  const viewport = { x: 0, y: 0, width: 800, height: 400 };
  const view = makeView3D(viewport, { x: 0, y: 0, z: 0 });
  const target = { view, texture: 1, everyFrames: 0, clearAlpha: 1 };
  render.setViews([view], [target]);
  const ui = app.get(UiApi);
  let bar!: UiNode;
  let marker!: UiNode;
  ui.mount(() => [
    (bar = Follow({
      space: "3d",
      view: () => view,
      at: { x: 0, y: 0, z: -10 },
      scale: 2,
      origin: { x: 0, y: 0 },
      width: 50,
      height: 20,
    })),
    (marker = Offscreen(
      {
        space: "3d",
        view: () => view,
        at: { x: 40, y: 0, z: -10 },
        rotate: Math.PI / 2,
        inset: 0,
        width: 10,
        height: 60,
      },
      () => null,
    )),
  ]);
  app.frame(STEP);
  expect(ui.rectOf(bar)).toMatchObject({ x: 400, y: 200 });
  const box = ui.rectOf(marker);
  expect(marker.concealed).toBe(false);
  expect(box.x + box.width).toBeCloseTo(800);
  const moved = makeView3D(viewport, { x: 5, y: 0, z: 0 });
  render.setViews([view], [{ ...target, view: moved }]);
  const worlds = { game: app.world };
  const ref = viewRefOf(view, worlds, 1);
  const pool = new FloatingNumbers();
  ui.mount(() => FloatingNumberLayer(pool));
  pool.push3D({ space: "3d", at: { x: 0, y: 0, z: -10 }, value: 5, view: ref, occurrence: 0 });
  expect(resolveViewRef(render, ref, worlds)).toBe(view);
  app.frame(STEP);
  expect(render.displayedTarget(1)).toBe(view);
  expect(pool.inspect().items[0]!.x).toBeCloseTo(400);
  app.world.restore(app.world.snapshot());
  expect(resolveViewRef(render, ref, worlds)).toBe(moved);
  render.setViews([view], [{ ...target, view: moved, everyFrames: 1 }]);
  expect(resolveViewRef(render, ref, worlds)).toBe(moved);
});

function movingHitScene(
  events: (step: number) => { damage?: number; heal?: number; occurrence?: number } = () => ({
    damage: 1,
  }),
  merge = false,
  pool = new FloatingNumbers<"strong">(),
) {
  const hit = defineEvent("DisplayHit", () => ({ id: NULL_ENTITY, value: 0, occurrence: 0 }));
  const heal = defineEvent("DisplayHeal", () => ({ id: NULL_ENTITY, value: 0 }));
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  let actor: EntityId = NULL_ENTITY;
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(assetsPlugin)
      .use(transform3D())
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform, scale: 1 }))
      .use({
        name: "move",
        build(b) {
          b.event(hit)
            .event(heal)
            .system("update", "drift", (a) => (world) => {
              world.mutate(actor, Transform3D, (t) => {
                t.x += 1;
              });
              const { damage, heal: healing, occurrence = a.stepIndex } = events(a.stepIndex);
              if (damage !== undefined)
                world.events.emit(hit, (e) => {
                  e.id = actor;
                  e.value = damage;
                  e.occurrence = occurrence;
                });
              if (healing !== undefined)
                world.events.emit(heal, (e) => {
                  e.id = actor;
                  e.value = healing;
                });
            });
        },
      }),
  );
  actor = app.world.spawn();
  addTransform3D(app.world, actor, { z: -10 });
  const view = makeView3D({ x: 0, y: 0, width: 800, height: 400 }, { x: 0, y: 0, z: 0 });
  app.get(Render).setViews([view]);
  const ref = viewRefOf(view, { game: app.world });
  app.get(UiApi).mount(() => FloatingNumberLayer(pool));
  app.onceEvent(
    hit,
    (e) => (merge ? e.occurrence : e.id),
    (e) =>
      pool.push3D({
        space: "3d",
        at: { world: "game", entity: e.id },
        target: merge ? { world: "game", entity: e.id } : undefined,
        view: ref,
        value: e.value,
        look: "strong",
        occurrence: e.occurrence,
      }),
  );
  app.onceEvent(
    heal,
    (e) => e.id,
    (e, step) =>
      pool.push3D({
        space: "3d",
        at: { world: "game", entity: e.id },
        target: merge ? { world: "game", entity: e.id } : undefined,
        view: ref,
        value: e.value,
        look: "heal",
        occurrence: `heal-${step}`,
      }),
  );
  return { app, actor, pool };
}

test.each(["discard", "replace", "replay", "discard-first"])(
  "a merged number reflects the surviving deliveries after correction: %s",
  (correction) => {
    let corrected = false;
    const { app, pool } = movingHitScene((step) => {
      if (step === 0) return corrected && correction === "discard-first" ? {} : { damage: 17 };
      if (corrected && correction === "discard") return {};
      if (corrected && correction === "replace") return { damage: 34, occurrence: 3 };
      return { damage: 17 };
    }, true);
    const start = app.world.snapshot();
    app.step();
    app.frame(0);
    const first = app.world.snapshot();
    const original = pool.inspect().items[0]!;
    app.step();
    app.frame(0);
    expect(pool.inspect().items.map((item) => item.value)).toEqual([34]);
    corrected = true;
    const droppedFirst = correction === "discard-first";
    app.world.restore(droppedFirst ? start : first);
    app.stepN(droppedFirst ? 2 : 1);
    app.frame(0);
    const items = pool.inspect().items;
    const expected = { discard: 17, replace: 51, replay: 34, "discard-first": 17 };
    expect(items.map((item) => item.value)).toEqual([expected[correction]]);
    expect(items[0]!.occurrence).toBe(droppedFirst ? 1 : 0);
    expect(items[0]!.worldX).toBeCloseTo(original.worldX + Number(droppedFirst));
  },
);

test("a merged hit returns once when the correction spans several displayed frames", () => {
  const { app, pool } = movingHitScene((step) => ({ damage: step ? 34 : 17 }), true);
  const start = app.world.snapshot();
  const values = () => pool.inspect().items.map((item) => item.value);
  app.stepN(2);
  app.frame(0);
  expect(values()).toEqual([51]);
  const first = pool.inspect().items[0]!;
  app.world.restore(start);
  app.frame(0);
  expect(values()).toEqual([]);
  app.step();
  app.frame(0);
  expect(values()).toEqual([17]);
  app.step();
  app.frame(0);
  app.frame(0);
  expect(values()).toEqual([51]);
  expect(pool.inspect().items[0]!.worldX).toBe(first.worldX);
});

test("a later hit can reclaim a merged total after the earlier hits have faded during replay", () => {
  const { app, pool } = movingHitScene(
    (step) => {
      if (step === 0 || step === 12) return { damage: 17 };
      return step === 6 ? { damage: 34 } : {};
    },
    true,
    new FloatingNumbers({
      merge: 0.14,
      looks: { strong: { color: "#ffffff", fontSize: 17, duration: 0.53, pop: 1.18, rise: 27 } },
    }),
  );
  app.frame(STEP);
  const afterFirst = app.world.snapshot();
  const original = pool.inspect().items[0]!;
  for (let i = 0; i < 32; i++) app.frame(STEP);
  expect(pool.inspect().items.map((item) => item.value)).toEqual([68]);

  app.world.restore(afterFirst);
  // At 0.55s and 0.633s the confirmed subtotal has expired. The third hit lasts until 0.73s.
  for (let i = 0; i < 2; i++) {
    app.frame(5 * STEP);
    expect(pool.size).toBe(0);
  }
  app.frame(5 * STEP);
  expect(pool.inspect().items).toMatchObject([
    { value: 68, visible: true, occurrence: original.occurrence, worldX: original.worldX },
  ]);
  app.frame(0);
  expect(pool.activeSize).toBe(0);
});

test.each([1, 2])(
  "a new heal takes an expired slot before a pending total (capacity %i)",
  (max) => {
    let replay = false;
    const look = { color: "#ffffff", fontSize: 17, duration: 0.53, pop: 1.18, rise: 27 } as const;
    const { app, pool } = movingHitScene(
      (step) => {
        if (step === 0) return !replay && max === 2 ? { damage: 17, heal: 9 } : { damage: 17 };
        if (step === 4 && replay) return { heal: 50 };
        if (step === 6 || step === 12) return { damage: 17 };
        return {};
      },
      true,
      new FloatingNumbers({
        max,
        merge: 0.14,
        looks: { strong: look, heal: { ...look, priority: 2 } },
      }),
    );
    const start = app.world.snapshot();
    const amounts = () =>
      pool
        .inspect()
        .items.map((item) => item.value)
        .sort((a, b) => a - b);
    for (let i = 0; i < 32; i++) app.frame(STEP);
    expect(amounts()).toEqual(max === 1 ? [51] : [9, 51]);

    replay = true;
    app.world.restore(start);
    app.stepN(5);
    app.frame(0);
    expect(amounts()).toEqual([50]);
    app.stepN(8);
    app.frame(0);
    expect(amounts()).toEqual(max === 1 ? [50] : [50, 51]);
  },
);

test.each([0, 2])(
  "reclaim pending totals by priority, then by age (damage priority %i)",
  (priority) => {
    let corrected = false;
    const look = { color: "#ffffff", fontSize: 17, duration: 0.53, pop: 1, rise: 8 } as const;
    const { app, pool } = movingHitScene(
      (step) => {
        if (step === 0 || step === 6 || step === 12) return { damage: 17, heal: 10 };
        return corrected && step === 4 ? { damage: 50 } : {};
      },
      true,
      new FloatingNumbers({
        max: 2,
        merge: 0.14,
        looks: { strong: { ...look, priority }, heal: look },
      }),
    );
    app.frame(STEP);
    const first = app.world.snapshot();
    for (let i = 0; i < 32; i++) app.frame(STEP);
    const amounts = () =>
      pool
        .inspect()
        .items.map((item) => item.value)
        .sort((a, b) => a - b);
    expect(amounts()).toEqual([30, 51]);
    corrected = true;
    app.world.restore(first);
    app.stepN(4);
    app.frame(STEP);
    expect(amounts()).toEqual([50]);
    expect(pool.inspect().retirements).toMatchObject([
      {
        action: "evicted",
        reason: "pending-replay",
        victimLook: priority ? "heal" : "strong",
        victimBorn: 0,
      },
    ]);
    app.stepN(8);
    app.frame(STEP);
    expect(amounts()).toEqual(priority ? [50, 51] : [30, 50]);
  },
);

test("a new heal can use a high priority slot that expired before the placement pass", () => {
  const { app, pool } = movingHitScene(
    (step) => (step === 0 ? { damage: 17 } : step === 18 ? { heal: 22 } : {}),
    false,
    new FloatingNumbers({
      max: 1,
      looks: {
        strong: { color: "#ffffff", fontSize: 17, duration: 0.29, pop: 1, rise: 8, priority: 2 },
      },
    }),
  );
  for (let i = 0; i <= 18; i++) app.frame(STEP);
  expect(pool.inspect()).toMatchObject({ items: [{ value: 22, look: "heal" }], retirements: [] });
});

test("a long merge window never revives expired damage", () => {
  const { app, pool } = movingHitScene(
    (step) => (step === 0 || step === 18 ? { damage: 17 } : {}),
    true,
    new FloatingNumbers({
      merge: 0.4,
      looks: { strong: { color: "#ffffff", fontSize: 17, duration: 0.29, pop: 1, rise: 8 } },
    }),
  );
  for (let i = 0; i <= 18; i++) app.frame(STEP);
  expect(pool.inspect().items).toMatchObject([{ value: 17, occurrence: 18 }]);
});

test("a new heal during correction leaves room for the original hit to return", () => {
  let correcting = false;
  const { app, pool } = movingHitScene((step) =>
    step === 1 ? { damage: 34 } : correcting ? { heal: 12 } : {},
  );
  const start = app.world.snapshot();
  app.stepN(2);
  app.frame(0);
  const original = pool.inspect().items[0]!;
  correcting = true;
  app.world.restore(start);
  app.step();
  app.frame(0);
  expect(pool.inspect().items.map((item) => item.value)).toEqual([12]);
  app.step();
  app.frame(0);
  const items = pool.inspect().items;
  expect(items.map((item) => item.value).sort((a, b) => a - b)).toEqual([12, 34]);
  expect(items.find((item) => item.value === 34)?.worldX).toBe(original.worldX);
});

test("partial rollback keeps earlier and replayed hits and drops the discarded prediction", () => {
  const { app, pool } = movingHitScene();
  const hits = () => pool.inspect().items.map((item) => item.occurrence);
  app.step();
  app.frame(0);
  const afterFirst = app.world.snapshot();
  app.stepN(2);
  app.frame(0);
  expect(hits()).toEqual([0, 1, 2]);

  app.world.restore(afterFirst);
  app.step();
  app.frame(0);
  expect(hits()).toEqual([0, 1]);
});

test("onceEvent captures the current display sample on unequal frame lengths", () => {
  const { app, actor, pool } = movingHitScene();
  const start = app.world.snapshot();
  for (const n of [1, 0.85, 0.25, 1.35]) {
    const info = app.frame(STEP * n);
    if (!info.steps) continue;
    const pose = sampleTransform3D(app.world, actor, info.alpha)!;
    expect(pool.inspect().items.at(-1)!.worldX).toBeCloseTo(pose.m03, 5);
  }
  const before = pool.inspect().items.map((item) => item.worldX);
  expect(before).toHaveLength(3);
  app.world.restore(start);
  app.stepN(3);
  app.frame(0);
  expect(pool.inspect().items.map((item) => item.worldX)).toEqual(before);
  app.world.restore(start);
  app.frame(0);
  expect(pool.inspect().active).toBe(0);
});

test.each([true, false])(
  "aged hits survive local corrections and expire on deep restores (empty frame: %p)",
  (emptyFrame) => {
    let replaced = false;
    const { app, pool } = movingHitScene((step) => {
      if (step === 0) return { damage: 10, occurrence: 7 };
      if (replaced && step === 1) return { damage: 20, occurrence: 7 };
      return {};
    });
    const values = () => pool.inspect().items.map((item) => item.value);
    app.step();
    app.frame(0);
    const past = app.world.snapshot();
    app.step();
    const boundary = app.world.snapshot();
    app.stepN(ROLLBACK_WINDOW);
    app.frame(0);
    expect(values()).toEqual([10]);

    app.world.restore(boundary);
    app.stepN(ROLLBACK_WINDOW);
    app.frame(0);
    expect(values()).toEqual([10]);

    replaced = true;
    app.world.restore(past);
    if (emptyFrame) {
      app.frame(0);
      expect(values()).toEqual([]);
    }
    app.step();
    app.frame(0);
    expect(values()).toEqual([20]);
  },
);

test.each(["playing", "stepping_once"] as const)(
  "a new hit keeps a replayed heal in their shared pool during %s",
  (phase) => {
    let corrected = false;
    const { app, pool } = movingHitScene((step) => {
      if (step !== 1) return {};
      return corrected ? { damage: 20, heal: 5 } : { heal: 5 };
    });
    const values = () =>
      pool
        .inspect()
        .items.map((item) => item.value)
        .sort((a, b) => a - b);
    app.step();
    const past = app.world.snapshot();
    app.step();
    app.frame(0);
    expect(values()).toEqual([5]);

    corrected = true;
    app.setExecutionPhase(phase);
    app.world.restore(past);
    app.step();
    app.frame(0);
    expect(values()).toEqual([5, 20]);
  },
);
