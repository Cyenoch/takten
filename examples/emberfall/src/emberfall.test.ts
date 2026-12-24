import { expect, test } from "bun:test";
import { createTestGame, type GameRun } from "@takten/build/testing";
import { With } from "@takten/ecs";
import { syncTest } from "@takten/net/synctest";
import { Render } from "@takten/render";
import { recordingFromBytes, ReplayPlayer, replayPlugin } from "@takten/replay";
import { Transform2D } from "@takten/transform";
import { Effect } from "effect";
import { Altar, Ember, Enemy, Impact, Keeper, Phase, Species, Watch } from "./state";

const key = (run: GameRun, code: string, down: boolean) =>
  run.platform.input.emit({ type: down ? "keydown" : "keyup", code });

test("the opening waits for input, then W and Space pick up and spend one ember", async () => {
  const run = await createTestGame(import.meta.dir, { seed: 9, record: false });
  try {
    const { world } = run.app;
    run.frame(80);
    expect(world.resource(Watch)).toMatchObject({ phase: Phase.ready, elapsed: 0 });
    key(run, "KeyW", true);
    run.frame(32);
    key(run, "KeyW", false);
    expect(world.resource(Watch)).toMatchObject({ charged: true, fires: 0 });
    key(run, "Space", true);
    run.frame(2);
    expect(world.resource(Watch)).toMatchObject({ charged: false, fires: 1 });
    expect(run.entities(Altar).filter((e) => world.getField(e, Altar, "lit"))).toHaveLength(1);
  } finally {
    await run.close();
  }
});

test("the whole court stays in view across resizes, and a second finger pulses or dashes while walking", async () => {
  const run = await createTestGame(import.meta.dir, { record: false });
  try {
    const { world } = run.app;
    const hero = run.entities(Keeper)[0]!;
    const render = run.app.get(Render);
    for (const [width, height, devicePixelRatio] of [
      [1280, 720, 1],
      [2560, 1440, 2],
      [1024, 640, 2],
      [624, 390, 3],
    ] as const) {
      run.platform.setViewport({ width, height, devicePixelRatio });
      render.resize(width, height, devicePixelRatio);
      run.frame(5);
      const top = render.worldToScreen(0, 0);
      const bottom = render.worldToScreen(1280, 800);
      expect(top.x).toBeGreaterThanOrEqual(-0.01);
      expect(top.y).toBeGreaterThanOrEqual(-0.01);
      expect(bottom.x).toBeLessThanOrEqual(width + 0.01);
      expect(bottom.y).toBeLessThanOrEqual(height + 0.01);
    }
    const touch = (
      type: "pointerdown" | "pointermove" | "pointerup",
      id: number,
      x: number,
      y: number,
    ) =>
      run.platform.input.emit({
        type,
        id,
        x,
        y,
        buttons: type === "pointerup" ? 0 : 1,
        pointerType: "touch",
      });
    touch("pointerdown", 1, 64, 310);
    run.frame();
    touch("pointermove", 1, 64, 225);
    run.frame(32);
    expect(world.resource(Watch).charged).toBe(true);
    touch("pointerdown", 2, 560, 322);
    run.frame(2);
    expect(world.resource(Watch).fires).toBe(1);
    const start = world.getField(hero, Transform2D, "y");
    touch("pointermove", 2, 578, 232);
    run.frame(6);
    expect(world.getField(hero, Transform2D, "y")).toBeLessThan(start - 70);
    touch("pointermove", 2, 560, 322);
    run.frame(26);
    expect(world.getField(hero, Keeper, "pulseWait")).toBeGreaterThan(25);
  } finally {
    await run.close();
  }
});

test("Escape suspends the watch and resumes it from the pause menu", async () => {
  const run = await createTestGame(import.meta.dir, { record: false });
  try {
    const elapsed = () => run.app.world.resource(Watch).elapsed;
    const tap = (code: string) => {
      key(run, code, true);
      run.frame();
      key(run, code, false);
      run.frame(15);
    };
    tap("Enter");
    tap("Escape");
    const pausedAt = elapsed();
    expect(pausedAt).toBeGreaterThan(0);
    run.frame(60);
    expect(elapsed()).toBe(pausedAt);
    tap("Escape");
    expect(elapsed()).toBeGreaterThan(pausedAt);
  } finally {
    await run.close();
  }
});

