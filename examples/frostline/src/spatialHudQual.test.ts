import { expect, spyOn, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Transform3D } from "@takten/transform";
import { UiApi, inspectVectorGeometry, type InspectedNode, type UiNode } from "@takten/ui";
import { Effect } from "effect";
import { configure } from "./main";
import { Round, Soldier, relayEntity } from "./state";

function findInspected(
  root: InspectedNode,
  predicate: (node: InspectedNode) => boolean,
): InspectedNode | undefined {
  if (predicate(root)) return root;
  for (const child of root.children) {
    const found = findInspected(child, predicate);
    if (found) return found;
  }
  return undefined;
}

function collectNodes(
  root: UiNode,
  predicate: (node: UiNode) => boolean,
  out: UiNode[] = [],
): UiNode[] {
  if (predicate(root)) out.push(root);
  for (const child of root.children) {
    collectNodes(child, predicate, out);
  }
  return out;
}

function rectsOverlap(
  a: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  b: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** Deterministic gameplay input trace covering movement, aiming, camera rotation, slide cooldown, and reload. */
function driveTraceStep(
  platform: Awaited<ReturnType<typeof createTestGame>>["platform"],
  frameIdx: number,
): void {
  const key = (code: string, down: boolean) =>
    platform.input.emit({ type: down ? "keydown" : "keyup", code });
  const phase = frameIdx % 120;
  if (phase === 0) key("KeyW", true);
  if (phase === 45) {
    key("KeyW", false);
    key("KeyD", true);
  }
  if (phase === 85) {
    key("KeyD", false);
    key("KeyA", true);
  }
  if (phase === 115) key("KeyA", false);
  // Trigger slide cooldown periodically
  if (phase === 10) key("ShiftLeft", true);
  if (phase === 12) key("ShiftLeft", false);
  // Rotate camera on discrete octant taps
  if (phase === 30) key("KeyE", true);
  if (phase === 32) key("KeyE", false);
  if (phase === 90) key("KeyQ", true);
  if (phase === 92) key("KeyQ", false);
  // Aim pointer smoothly across screen
  const px = 640 + Math.round(Math.cos(frameIdx * 0.09) * 210);
  const py = 360 + Math.round(Math.sin(frameIdx * 0.07) * 140);
  platform.input.emit({
    type: "pointermove",
    pointerType: "mouse",
    id: 1,
    x: px,
    y: py,
    buttons: 0,
  });
  // Brief firing burst + reload
  if (phase === 50) key("Space", true);
  if (phase === 54) key("Space", false);
  if (phase === 58) key("KeyR", true);
  if (phase === 60) key("KeyR", false);
}

test("five warmed 600-frame Frostline runs meet UI update budget with zero steady topology rebuilds, new CPU geometry bytes, and visible-signal warnings", async () => {
  const warningLines: string[] = [];
  // oxlint-disable-next-line no-console
  const warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    warningLines.push(args.map((a) => String(a)).join(" "));
  });

  const runMeans: number[] = [];
  let totalVectorRebuilds = 0;
  let totalVectorGeometryBytes = 0;
  let totalLayouts = 0;
  let totalTextMeasures = 0;

  try {
    // 1 warmup + 5 measured 600-frame runs on the exact same trace
    for (let run = 0; run < 6; run++) {
      const game = await createTestGame(import.meta.dir, {
        scene: "scenes/relay.scene",
        seed: 42,
        record: false,
      });
      try {
        const { app, platform } = game;
        const ui = app.get(UiApi);
        platform.setViewport({ width: 1280, height: 720, devicePixelRatio: 2 });

        // Deploy from title screen and warm up layout/initial vector build
        platform.input.emit({ type: "keydown", code: "Enter" });
        game.frame(3);
        platform.input.emit({ type: "keyup", code: "Enter" });
        for (let i = 0; i < 40; i++) {
          driveTraceStep(platform, i);
          game.frame();
        }
        // Release any held keys before steady trace window
        for (const code of [
          "KeyW",
          "KeyA",
          "KeyS",
          "KeyD",
          "ShiftLeft",
          "Space",
          "KeyR",
          "KeyE",
          "KeyQ",
        ]) {
          platform.input.emit({ type: "keyup", code });
        }
        game.frame(2);

        if (run === 0) {
          // Full 600-frame cold JIT warmup run before the 5 measured runs
          for (let f = 0; f < 600; f++) {
            driveTraceStep(platform, f);
            game.frame();
          }
          continue;
        }

        let uiMs = 0;
        const origUpdate = ui.update.bind(ui);
        ui.update = (dt: number) => {
          const t0 = performance.now();
          origUpdate(dt);
          uiMs += performance.now() - t0;
        };

        warningLines.length = 0;
        ui.resetDiagnostics();

        const frames = 600;
        for (let f = 0; f < frames; f++) {
          driveTraceStep(platform, f);
          game.frame();
        }

        const meanMs = uiMs / frames;
        runMeans.push(meanMs);
        totalVectorRebuilds += ui.diagnostics.vectorRebuilds;
        totalVectorGeometryBytes += ui.diagnostics.vectorGeometryBytes;
        totalLayouts += ui.diagnostics.layouts;
        totalTextMeasures += ui.diagnostics.textMeasures;

        expect(ui.diagnostics.vectorRebuilds).toBe(0);
        expect(ui.diagnostics.vectorGeometryBytes).toBe(0);

        const signalWarnings = warningLines.filter((line) => line.includes("consecutive frames"));
        expect(signalWarnings).toHaveLength(0);
      } finally {
        await game.close();
      }
    }

    const overallMeanMs = runMeans.reduce((a, b) => a + b, 0) / runMeans.length;
    expect(runMeans).toHaveLength(5);
    expect(overallMeanMs).toBeLessThan(0.18);
    expect(totalVectorRebuilds).toBe(0);
    expect(totalVectorGeometryBytes).toBe(0);
    process.stdout.write(
      JSON.stringify({
        runMeans,
        overallMeanMs,
        totalLayouts,
        totalTextMeasures,
        totalVectorRebuilds,
        totalVectorGeometryBytes,
      }) + "\n",
    );
  } finally {
    warnSpy.mockRestore();
  }
}, 45_000);

