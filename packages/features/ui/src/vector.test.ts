import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { configureLogging, type LogRecord } from "@takten/log";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render } from "@takten/render";
import { textPlugin } from "@takten/text";

import {
  Box,
  evaluateArcSdf,
  iconPath,
  icons,
  inspect,
  inspectVectorGeometry,
  parseAndFlattenSvgPath,
  signal,
  Show,
  tessellateStrokedPath,
  UiApi,
  uiPlugin,
  Vector,
  VectorPathError,
  type HudPath,
  type UiNode,
} from "./index";

function setupUi(width = 800, height = 600) {
  const platform = headlessForTests({
    viewport: {
      width,
      height,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      occluded: [],
    },
  });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform, scale: 1 })),
  );
  app.get(Render).resize(width, height, 1);
  return { app, ui: app.get(UiApi) };
}

describe("Retained HUD Vector primitives & compiled paths (Change #11)", () => {
  test("Compile a curved icon and hole (all 20 SVG commands, non-square viewBox, <=0.125 chord error, nonzero vs evenodd)", () => {
    // Exercise every absolute and relative SVG command: M m L l H h V v C c S s Q q T t A a Z z
    const allCommands =
      "M 2 2 L 6 2 l 4 0 H 14 h 2 V 6 v 2 C 18 10 20 12 20 14 c 0 2 -2 4 -4 4 S 12 16 12 14 s -2 -2 -4 -2 Q 6 12 6 14 q 0 2 -2 2 T 2 14 t 0 -2 A 2 2 0 0 1 4 10 a 2 2 0 0 0 0 -4 Z m 2 2 l 1 1 z";
    const parsed = parseAndFlattenSvgPath(allCommands, {
      source: "all-commands.svg",
      chordError: 0.125,
    });
    expect(parsed.subpaths.length).toBe(2);
    expect(parsed.subpaths[0]!.closed).toBe(true);
    expect(parsed.subpaths[1]!.closed).toBe(true);
    expect(parsed.commandCount).toBeGreaterThanOrEqual(20);

    // Non-square viewBox (48x24) with circular arc: uniform fit into 24x24 (scale = 0.5, ty = 6) with chord error <= 0.125!
    const circleInWideBox = iconPath("M 12 12 A 12 12 0 1 0 36 12 A 12 12 0 1 0 12 12 Z", {
      x: 0,
      y: 0,
      width: 48,
      height: 24,
    });
    expect(circleInWideBox.strokes.length).toBe(1);
    const pts = circleInWideBox.strokes[0]!;
    // True circle in 24x24 space has center (12, 12) and radius 6 (uniform scale 0.5, zero distortion!).
    let maxChordErr = 0;
    for (let i = 0; i + 3 < pts.length; i += 2) {
      const ax = pts[i]!;
      const ay = pts[i + 1]!;
      const bx = pts[i + 2]!;
      const by = pts[i + 3]!;
      // Vertices lie on circle of radius 6 around (12, 12).
      expect(Math.hypot(ax - 12, ay - 12)).toBeCloseTo(6, 3);
      // Chord midpoint distance to circle equals the exact sagitta (chord error).
      const mx = (ax + bx) * 0.5;
      const my = (ay + by) * 0.5;
      const err = Math.abs(6 - Math.hypot(mx - 12, my - 12));
      if (err > maxChordErr) maxChordErr = err;
    }
    expect(maxChordErr).toBeLessThanOrEqual(0.125);

    // Individually selectable new icons exist and stay inside [0..24]x[0..24].
    for (const name of ["direction", "aim", "ammunition", "pack", "map", "sound"] as const) {
      const shape = icons[name];
      expect(shape.strokes.length).toBeGreaterThan(0);
      expect(shape.width).toBeGreaterThan(0);
      for (const stroke of shape.strokes) {
        for (let i = 0; i < stroke.length; i++) {
          expect(stroke[i]!).toBeGreaterThanOrEqual(0);
          expect(stroke[i]!).toBeLessThanOrEqual(24);
        }
      }
    }

    // Two concentric squares with the SAME clockwise winding:
    // - nonzero: center (50, 50) is FILLED (winding = +2 != 0)
    // - evenodd: center (50, 50) is a HOLE (depth = 1, odd)
    const sameWinding = "M 0 0 H 100 V 100 H 0 Z M 25 25 H 75 V 75 H 25 Z";
    // Opposite winding inner square: BOTH nonzero and evenodd cut a hole at (50, 50)!
    const oppositeWinding = "M 0 0 H 100 V 100 H 0 Z M 25 25 V 75 H 75 V 25 Z";

    const { app, ui } = setupUi();
    let vNonzeroSame!: UiNode;
    let vEvenOddSame!: UiNode;
    let vNonzeroOpp!: UiNode;
    ui.mount(
      () => [
        (vNonzeroSame = Vector({
          position: "absolute",
          left: 0,
          top: 0,
          width: 100,
          height: 100,
          shape: { kind: "path", d: sameWinding, fillRule: "nonzero" },
          color: 0xffffff,
        })),
        (vEvenOddSame = Vector({
          position: "absolute",
          left: 0,
          top: 0,
          width: 100,
          height: 100,
          shape: { kind: "path", d: sameWinding, fillRule: "evenodd" },
          color: 0xffffff,
        })),
        (vNonzeroOpp = Vector({
          position: "absolute",
          left: 0,
          top: 0,
          width: 100,
          height: 100,
          shape: { kind: "path", d: oppositeWinding, fillRule: "nonzero" },
          color: 0xffffff,
        })),
      ],
      { safeArea: false },
    );
    app.frame(1 / 60);

    const gNonzeroSame = inspectVectorGeometry(vNonzeroSame)!;
    const gEvenOddSame = inspectVectorGeometry(vEvenOddSame)!;
    const gNonzeroOpp = inspectVectorGeometry(vNonzeroOpp)!;

    // Ring body at (10, 10) is filled in all three.
    expect(gNonzeroSame.containsPoint(10, 10)).toBe(true);
    expect(gEvenOddSame.containsPoint(10, 10)).toBe(true);
    expect(gNonzeroOpp.containsPoint(10, 10)).toBe(true);

    // Center (50, 50) obeys fillRule!
    expect(gNonzeroSame.containsPoint(50, 50)).toBe(true);
    expect(gEvenOddSame.containsPoint(50, 50)).toBe(false);
    expect(gNonzeroOpp.containsPoint(50, 50)).toBe(false);
  });

  test("Reject path data (located source, command, charIndex, property, limit; preserves prior valid geometry)", () => {
    // 1. Invalid command letter reports source, command, and exact charIndex.
    try {
      parseAndFlattenSvgPath("M 0 0 L 10 10 X 5 5", { source: "bad-cmd.svg" });
      expect.unreachable("should reject unsupported command X");
    } catch (err) {
      expect(err).toBeInstanceOf(VectorPathError);
      const vErr = err as VectorPathError;
      expect(vErr.source).toBe("bad-cmd.svg");
      expect(vErr.command).toBe("X");
      expect(vErr.charIndex).toBe(14);
    }

    // 2. Exceeded segment budget reports source, command, charIndex, and limit.
    try {
      parseAndFlattenSvgPath("M 0 0 L 1 0 L 2 0 L 3 0 L 4 0", {
        source: "budget.svg",
        maxSegments: 2,
      });
      expect.unreachable("should reject segment overflow");
    } catch (err) {
      expect(err).toBeInstanceOf(VectorPathError);
      const vErr = err as VectorPathError;
      expect(vErr.source).toBe("budget.svg");
      expect(vErr.limit).toBe(2);
      expect(vErr.command).toBe("L");
      expect(vErr.charIndex).toBeGreaterThan(0);
    }

    // 3. Invalid ring radius on live Vector reports offending property and limit BEFORE replacing valid geometry.
    const { app, ui } = setupUi();
    const shapeSig = signal<HudPath>({
      kind: "arc",
      cx: 40,
      cy: 40,
      inner: 20,
      outer: 30,
      start: 0,
      sweep: Math.PI,
    });
    let vecNode!: UiNode;
    ui.mount(
      () =>
        (vecNode = Vector({
          width: 80,
          height: 80,
          shape: shapeSig,
          color: 0x00ff88,
          source: "ring-widget",
        })),
      { safeArea: false },
    );
    app.frame(1 / 60);
    const validBefore = vecNode.vector;
    expect(validBefore?.outer).toBe(30);
    expect(validBefore?.inner).toBe(20);

    // Attempt to set inner > outer: must throw located error AND leave valid geometry intact!
    let caught: unknown;
    try {
      shapeSig.set({
        kind: "arc",
        cx: 40,
        cy: 40,
        inner: 35,
        outer: 30,
        start: 0,
        sweep: Math.PI,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(VectorPathError);
    expect((caught as VectorPathError).source).toBe("ring-widget");
    expect((caught as VectorPathError).property).toBe("inner");
    expect((caught as VectorPathError).limit).toBe(30);
    expect(vecNode.vector).toBe(validBefore);
    expect(vecNode.vector?.inner).toBe(20);
  });

  test("Draw an empty and a complete ring (zero vs full sweep, clockwise radians, moving dash phase, chunk splits)", () => {
    // Zero sweep stays completely clear everywhere.
    expect(evaluateArcSdf(50 + 25, 50, 50, 50, 20, 30, 0, 0, 0)).toBeGreaterThan(100);
    // Full sweep (2*PI) closes seamlessly at start (angle 0) and every other angle.
    expect(evaluateArcSdf(50 + 25, 50, 50, 50, 20, 30, 0, Math.PI * 2, 0)).toBeLessThan(0);
    expect(evaluateArcSdf(50 - 25, 50, 50, 50, 20, 30, 0, Math.PI * 2, 0)).toBeLessThan(0);
    expect(evaluateArcSdf(50, 50 + 25, 50, 50, 20, 30, 0, Math.PI * 2, 0)).toBeLessThan(0);
    expect(evaluateArcSdf(50, 50 - 25, 50, 50, 20, 30, 0, Math.PI * 2, 0)).toBeLessThan(0);
    // Hole inside full ring stays clear.
    expect(evaluateArcSdf(50, 50, 50, 50, 20, 30, 0, Math.PI * 2, 0)).toBeGreaterThan(0);

    // Positive sweep runs CLOCKWISE in Y-down UI coords: start=0, sweep=+PI/2 covers (+X, +Y) quadrant, NOT (+X, -Y).
    const q4 = evaluateArcSdf(50 + 18, 50 + 18, 50, 50, 20, 30, 0, Math.PI / 2, 0);
    const q1 = evaluateArcSdf(50 + 18, 50 - 18, 50, 50, 20, 30, 0, Math.PI / 2, 0);
    expect(q4).toBeLessThan(0);
    expect(q1).toBeGreaterThan(0);

    // Moving dash phase flips a fixed point on the ring between dash (inside) and gap (outside).
    const dash: readonly [number, number] = [10, 10];
    const atPhase0 = evaluateArcSdf(50 + 25, 50 + 5, 50, 50, 20, 30, 0, Math.PI * 2, 0, dash, 0);
    const atPhase10 = evaluateArcSdf(50 + 25, 50 + 5, 50, 50, 20, 30, 0, Math.PI * 2, 0, dash, 10);
    expect(atPhase0 < 0).toBe(true);
    expect(atPhase10 > 0).toBe(true);

    // Chunk splitting preserves draw order across tight vertex/index limits.
    const pts = new Float32Array(200);
    for (let i = 0; i < 100; i++) {
      pts[i * 2] = i * 4;
      pts[i * 2 + 1] = (i % 2) * 10;
    }
    const chunks = tessellateStrokedPath([{ points: pts, closed: false }], 2, undefined, 0, {
      maxChunkVertices: 32,
      maxChunkIndices: 48,
    });
    expect(chunks.length).toBeGreaterThan(3);
    // Verify monotonic X draw order across chunks.
    let prevMaxX = -Infinity;
    for (const chunk of chunks) {
      expect(chunk.positions.length / 2).toBeLessThanOrEqual(32);
      expect(chunk.indices.length).toBeLessThanOrEqual(48);
      const firstX = chunk.positions[0]!;
      expect(firstX).toBeGreaterThanOrEqual(prevMaxX - 6);
      prevMaxX = chunk.positions[chunk.positions.length - 2]!;
    }
  });

  test("Run a cooldown for 600 frames (zero rebuilds, zero new CPU geometry bytes, zero layout, zero visible-signal warnings)", () => {
    const warnings: LogRecord[] = [];
    configureLogging({
      level: "warning",
      sinks: [
        (record) => {
          if (record.level === "warning") warnings.push(record);
        },
      ],
    });
    const { app, ui } = setupUi();
    const sweepSig = signal(Math.PI * 2);
    const colorSig = signal(0x38bdf8);
    const phaseSig = signal(0);
    let vecNode!: UiNode;
    ui.mount(
      () =>
        (vecNode = Vector({
          width: 80,
          height: 80,
          shape: {
            kind: "sector",
            cx: 40,
            cy: 40,
            outer: 36,
            inner: 24,
            start: -Math.PI / 2,
            sweep: sweepSig,
          },
          color: colorSig,
          dash: [8, 6],
          dashOffset: phaseSig,
        })),
      { safeArea: false },
    );

    // Warmup frame.
    app.frame(1 / 60);
    const initialGeoRev = vecNode.vector!.geometryRevision;
    ui.resetDiagnostics();

    for (let i = 1; i <= 600; i++) {
      sweepSig.set(((600 - i) / 600) * Math.PI * 2);
      colorSig.set(i % 2 === 0 ? 0x38bdf8 : 0xf97316);
      phaseSig.set(i * 0.5);
      app.frame(1 / 60);
    }

    const diag = ui.diagnostics;
    expect(vecNode.vector!.geometryRevision).toBe(initialGeoRev);
    expect(diag.vectorRebuilds).toBe(0);
    expect(diag.vectorGeometryBytes).toBe(0);
    expect(diag.layouts).toBe(0);
    expect(warnings).toHaveLength(0);
  });

  test("Inspect a changed shape (nested rounded clips, topology update, restore, zero post-unmount notifications)", () => {
    const { app, ui } = setupUi();
    const shapeSig = signal<HudPath>({
      kind: "polyline",
      xy: new Float32Array([0, 50, 120, 50]),
      closed: false,
    });
    const colorSig = signal(0xffffff);
    let reads = 0;
    let vecNode!: UiNode;
    const unmount = ui.mount(
      () =>
        Box(
          {
            position: "absolute",
            left: 20,
            top: 20,
            width: 100,
            height: 100,
            overflow: "hidden",
            radius: 24,
          },
          Box(
            {
              position: "absolute",
              left: 10,
              top: 10,
              width: 80,
              height: 80,
              overflow: "hidden",
              radius: 16,
            },
            (vecNode = Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 120,
              height: 100,
              shape: () => {
                reads++;
                return shapeSig();
              },
              color: colorSig,
              strokeWidth: 6,
            })),
          ),
        ),
      { safeArea: false },
    );

    app.frame(1 / 60);
    const snapBefore = inspectVectorGeometry(vecNode)!;
    expect(snapBefore.clips.length).toBe(2);
    // Line runs at local y=50 -> screen y = 20 + 10 + 50 = 80, screen x from 30..150, clipped to inner clip [30..110]!
    expect(snapBefore.containsPoint(60, 80)).toBe(true);
    expect(snapBefore.containsPoint(125, 80)).toBe(false); // clipped outside inner clip right edge (110)
    // Corner of inner clip (30, 30) with radius 16 is clipped out!
    expect(snapBefore.containsPoint(31, 31)).toBe(false);

    // Change polyline topology to cross the top-left rounded corner (local y=2 -> screen y=32).
    const revBefore = vecNode.vector!.geometryRevision;
    shapeSig.set({
      kind: "polyline",
      xy: new Float32Array([0, 2, 120, 2]),
      closed: false,
    });
    app.frame(1 / 60);
    const snapAfter = inspectVectorGeometry(vecNode)!;
    expect(snapAfter.geometryRevision).toBeGreaterThan(revBefore);
    // Middle of top edge (70, 32) is inside rounded clip; far top-left (32, 32) is clipped by rTL=16 corner!
    expect(snapAfter.containsPoint(70, 32)).toBe(true);
    expect(snapAfter.containsPoint(32, 32)).toBe(false);
    expect(snapAfter.containsPoint(115, 32)).toBe(false);

    // Root inspect() exposes diagnostics.
    const rootInspected = inspect(ui.root);
    expect(rootInspected.diagnostics?.vectorRebuilds).toBeGreaterThanOrEqual(2);
    expect(rootInspected.diagnostics?.vectorGeometryBytes).toBeGreaterThan(0);

    // Unmount and verify later writes produce ZERO notifications or rebuilds.
    unmount();
    app.frame(1 / 60);
    ui.resetDiagnostics();
    const readsAfterUnmount = reads;
    shapeSig.set({
      kind: "polyline",
      xy: new Float32Array([0, 10, 50, 10]),
      closed: false,
    });
    colorSig.set(0xff0000);
    app.frame(1 / 60);
    expect(ui.diagnostics.vectorRebuilds).toBe(0);
    for (let i = 0; i < 30 && ui.leaving.size; i++) app.frame(1 / 60);
    expect(vecNode.vector).toBeUndefined();
    expect(reads).toBe(readsAfterUnmount);
  });
});

test("coordinates and expanded dashes have hard budgets before mesh replacement", () => {
  const { ui, app } = setupUi();
  const shape = signal<HudPath>({ kind: "path", d: "M0 0H1" });
  let node!: UiNode;
  ui.mount(() => (node = Vector({ shape, dash: [0.01, 0.01], color: 0xffffff, source: "meter" })));
  app.frame(0);
  const before = node.vector;
  expect(() => shape.set({ kind: "path", d: "M0 0 H1000" })).toThrow(/meter.*limit/);
  expect(node.vector).toBe(before);
  expect(() => parseAndFlattenSvgPath("M0 0 L1e40 1")).toThrow(VectorPathError);
});

test("the direction icon points along positive X at zero rotation", () => {
  const [tipX, tipY, backX, , notchX] = icons.direction.strokes[0]!;
  expect(tipY).toBe(12);
  expect(tipX).toBeGreaterThan(notchX!);
  expect(notchX).toBeGreaterThan(backX!);
});

test("crossing contours, bow ties and outer bevels cover the right pixels", () => {
  const { ui, app } = setupUi();
  const path = (d: string, strokeWidth = 0) =>
    Vector({
      position: "absolute",
      left: 0,
      top: 0,
      width: 30,
      height: 30,
      color: 0xffffff,
      shape: { kind: "path", d, fillRule: "evenodd" },
      strokeWidth,
    });
  let nodes!: UiNode[];
  ui.mount(
    () =>
      (nodes = [
        path("M0 0H10V10H0Z M5 0H15V10H5Z"),
        path("M0 0L10 10L0 10L10 0Z"),
        path("M0 10 H10 V20", 4),
        path("M0 10 H10 V0", 4),
      ]),
  );
  app.frame(0);
  const hit = (i: number, x: number, y: number) =>
    inspectVectorGeometry(nodes[i]!)!.containsPoint(x, y);
  expect(hit(0, 7, 4)).toBe(false);
  expect(hit(0, 12, 4)).toBe(true);
  expect(hit(1, 5, 2)).toBe(true);
  expect(hit(1, 5, 8)).toBe(true);
  expect(hit(1, 1, 5)).toBe(false);
  expect(hit(2, 10.5, 9.5)).toBe(true);
  expect(hit(3, 10.5, 10.5)).toBe(true);
});

test("screen scale and density control the path error bucket", () => {
  const { ui, app } = setupUi();
  const scale = signal(1);
  let node!: UiNode;
  ui.mount(() =>
    Box(
      { scale },
      (node = Vector({ shape: { kind: "path", d: "M0 50 Q50 -30 100 50 Z" }, color: 1 })),
    ),
  );
  app.frame(0);
  const initial = node.vector!.geometryRevision;
  for (const [i, n] of [4, 8, 8].entries()) {
    scale.set(n);
    app.frame(0);
    expect(node.vector!.geometryRevision).toBe(initial + Math.min(2, i + 1));
  }
  app.get(Render).resize(800, 600, 2);
  app.frame(0);
  expect(node.vector!.geometryRevision).toBe(initial + 3);
});

test("inspection clips triangles to rotated and rounded shapes", () => {
  const { ui, app } = setupUi();
  let rotated!: UiNode;
  let corner!: UiNode;
  const clip = {
    width: 100,
    height: 100,
    overflow: "hidden",
    position: "absolute",
    top: 0,
    left: 0,
  } as const;
  ui.mount(() => [
    Box(
      { ...clip, rotate: Math.PI / 4 },
      (rotated = Vector({ shape: { kind: "path", d: "M0 0H100V100H0Z" }, color: 1 })),
    ),
    Box(
      { ...clip, radius: 50 },
      (corner = Vector({ shape: { kind: "path", d: "M1 1H4V4H1Z" }, color: 1 })),
    ),
  ]);
  app.frame(0);
  expect(inspectVectorGeometry(rotated)!.containsPoint(40, 25)).toBe(true);
  const outside = inspectVectorGeometry(corner)!;
  expect(outside.triangles).toHaveLength(0);
  expect(outside.clippedBounds).toBeUndefined();
});

test("exit keeps the last vector painted until the transition ends", () => {
  const { ui, app } = setupUi();
  const show = signal(true);
  let node!: UiNode;
  ui.mount(() =>
    Show(
      show,
      () =>
        (node = Vector({
          shape: { kind: "path", d: "M0 0H20V20Z" },
          color: 1,
          exit: { opacity: 0, transition: { duration: 0.3 } },
        })),
    ),
  );
  app.frame(1 / 60);
  show.set(false);
  app.frame(1 / 60);
  expect(ui.leaving.has(node)).toBe(true);
  expect(node.vector?.chunks.length).toBe(1);
  for (let i = 0; i < 30; i++) app.frame(1 / 60);
  expect(node.vector).toBeUndefined();
});