test("moths can end an unattended watch and Enter restores the whole court", async () => {
  const run = await createTestGame(import.meta.dir, { record: false });
  try {
    const { world } = run.app;
    run.hold("move.up");
    run.frame(38);
    run.hold("move.up", false);
    run.frame(600);
    expect(world.resource(Watch).phase).toBe(Phase.lost);
    key(run, "Enter", true);
    run.frame();
    key(run, "Enter", false);
    run.frame(35);
    expect(world.resource(Watch)).toMatchObject({ phase: Phase.hunt, charged: false, fires: 0 });
    expect(run.entities(With(Ember))).toHaveLength(3);
    expect(world.getField(run.entities(Keeper)[0]!, Keeper, "health")).toBe(5);
  } finally {
    await run.close();
  }
});

async function playWatch() {
  const run = await createTestGame(import.meta.dir, { seed: 9 });
  try {
    const { world } = run.app;
    const hero = run.entities(Keeper)[0]!;
    const warden = run
      .entities(Enemy)
      .find((id) => world.getField(id, Enemy, "kind") === Species.warden)!;
    const hits: number[] = [];
    run.app.onceEvent(
      Impact,
      (hit) => hit.entity,
      (hit) => {
        if (hit.entity === warden) hits.push(hit.damage);
      },
    );
    function walk(direction: "left" | "right" | "up" | "down", goal: number) {
      const axis = direction === "left" || direction === "right" ? "x" : "y";
      const sign = direction === "left" || direction === "up" ? -1 : 1;
      run.hold("move." + direction);
      for (
        let frame = 0;
        frame < 220 && sign * (goal - world.getField(hero, Transform2D, axis)) > 0;
        frame++
      )
        run.frame();
      run.hold("move." + direction, false);
    }
    run.frame(5);
    run.hold("pulse");
    walk("up", 450);
    walk("left", 213);
    walk("up", 302);
    walk("down", 652);
    expect(world.resource(Watch).fires).toBe(2);
    walk("right", 1066);
    walk("up", 300);
    expect(world.getField(warden, Enemy, "health")).toBe(8);
    walk("down", 579);
    expect(world.resource(Watch).fires).toBe(3);
    for (let frame = 0; frame < 480 && world.resource(Watch).phase === Phase.hunt; frame++)
      run.frame();
    expect(hits).toContain(2);
    expect(world.resource(Watch).phase).toBe(Phase.escape);
    walk("down", 655);
    walk("left", 640);
    walk("up", 286);
    expect(world.resource(Watch).phase).toBe(Phase.dawn);
    const recording = recordingFromBytes(run.recording());
    run.hold("pulse", false);
    run.frame(25);
    key(run, "Enter", true);
    run.frame();
    key(run, "Enter", false);
    run.frame(25);
    expect(world.resource(Watch)).toMatchObject({ phase: Phase.hunt, fires: 0, charged: false });
    expect(run.entities(Enemy)).toHaveLength(5);
    expect(run.entities(Altar).every((id) => !world.getField(id, Altar, "lit"))).toBe(true);
    return recording;
  } finally {
    await run.close();
  }
}

test("a winning route with altar echoes replays exactly and survives three-step rollbacks", async () => {
  const recording = await playWatch();
  const { configure, inputs } = await import("./main");
  const options = { seed: recording.seed, record: false };
  const replay = await createTestGame(import.meta.dir, {
    ...options,
    configure: (...args) => Effect.map(configure(...args), (builder) => builder.use(replayPlugin)),
  });
  try {
    const { contentHash, codeHash } = recording;
    const player = new ReplayPlayer(replay.app, recording, { inputs, contentHash, codeHash });
    expect(player.run({ stopAtDivergence: true })).toBeNull();
    expect(player.position).toBe(recording.steps.length);
    expect(replay.app.world.resource(Watch).phase).toBe(Phase.dawn);
  } finally {
    await replay.close();
  }
  const rollback = await createTestGame(import.meta.dir, options);
  try {
    rollback.app.setStepHookEnabled("input.sample", false);
    const fault = syncTest(rollback.app, {
      steps: recording.steps.length,
      depth: 3,
      input: ({ world }, step) => world.rawResource(inputs[0]!).set(recording.steps[step]!.input),
    });
    expect(fault).toBeUndefined();
    expect(rollback.app.world.resource(Watch).phase).toBe(Phase.dawn);
  } finally {
    await rollback.close();
  }
}, 60_000);