test("Frostline spatial HUD enforces rounded minimap clipping, offscreen safe bounds, host capsule clearance across camera rotation, and timeline restore", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  try {
    const { app, platform } = game;
    const ui = app.get(UiApi);
    const capsule = { x: 1120, y: 12, width: 124, height: 36 };
    platform.setViewport({
      width: 1280,
      height: 720,
      devicePixelRatio: 2,
      safeArea: { top: 8, right: 8, bottom: 8, left: 8 },
      occluded: [capsule],
    });

    platform.input.emit({ type: "keydown", code: "Enter" });
    game.frame(3);
    platform.input.emit({ type: "keyup", code: "Enter" });

    const player = relayEntity(app.world, "player");
    // Place storm at stage 4 (nextRadius = 9m, route 1 = [69, -38]) and place player ~34m away
    // so the safe zone is offscreen and inside the orthographic camera's near..far depth across all 360° turns.
    const match = app.world.query(Round).first();
    app.world.set(player, Transform3D, { x: 35, z: -38 });
    app.world.set(match, Round, {
      ring: "closing",
      stage: 4,
      route: 1,
      countdown: 500,
    });
    game.frame(4);

    // Check across full camera rotation (8 octants = 360 deg)
    const { scale, width: uiW, height: uiH } = ui.viewport();
    const capsuleUi = {
      x: capsule.x / scale,
      y: capsule.y / scale,
      width: capsule.width / scale,
      height: capsule.height / scale,
    };

    let visibleCount = 0;
    for (let turn = 0; turn < 8; turn++) {
      platform.input.emit({ type: "keydown", code: "KeyE" });
      game.frame(2);
      platform.input.emit({ type: "keyup", code: "KeyE" });
      game.frame(18);

      const indicator = findInspected(ui.inspect(), (n) => n.label === "Safe zone direction");
      expect(indicator).toBeDefined();
      const indicatorLive = collectNodes(ui.root, (n) => n.label === "Safe zone direction")[0]!;
      if (!indicatorLive.concealed) {
        visibleCount++;
        const r = indicator!.rect;
        expect(r.x).toBeGreaterThanOrEqual(0);
        expect(r.y).toBeGreaterThanOrEqual(0);
        expect(r.x + r.width).toBeLessThanOrEqual(uiW + 0.5);
        expect(r.y + r.height).toBeLessThanOrEqual(uiH + 0.5);
        // Must NEVER overlap the mini-game host capsule
        expect(rectsOverlap(r, capsuleUi)).toBe(false);
      }
    }
    expect(visibleCount).toBeGreaterThanOrEqual(6);

    // Programmatic rounded minimap clipping check on retained Vector storm rings
    const minimapBtn = collectNodes(ui.root, (n) => n.label === "Tactical map")[0]!;
    const minimapBox = minimapBtn.children[0]!;
    const minimapRect = ui.rectOf(minimapBox);
    const vectorChildren = collectNodes(minimapBox, (n) => n.vector !== undefined);
    expect(vectorChildren.length).toBeGreaterThanOrEqual(4);
    const marker = vectorChildren.find((node) => node.vector?.rgb === 0xe4ff2d)!;
    app.world.set(player, Soldier, { aimX: 0, aimZ: 1 });
    app.frame(0);
    expect(marker.paint.rotate).toBeCloseTo(Math.PI / 2);
    app.world.set(player, Soldier, { aimX: 1, aimZ: 0 });
    app.frame(0);
    expect(marker.paint.rotate).toBe(0);
    const stormFillNode = vectorChildren[0]!;
    const geom = inspectVectorGeometry(stormFillNode)!;
    expect(geom).toBeDefined();
    // Point well outside the minimap's clipped box must be clipped away
    expect(geom.containsPoint(minimapRect.x + minimapRect.width + 20, minimapRect.y + 10)).toBe(
      false,
    );
    // Point at the sharp corner (0.2, 0.2) outside the rounded radius=4 corner must be clipped away
    expect(geom.containsPoint(minimapRect.x + 0.2, minimapRect.y + 0.2)).toBe(false);

    // Timeline restore clears stale pooled floating numbers and preserves live indicator resampling
    const floatingLayer = collectNodes(ui.root, (n) => n.name === "FloatingNumbers")[0]!;
    expect(floatingLayer).toBeDefined();
    app.notifyTimelineSeek(app.stepIndex);
    game.frame(2);
    expect(floatingLayer.labels?.items.length ?? 0).toBe(0);
    // After timeline restore, the offscreen indicator still places cleanly
    const afterRestore = collectNodes(ui.root, (n) => n.label === "Safe zone direction")[0]!;
    expect(afterRestore.concealed).toBe(false);
  } finally {
    await game.close();
  }
}, 20_000);

