import { openWebView } from "../../../packages/tools/host/src/index";
import { decodeDeviceTrace } from "../../../packages/tools/build/src/runtime/deviceProtocol";
import { gameplayIdentity } from "../../../packages/tools/build/src/gameplayBudget";
import { summarizeDeviceFrames } from "../../../packages/features/debug/src/deviceTrace";
import { parseTaktenRepro, decodeTaktenReproRecording } from "../../../packages/report/src/index";
import { Effect, Schema } from "effect";
import { join } from "node:path";
import { strict as assert } from "node:assert";

const [url, out, compareUrl] = process.argv.slice(2);
const publicRoom = compareUrl === "device-check";
if (!url || !out) throw Error("Expected a local dev URL and output directory");
const targets = [url, ...(compareUrl && !publicRoom ? [compareUrl] : [])].map((value) => {
  const target = new URL(value);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(target.hostname))
    throw Error("Expected loopback");
  target.search = publicRoom ? "?play&debug&seed=7" : "?play&debug&seed=1";
  return target;
});

async function battle(view: Bun.WebView, round: number, target: URL, out: string) {
  const start = performance.now();
  await view.navigate(target.href);
  const deadline = start + 60_000;
  while (!(await view.evaluate('typeof enginePlay === "function"'))) {
    const failure = await view.evaluate('document.querySelector("#engine-error")?.textContent');
    if (failure || performance.now() > deadline)
      throw Error(String(failure ?? "Play startup timed out"));
    await Bun.sleep(20);
  }
  const call = async (name: string, ...args: unknown[]) => {
    const reply = JSON.parse(
      String(
        await view.evaluate(
          "enginePlay(" + JSON.stringify(name) + "," + JSON.stringify(args) + ")",
        ),
      ),
    );
    if (reply.error) throw Error(reply.error);
    return reply.value;
  };
  const frames = (count: number) => call("frames", {}, count);
  await frames(30);
  const inputAtMs = performance.now() - start;
  const attach = () => (round > 0 ? view.evaluate('engineDevice.attach("battle")') : undefined);
  const playRoom = async () => {
    const room = () => call("uiClick", { focusId: "room" }, 2);
    await room();
    const responseAtMs = performance.now() - start;
    await frames(60);
    const measureStart = performance.now();
    await attach();
    const checkpoints = [await frames(300)];
    if (round > 0) await view.evaluate('engineDevice.phase("transition")');
    await room();
    checkpoints.push(await frames(50));
    if (round > 0) await view.evaluate('engineDevice.phase("restart")');
    await room();
    // Each UI click also submits two zero-step layout frames.
    const state = await frames(242);
    checkpoints.push(state);
    return {
      round,
      inputAtMs,
      responseAtMs,
      elapsedMs: performance.now() - measureStart,
      step: state.step,
      hash: state.hash,
      checkpoints: checkpoints.map(({ step, hash }) => ({ step, hash })),
    };
  };
  const playEggsplode = async () => {
    const decode = Schema.decodeUnknownSync(
      Schema.Struct({
        tick: Schema.Natural,
        seed: Schema.Int,
        players: Schema.Natural,
        weapons: Schema.Array(Schema.String),
        kills: Schema.Natural,
        hits: Schema.Natural,
        elapsedSec: Schema.Number,
        aliveEnemies: Schema.Natural,
      }),
    );
    const status = async () => decode(await view.evaluate('__taktenDebug.run("arena-status")'));
    const home = await call("uiClick", { focusId: "home-solo" }, 24);
    assert.equal(home.scene, "main");
    const responseAtMs = performance.now() - start;
    for (const focusId of ["lobby-to-weapons", "lobby-to-expedition", "lobby-start"])
      await call("uiClick", { focusId }, 24);
    // Allow the game to finish queuing the launch before the next fixed step.
    while (!(await view.evaluate('__taktenDebug.run("arena-ready")'))) {
      if (performance.now() > deadline) throw Error("Run did not queue");
      await frames(0);
    }
    let state = await frames(5);
    for (let i = 0; i < 240 && state.step < 330; i++)
      state = await frames(Math.min(10, 330 - state.step));
    assert.equal(state.step, 330);
    assert.equal(state.scene, "run");
    const before = await status();
    assert.equal(before.seed, 1);
    assert.equal(before.players, 1);
    assert.deepEqual(before.weapons, ["iron-greatsword"]);
    const measureStart = performance.now();
    await attach();
    const checkpoints = [];
    const directions = ["KeyD", "KeyS", "KeyA", "KeyW"];
    for (let i = 0; i < 10; i++) {
      const keys = Object.fromEntries(directions.map((key, j) => [key, j === i % 4]));
      state = await call("frames", { keys }, 60);
      checkpoints.push({ step: state.step, hash: state.hash, status: await status() });
    }
    const elapsedMs = performance.now() - measureStart;
    assert.equal(state.step, 930);
    assert.deepEqual(
      checkpoints.map(({ status }) => [status.kills, status.hits]),
      [
        [0, 0],
        [0, 0],
        [0, 1],
        [0, 1],
        [0, 1],
        [2, 1],
        [4, 1],
        [5, 2],
        [6, 3],
        [6, 5],
      ],
    );
    return {
      round,
      before,
      checkpoints,
      inputAtMs,
      responseAtMs,
      elapsedMs,
      hash: state.hash,
      step: state.step,
    };
  };
  const result = await (publicRoom ? playRoom() : playEggsplode());
  if (round <= 0) return result;
  const text = String(await view.evaluate("engineDevice.stop()"));
  await Bun.write(join(out!, round + ".takten-frames"), text);
  const trace = decodeDeviceTrace(text);
  assert.equal(trace.frames.length, 600);
  assert.ok(trace.replay, trace.replayUnavailable);
  await Bun.write(join(out!, round + ".takten-repro"), trace.replay);
  const recorded = decodeTaktenReproRecording(parseTaktenRepro(trace.replay));
  assert.equal(recorded.steps.at(-1)?.hash.toString(16).padStart(8, "0"), result.hash);
  const phases = summarizeDeviceFrames(trace);
  const { windows, gpuUnavailable } = phases[0]!;
  if (publicRoom) {
    assert.deepEqual(
      phases.map((p) => [p.phase, p.count]),
      [
        ["battle", 300],
        ["transition", 54],
        ["restart", 246],
      ],
    );
    assert.ok(
      windows.visible!.p50 >= 600 &&
        phases[1]!.windows.visible!.p50 < 600 &&
        phases[2]!.windows.visible!.p50 >= 600,
    );
  }
  return {
    ...result,
    ...gameplayIdentity(trace),
    windows,
    gpuUnavailable,
    phases: phases.map(({ phase, count, windows, gpuUnavailable }) => ({
      phase,
      count,
      windows,
      gpuUnavailable,
    })),
    revision: trace.revision,
    code: trace.codeHash,
    content: trace.contentHash,
    layout: trace.layoutHash,
    quality: trace.quality,
    backend: trace.backend,
    viewport: [trace.width, trace.height, trace.dpr],
  };
}
const collect = Effect.fn("DeviceCheck.battle")(function* () {
  const view = yield* Effect.acquireRelease(
    Effect.tryPromise(() =>
      openWebView(publicRoom ? { width: 960, height: 540 } : { width: 1280, height: 720 }),
    ),
    (value) => Effect.sync(() => value.close()),
  );
  const runs = targets.map(() => new Array<Awaited<ReturnType<typeof battle>>>());
  for (let i = -1; i <= 5; i++) {
    for (const j of targets.keys()) {
      const folder = join(out!, j === 0 ? "baseline" : "candidate");
      const result = yield* Effect.tryPromise({
        try: () => battle(view, i, targets[j]!, folder),
        catch: (cause) => cause,
      });
      const reference = runs[0]![1];
      if (i >= 0 && reference) assert.deepEqual(result.checkpoints, reference.checkpoints);
      const captured = runs[0]![2];
      if ("inputDigest" in result && captured && "inputDigest" in captured) {
        for (const key of [
          "inputDigest",
          "stateDigest",
          "content",
          "layout",
          "quality",
          "backend",
          "viewport",
        ] as const)
          assert.deepEqual(result[key], captured[key], key);
      }
      runs[j]!.push(result);
      console.log(
        j,
        i,
        result.step,
        result.hash,
        result.elapsedMs,
        "windows" in result ? result.windows.cpuMs?.p95 : "plain",
      );
      yield* Effect.tryPromise(() =>
        Bun.write(join(folder, "summary.json"), JSON.stringify(runs[j], null, 2)),
      );
    }
  }
});
await Effect.runPromise(Effect.scoped(collect()));
