import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Render, project3D } from "@takten/render";
import { ReplayPlayer, recordingFromBytes, replayPlugin } from "@takten/replay";
import { Effect } from "effect";

import { Defeated, Guardian, Impact } from "./rules";

async function replay(game: Awaited<ReturnType<typeof createTestGame>>) {
  const { configure, inputs } = await import("./main");
  const recording = recordingFromBytes(game.recording());
  const other = await createTestGame(import.meta.dir, {
    seed: recording.seed,
    record: false,
    viewport: { width: 390, height: 844 },
    configure: (options) =>
      Effect.map(configure(options, undefined, false), (builder) => builder.use(replayPlugin)),
  });
  try {
    const { contentHash, codeHash } = recording;
    const player = new ReplayPlayer(other.app, recording, { inputs, contentHash, codeHash });
    try {
      expect(player.run({ stopAtDivergence: true })).toBeNull();
      expect(other.stateHash).toBe(game.stateHash);
    } finally {
      player.dispose();
    }
  } finally {
    await other.close();
  }
}

test("recorded strikes follow a moving shield through orbit, a miss and restart", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42 });
  try {
    const { app, platform } = game;
    const guardian = () => app.world.get(game.entities(Guardian)[0]!, Guardian);
    const contacts: number[][] = [];
    const projected: { x: number; y: number }[] = [];
    app.onceEvent(
      Impact,
      (e) => e.owner,
      (e) => {
        contacts.push([e.localX, e.localY, e.localZ]);
        const view = app.get(Render).displayedViews[0];
        if (view?.kind !== "3d") throw new Error("missing contact view");
        const point = project3D(view, e);
        if (point.kind !== "visible") throw new Error("contact outside frame");
        projected.push(point);
        expect(Math.hypot(e.x - e.cx, e.y - e.cy, e.z - e.cz)).toBeCloseTo(e.radius, 5);
      },
    );
    const key = (code: string) => {
      platform.input.emit({ type: "keydown", code });
      platform.input.emit({ type: "keyup", code });
      game.step();
      game.frame();
    };
    game.frame();
    key("Space");
    expect(guardian().hp).toBe(5);
    key("KeyD");
    expect(guardian().orbit).toBeGreaterThan(0);
    game.step(25);
    game.frame();
    function tap(pointerType: "mouse" | "touch", dx: number, dy: number) {
      const view = app.get(Render).displayedViews[0];
      if (view?.kind !== "3d") throw new Error("missing arena view");
      const { x, y, z } = guardian();
      const point = project3D(view, { x: x + dx, y: y + dy, z });
      if (point.kind !== "visible") throw new Error("target outside frame");
      const pointer = { pointerType, id: 1, x: point.x, y: point.y };
      platform.input.emit({ ...pointer, type: "pointerdown", buttons: 1 });
      platform.input.emit({ ...pointer, type: "pointerup", buttons: 0 });
      const previous = projected.length;
      game.step();
      game.frame();
      const contact = projected[previous];
      if (contact) expect(Math.hypot(contact.x - point.x, contact.y - point.y)).toBeLessThan(2);
    }
    tap("touch", 0, 0.8);
    tap("mouse", -0.8, 0);
    tap("mouse", 1.7, 0);
    expect(guardian().hp).toBe(3);
    expect(contacts).toHaveLength(3);
    expect(contacts[1]![1]).toBeGreaterThan(0.4);
    expect(contacts[2]![0]).toBeLessThan(-0.4);
    key("BracketRight");
    expect(guardian().radius).toBeCloseTo(1.35);
    await replay(game);
    key("KeyR");
    game.step(2);
    expect(guardian().hp).toBe(6);
    expect(guardian().orbit).toBe(0);
  } finally {
    await game.close();
  }
});

test("the hazard, dodge, interrupted swing, lost branch and final strike share the duel rules", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42 });
  try {
    const { app, platform } = game;
    let defeats = 0;
    app.onceEvent(
      Defeated,
      (e) => e.owner,
      () => {
        defeats++;
      },
    );
    const state = () => app.world.get(game.entities(Guardian)[0]!, Guardian);
    function key(code: string) {
      platform.input.emit({ type: "keydown", code });
      platform.input.emit({ type: "keyup", code });
      game.frame();
    }
    game.frame();
    for (let index = 1; index <= 5; index++) {
      key("Digit" + index);
      game.frame(3);
      expect(state().selected).toBe(index - 1);
      key("Space");
      game.frame(5);
      const g = state();
      expect([6 - g.hp, g.vortex, g.swing, g.chain, g.well][index - 1]).toBeGreaterThan(0);
    }
    key("KeyR");
    game.frame(3);
    key("KeyV");
    game.frame(30);
    expect(state().vortex).toBeGreaterThan(0);
    key("ShiftLeft");
    expect(state().dodge).toBeGreaterThan(0);
    key("KeyV");
    expect(state().vortex).toBe(0);
    key("KeyB");
    expect(state().swing).toBeGreaterThan(0);
    key("KeyX");
    expect(state().swing).toBe(0);
    key("KeyF");
    expect(state().chain).toBeGreaterThan(0);
    key("KeyP");
    expect(state().pylons).toBe(1);
    key("KeyW");
    expect(state().well).toBeGreaterThan(0);
    key("Digit6");
    game.frame(3);
    expect(state().hp).toBe(1);
    key("KeyV");
    key("KeyB");
    key("KeyF");
    key("KeyW");
    key("Space");
    expect(state().hp).toBe(0);
    key("Space");
    expect(defeats).toBe(1);
    expect(state().vortex + state().swing + state().well + state().chain).toBe(0);
    key("KeyR");
    game.frame(3);
    expect(state().pylons).toBe(2);
    expect(state().well).toBe(0);
    key("Space");
    expect(state().hp).toBe(5);
    await replay(game);
  } finally {
    await game.close();
  }
});