test("Frostline simulation hashes are bit-identical with HUD enabled versus HUD disabled", async () => {
  const runAndHash = async (disableHud: boolean) => {
    const game = await createTestGame(import.meta.dir, {
      scene: "scenes/relay.scene",
      seed: 42,
      record: false,
      ...(disableHud && {
        configure: (options, start) =>
          Effect.map(configure(options, start), (b) =>
            b.startup((app) => {
              const ui = app.get(UiApi);
              ui.mount = () => () => {};
            }),
          ),
      }),
    });
    try {
      const { app, platform } = game;
      const ui = app.get(UiApi);
      platform.setViewport({ width: 1280, height: 720, devicePixelRatio: 2 });

      platform.input.emit({ type: "keydown", code: "Enter" });
      game.frame(3);
      platform.input.emit({ type: "keyup", code: "Enter" });

      const contentChildren = ui.inspect().children[0]?.children ?? [];
      if (disableHud) {
        expect(contentChildren).toHaveLength(0);
      } else {
        expect(contentChildren.length).toBeGreaterThan(0);
      }

      const hashes: number[] = [];
      for (let f = 0; f < 240; f++) {
        driveTraceStep(platform, f);
        game.frame();
        if (f === 59 || f === 119 || f === 179 || f === 239) {
          hashes.push(game.stateHash);
        }
      }
      const player = relayEntity(app.world, "player");
      const match = app.world.query(Round).first();
      return {
        hashes,
        soldier: { ...app.world.get(player, Soldier) },
        round: { ...app.world.get(match, Round) },
      };
    } finally {
      await game.close();
    }
  };

  const withHud = await runAndHash(false);
  const withoutHud = await runAndHash(true);
  expect(withHud.hashes).toEqual(withoutHud.hashes);
  expect(withHud.soldier).toEqual(withoutHud.soldier);
  expect(withHud.round).toEqual(withoutHud.round);
}, 30_000);
