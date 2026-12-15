import { defineComponent, defineRawResource, f32 } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { DebugDraw } from "@takten/render";
import {
  buildScene,
  ComponentRegistry,
  enterScene,
  parseDocument,
  provideScenes,
  sceneEntity,
  scenesPlugin,
} from "@takten/scene";
import { Transform2D, transformPlugin } from "@takten/transform";
import { describe, expect, test } from "bun:test";

import { drawGhostTrajectory, DEFAULT_MAX_GHOST_SAMPLES } from "./ghostTrajectory";
import { Timeline, type Write } from "./timeline";

const Input = defineRawResource("GhostInput", 4);
const Mover = defineComponent("Mover", { vx: f32(2), vy: f32(0) });

function createGhostTestGame() {
  const registry = new ComponentRegistry().register(Transform2D).register(Mover);
  const documents = new Map([
    [
      "a.scene",
      parseDocument(
        JSON.stringify({
          entities: {
            hero: { Transform2D: { x: 0, y: 0 }, Mover: { vx: 2, vy: 1 } },
          },
        }),
        "a.scene",
        registry,
      ),
    ],
  ]);
  const builtScene = buildScene("a.scene", { documents, registry });
  const timeline = new Timeline({ inputs: [Input], contentHash: "h1", codeHash: "h2" });

  const builder = createApp()
    .use(scenesPlugin)
    .use(transformPlugin)
    .component(Mover)
    .resource(Input)
    .beforeStep("input.sample", ({ world }) => {
      const bytes = world.rawResource(Input);
      return ({ stepIndex }) => {
        bytes[0] = stepIndex % 3;
      };
    })
    .system("update", "move", ({ world }) => () => {
      const boost = world.rawResource(Input)[0] ?? 0;
      world.query(Mover, Transform2D).each((eid) => {
        const { vx, vy } = world.get(eid, Mover);
        const t = world.get(eid, Transform2D);
        world.setField(eid, Transform2D, "x", t.x + vx + boost);
        world.setField(eid, Transform2D, "y", t.y + vy);
      });
    });

  for (const plugin of timeline.plugins) builder.use(plugin);
  const app = buildTestApp(builder);
  provideScenes(app, [builtScene], { resolveAsset: () => 0 });
  enterScene(app.world, "a.scene");
  app.world.flush();
  timeline.begin(app);

  const hero = sceneEntity(app.world, "hero")!;
  return { app, timeline, hero };
}

