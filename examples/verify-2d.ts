/** Repository integration job. Each game can also run its own tests and screenshots independently. */
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createTestGame, type GameRun } from "../packages/tools/build/src/testing";
import { writeInputs } from "../packages/replay/src/index";
import { syncTest } from "../packages/net/src/syncTest";
import { route as crossing } from "./cloudstep/tests/route";
import { route as shipping } from "./reedport/tests/route";
import { route as defense } from "./reefguard/tests/route";
import { Run } from "./cloudstep/src/game";
import { Harbor, Season } from "./reedport/src/game";
import { Tide, Phase } from "./reefguard/src/game";

const jobs = [
  {
    name: "cloudstep",
    route: crossing,
    change: ["LIFT_TOP = 54", "LIFT_TOP = 70"],
    diverges: 0,
    loss: "move.right",
    duration: 160,
    outcome({ app }: GameRun, win: boolean) {
      const run = app.world.resource(Run);
      assert.equal(run.won, win);
      assert.equal(run.falls, win ? 0 : 1);
      assert.equal(run.checkpoint, win);
      return { gateOpen: run.won, falls: run.falls };
    },
  },
  {
    name: "reefguard",
    route: defense,
    change: ["RAPID_INTERVAL = 7", "RAPID_INTERVAL = 4"],
    diverges: 1,
    loss: "swap",
    duration: 1100,
    outcome({ app }: GameRun, win: boolean) {
      const tide = app.world.resource(Tide);
      assert.equal(tide.phase, win ? Phase.Won : Phase.Lost);
      assert.equal(tide.pearls, win ? 34 : 0);
      assert.equal(tide.partner, win);
      return { phase: Phase[tide.phase], pearls: tide.pearls };
    },
  },
  {
    name: "reedport",
    route: shipping,
    change: ["BRIDGE_COST = 20", "BRIDGE_COST = 24"],
    diverges: 20,
    loss: "bridge",
    duration: 1800,
    outcome({ app }: GameRun, win: boolean) {
      const state = app.world.resource(Harbor);
      assert.equal(state.phase, win ? Season.Won : Season.Lost);
      assert.equal(state.goods, win ? 240 : 0);
      assert.equal(state.port, win);
      return { phase: Season[state.phase], crates: state.goods };
    },
  },
] as const;

const root = join(import.meta.dir, "..");
const requested = process.argv.slice(2);
for (const name of requested)
  assert(
    jobs.some((job) => job.name === name),
    "Unknown 2D project " + name,
  );
const scratch = join(root, ".scratch");
await mkdir(scratch, { recursive: true });
const results = await mkdtemp(join(scratch, "reference-"));
process.stdout.write(results + "\n");

async function takten(args: string[], expectedExit = 0) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(root, "packages/tools/cli/src/main.ts"),
      ...args,
      "--source",
      "disk",
      "--json",
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  const output = await new Response(child.stdout).text();
  assert.equal(await child.exited, expectedExit, output);
  const report = JSON.parse(output);
  if (expectedExit === 0) {
    assert.equal(report.ok, true, output);
    assert.deepEqual(
      report.problems.filter((p: { severity: string }) => p.severity !== "info"),
      [],
    );
  }
  return report.result;
}

for (const {
  name,
  route,
  change: [before, after],
  diverges,
  loss,
  duration,
  outcome,
} of jobs) {
  if (requested.length && !requested.includes(name)) continue;
  const source = join(import.meta.dir, name);
  const copy = join(results, name);
  await takten(["check", source]);
  const failure = await createTestGame(source, { seed: 42 });
  let failureResult;
  try {
    failure.hold(loss);
    failure.step(duration);
    failureResult = outcome(failure, false);
    const file = join(results, name + "-loss.replay");
    await Bun.write(file, failure.recording());
    const result = await takten(["replay", file, source]);
    assert.equal(result.verdict, "verified");
    assert.equal(result.finalHash, failure.stateHash);
  } finally {
    await failure.close();
  }
  const game = await createTestGame(source, { seed: 42 });
  try {
    const samples: number[] = [];
    const checkpoints: Record<string, number> = {};
    for (const [steps, actions, shot] of route) {
      game.holdActions(actions);
      for (let i = 0; i < steps; i++) {
        const start = performance.now();
        game.step();
        if (game.stepIndex > 20) samples.push(performance.now() - start);
      }
      if (shot) checkpoints[shot] = game.stepIndex;
    }
    const successResult = outcome(game, true);
    const recording = join(results, name + ".replay");
    await Bun.write(recording, game.recording());
    const original = await takten(["replay", recording, source]);
    assert.equal(original.verdict, "verified");
    assert.equal(original.finalHash, game.stateHash);
    const record = game.recordedInputs();
    const { inputs } = await import(join(source, "src/main.ts"));
    const replay = await createTestGame(source, { seed: 42, record: false });
    try {
      replay.app.setStepHookEnabled("input.sample", false);
      const fault = syncTest(replay.app, {
        steps: record.steps.length,
        depth: 4,
        input(app, step) {
          writeInputs(app.world, inputs, record.steps[step]!.input);
        },
      });
      assert.equal(fault, undefined);
      assert.equal(replay.stateHash, game.stateHash);
      assert.deepEqual(outcome(replay, true), successResult);
    } finally {
      await replay.close();
    }

    await mkdir(copy);
    for (const subdir of [
      "src",
      "assets",
      "scenes",
      "takten.json",
      "tsconfig.json",
      ...(name === "reedport" ? ["locales"] : []),
    ])
      await cp(join(source, subdir), join(copy, subdir), { recursive: true });
    const file = join(copy, "src/game.ts");
    const code = await Bun.file(file).text();
    assert(code.includes(before), before);
    await Bun.write(file, code.replace(before, after));
    await takten(["check", copy]);
    const changed = await takten(["replay", recording, copy], 1);
    assert.equal(changed.verdict, "diverged");
    assert.equal(changed.step, diverges);
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95)]!;
    const report = {
      name,
      seed: 42,
      steps: game.stepIndex,
      checkpoints,
      success: successResult,
      failure: failureResult,
      hash: game.stateHash.toString(16),
      snapshotBytes: game.app.world.snapshotByteLength,
      p95ms: Number(p95.toFixed(3)),
      edit: after,
      diagnostic: changed.summary,
    };
    process.stdout.write(JSON.stringify(report) + "\n");
    await Bun.write(join(results, name + ".json"), JSON.stringify(report, null, 2) + "\n");
    assert(p95 < 1000 / 60, "recorded headless step exceeded 60 Hz budget");
  } finally {
    await game.close();
    await rm(copy, { recursive: true, force: true });
  }
}