describe("Deliverable 1: Ghost Trajectory branch comparison", () => {
  test("captures bounded pre-edit baseline trajectory and fork step on retroactive-initial & step-override edits, renders dashed overlay, and cleans up on clear/resume", () => {
    const { app, timeline, hero } = createGhostTestGame();

    for (let i = 0; i < 40; i++) timeline.next();
    expect(timeline.end).toBe(40);
    timeline.seek(20);

    // Watch hero before applying retroactive-initial edit (vx: 2 -> 10).
    timeline.setGhostWatchedEntities(["hero"]);
    const preEditPosAt20 = { ...app.world.get(hero, Transform2D) };

    const fault = timeline.write(
      [
        {
          entity: hero,
          component: Mover,
          field: "vx",
          value: 10,
          scope: { kind: "retroactive-initial" },
        } as unknown as Write,
      ],
      { paused: true },
    );
    expect(fault).toBeNull();
    expect(timeline.step).toBe(20);
    expect(timeline.end).toBe(40);

    const ghost = timeline.ghostTrajectory();
    expect(ghost).not.toBeNull();
    expect(ghost!.scopeKind).toBe("retroactive-initial");
    expect(ghost!.forkStep).toBe(0);
    expect(ghost!.tracks).toHaveLength(1);
    const track = ghost!.tracks[0]!;
    expect(track.entityKey).toBe("hero");
    expect(track.points.length).toBeGreaterThan(2);
    expect(track.points.length).toBeLessThanOrEqual(DEFAULT_MAX_GHOST_SAMPLES);
    // Point at step 20 must reflect the pre-edit trajectory (not the new vx=10 trajectory!).
    const pointAt20 = track.points.find((p) => p.step === 20);
    expect(pointAt20).toBeDefined();
    expect(pointAt20!.x).toBeCloseTo(preEditPosAt20.x, 4);
    expect(pointAt20!.y).toBeCloseTo(preEditPosAt20.y, 4);
    // Current world at step 20 moved much farther due to vx=10.
    expect(app.world.get(hero, Transform2D).x).toBeGreaterThan(preEditPosAt20.x);

    // Further drag update (vx: 10 -> 15) keeps the original pre-edit baseline (does NOT overwrite with vx=10).
    timeline.write(
      [
        {
          entity: hero,
          component: Mover,
          field: "vx",
          value: 15,
          scope: { kind: "retroactive-initial" },
        } as unknown as Write,
      ],
      { paused: true },
    );
    const pointAfterDrag = timeline.ghostTrajectory()!.tracks[0]!.points.find((p) => p.step === 20);
    expect(pointAfterDrag!.x).toBeCloseTo(preEditPosAt20.x, 4);

    // Viewport overlay draws semi-transparent dashed polyline and fork marker into DebugDraw.
    const debug = new DebugDraw();
    drawGhostTrajectory(debug, timeline.ghostTrajectory(), 1);
    expect(debug.shapes.some((s) => s.kind === "path" && s.alpha < 1)).toBe(true);
    expect(debug.shapes.some((s) => s.kind === "circle" || s.kind === "text")).toBe(true);

    // Clearing ghost / resuming cleans up cleanly.
    timeline.clearGhostTrajectory();
    expect(timeline.ghostTrajectory()).toBeNull();

    // Test step-override fork step at step 25.
    timeline.seek(25);
    timeline.write(
      [
        {
          entity: hero,
          component: Mover,
          field: "vy",
          value: -5,
          scope: { kind: "step-override", step: 25 },
        } as unknown as Write,
      ],
      { paused: true },
    );
    const stepGhost = timeline.ghostTrajectory();
    expect(stepGhost).not.toBeNull();
    expect(stepGhost!.scopeKind).toBe("step-override");
    expect(stepGhost!.forkStep).toBe(25);
    expect(stepGhost!.tracks[0]!.points[0]!.step).toBe(25);

    // Resuming branches the future and clears ghost cleanly.
    timeline.resume();
    expect(timeline.ghostTrajectory()).toBeNull();
  });

  test("bounds sampled ghost points strictly to maxSamplesPerTrack over long recordings", () => {
    const { timeline, hero } = createGhostTestGame();
    for (let i = 0; i < 600; i++) timeline.next();
    timeline.seek(100);
    timeline.setGhostWatchedEntities(["hero"]);

    timeline.write(
      [
        {
          entity: hero,
          component: Mover,
          field: "vx",
          value: 8,
          scope: { kind: "retroactive-initial" },
        } as unknown as Write,
      ],
      { paused: true },
    );

    const ghost = timeline.ghostTrajectory()!;
    expect(ghost.tracks[0]!.points.length).toBeLessThanOrEqual(DEFAULT_MAX_GHOST_SAMPLES);
    // Still covers start and end of recorded span.
    expect(ghost.tracks[0]!.points[0]!.step).toBe(0);
    expect(ghost.tracks[0]!.points.at(-1)!.step).toBe(600);
  });

  test("MF-4: editing parameters while running (paused: false) preserves existing stepWrites and master recording", () => {
    const { app, timeline, hero } = createGhostTestGame();

    // Record 20 steps, inject a step-override at step 15, then seek back to step 5 and run live up to step 8.
    for (let i = 0; i < 20; i++) timeline.next();
    expect(timeline.end).toBe(20);
    timeline.seek(15);
    timeline.write(
      [
        {
          entity: hero,
          component: Mover,
          field: "vy",
          value: 7,
          scope: { kind: "step-override", step: 15 },
        } as unknown as Write,
      ],
      { paused: true },
    );
    expect([...timeline.stepOverrideEntries()]).toHaveLength(1);

    // Record 10 live steps, inject a step-override at step 8, then edit retroactively while still live (paused: false).
    timeline.seek(6);
    timeline.resume();
    expect(timeline.end).toBe(6);
    for (let i = 0; i < 4; i++) app.step(); // live advances to step 10 (this.replay === null).
    expect(timeline.step).toBe(10);

    // Inject step-override at step 8 (<= current live step 10) while paused: false.
    timeline.write(
      [
        {
          entity: hero,
          component: Mover,
          field: "vy",
          value: 9,
          scope: { kind: "step-override", step: 8 },
        } as unknown as Write,
      ],
      { paused: false },
    );
    expect([...timeline.stepOverrideEntries()].some(([step]) => step === 8)).toBe(true);

    timeline.setGhostWatchedEntities(["hero"]);
    timeline.write(
      [
        {
          entity: hero,
          component: Mover,
          field: "vx",
          value: 11,
          scope: { kind: "retroactive-initial" },
        } as unknown as Write,
      ],
      { paused: false },
    );

    // Existing step-override at step 8 (<= current step 10) MUST NOT be wiped by maybeCaptureGhostBaseline from step 0!
    expect([...timeline.stepOverrideEntries()].some(([step]) => step === 8)).toBe(true);
    expect(timeline.step).toBe(10);
    expect(timeline.end).toBe(10);

    const ghost = timeline.ghostTrajectory();
    expect(ghost).not.toBeNull();
    expect(ghost!.tracks[0]!.points.at(-1)!.step).toBe(10);

    // Continue stepping live after the edit -> master recording stays intact and coherent up to step 14.
    for (let i = 0; i < 4; i++) app.step();
    expect(timeline.step).toBe(14);
    expect(timeline.end).toBe(14);
    expect(app.world.get(hero, Transform2D).x).toBeGreaterThan(0);
  });
});
