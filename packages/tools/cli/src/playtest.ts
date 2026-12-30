import {
  openLandingSearch,
  PlayedGame,
  type LandingTrace,
  type PlaybackResult,
  type SnapshotReceipt,
} from "@takten/build";
import { readContainedFileBytes, resolveContainedFile, type ToolHost } from "@takten/tools-host";
import { Effect, Schema, type Scope } from "effect";

import { openSnapshot, type SnapshotSelection } from "./snapshot";

const name = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const duration = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 240 }));
const routeSchema = Schema.Struct({
  wait: duration,
  move: Schema.Int.check(Schema.isBetween({ minimum: -240, maximum: 240 })),
  jumps: Schema.Array(duration).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
  steps: duration,
});
const objective = Schema.Struct({
  id: name,
  color: Schema.String.check(Schema.isPattern(/^[a-f0-9]{6}$/)),
  period: Schema.optionalKey(duration),
  doubleJump: Schema.optionalKey(Schema.Boolean),
  runs: Schema.Array(routeSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
const request = Schema.Struct({
  seed: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff })),
  player: name,
  spawn: name,
  enemy: name,
  movement: Schema.Struct({
    rate: duration,
    speed: Schema.Finite.check(Schema.isGreaterThan(0)),
    gravity: Schema.Finite.check(Schema.isGreaterThan(0)),
    jumpVelocity: Schema.Finite.check(Schema.isLessThan(0)),
  }),
  camera: name,
  targets: Schema.Array(objective).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
export const maxSteps = 2048;
export const defaultSteps = 512;
export const modes = ["inspect", "search", "headless", "finite"] as const;
export const playtestDescription =
  "Verify playtest.json from one snapshot. Search requires rendered checkpoints. Finite exhausts only the declared input list.";

interface Options extends SnapshotSelection {
  readonly budget?: number;
  readonly mode?: (typeof modes)[number];
  readonly target?: string;
  readonly claim?: number;
}

interface PlaytestReport extends SnapshotReceipt {
  readonly room: typeof request.Type;
  readonly mode: (typeof modes)[number];
  readonly budget: number;
  readonly steps: number;
  readonly verdict: string;
  readonly goals: readonly {
    readonly target: string;
    readonly verdict: string;
    readonly reason?: string;
    readonly attempts: readonly (Omit<LandingTrace, "recording"> & {
      readonly recording: string;
      readonly phase?: number;
      readonly input: ReturnType<typeof expand>;
      readonly images: readonly (Awaited<ReturnType<PlayedGame["captureMarker"]>> & {
        readonly revision: string;
        readonly camera: string;
        readonly target: string;
      })[];
      readonly controls: readonly {
        readonly step: number;
        readonly input: ReturnType<typeof expand>;
        readonly velocityY: number;
        readonly recording: string;
        readonly hash: string;
        readonly replay: PlaybackResult;
      }[];
      readonly replay: PlaybackResult;
    })[];
  }[];
}

/** The same action transitions feed fixed-step search and Web capture. */
function expand(route: typeof routeSchema.Type) {
  const input = [
    { frames: route.wait, actions: { "move.left": false, "move.right": false, jump: false } },
  ];
  for (let step = 1; step <= route.steps; step++) {
    const left = step <= -route.move;
    const right = step <= route.move;
    const jump = route.jumps.includes(step);
    const last = input.at(-1)!;
    if (
      last.actions.jump === jump &&
      last.actions["move.left"] === left &&
      last.actions["move.right"] === right
    )
      last.frames++;
    else input.push({ frames: 1, actions: { "move.left": left, "move.right": right, jump } });
  }
  return input;
}

/** Remove only the jump edge under test. Everything before it must replay identically. */
function withoutJump(input: ReturnType<typeof expand>, step: number) {
  const prefix = [];
  let elapsed = 0;
  for (const block of input) {
    if (elapsed + 1 === step) {
      prefix.push({ frames: 1, actions: { ...block.actions, jump: false } });
      return prefix;
    }
    prefix.push(block);
    elapsed += block.frames;
  }
  throw new Error(`[playtest] no input boundary for jump at step ${step}`);
}

const capture = Effect.fn("Playtest.capture")(function* (
  host: ToolHost,
  room: typeof request.Type,
  target: typeof objective.Type,
  input: ReturnType<typeof expand>,
  trace: LandingTrace,
  revision: string,
) {
  const { game } = yield* PlayedGame.open(host, { ...trace.viewport, seed: room.seed });
  return yield* Effect.tryPromise({
    try: async () => {
      const enemies = trace.patrols.map(({ id }) => id);
      const checkpoint = async () => {
        const result = await game.captureMarker(
          room.camera,
          target.id,
          parseInt(target.color, 16),
          enemies,
        );
        return { revision, target: target.id, camera: room.camera, ...result };
      };
      const before = await checkpoint();
      let mismatch = before.hash === trace.hashes[0] ? undefined : "web-replay-diverged: 0";
      const advance = async (actions: Record<string, boolean>, frames: number) => {
        const state = await game.frames({ actions }, frames);
        if (state.hash !== trace.hashes[state.step])
          mismatch ??= `web-replay-diverged: ${state.step} ${state.hash} vs ${trace.hashes[state.step]}`;
      };
      const witness = trace.landing.at(-1)?.step ?? trace.steps;
      let after: Awaited<ReturnType<typeof checkpoint>> | undefined;
      for (const { frames, actions } of input) {
        const split = witness - game.state.step;
        if (!after && split > 0 && split <= frames) {
          await advance(actions, split);
          after = await checkpoint();
          if (frames > split) await advance({}, frames - split);
        } else await advance(actions, frames);
      }
      const images = after ? [before, after] : [before];
      let failure = mismatch;
      if (game.state.step !== trace.steps || game.state.hash !== trace.hash)
        failure ??= "web-replay-diverged";
      if (!after || after.step !== witness || images.some((image) => !image.displayed))
        failure ??= "visual-checkpoint";
      if (
        images.some((image) =>
          enemies.some((id) => !image.visible.some((marker) => marker.id === id)),
        )
      )
        failure ??= "enemy-visibility";
      return { images, failure };
    },
    catch: (cause) => cause,
  });
}, Effect.scoped);

export const playtest = Effect.fn("Playtest.verify")(function* (
  host: ToolHost,
  options: Options,
): Effect.fn.Return<PlaytestReport, unknown, Scope.Scope> {
  const { mode = "search", budget = defaultSteps, claim } = options;
  const view = yield* openSnapshot(host, options);
  const { root } = yield* view.host.project.current;
  const text = yield* Effect.try({
    try: () =>
      readContainedFileBytes(resolveContainedFile(root, "playtest.json").realPath).toString("utf8"),
    catch: (cause) => cause,
  });
  const room = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(request))(text, {
    onExcessProperty: "error",
  });
  const targets = room.targets.filter(
    (target) => options.target === undefined || options.target === target.id,
  );
  if (!targets.length || new Set(room.targets.map((t) => t.id)).size !== room.targets.length)
    return yield* Effect.fail(new Error("[playtest] expected distinct declared targets"));
  if (claim !== undefined && (!options.target || mode === "inspect"))
    return yield* Effect.fail(
      new Error("[playtest] specify a target and run to verify a landing step"),
    );
  for (const target of targets) {
    for (const run of target.runs) {
      const [first, second] = run.jumps;
      if (
        first !== 1 ||
        (second !== undefined) !== !!target.doubleJump ||
        (second !== undefined && (second <= 2 || second > run.steps)) ||
        Math.abs(run.move) > run.steps
      )
        return yield* Effect.fail(
          new Error(`[playtest] ${target.id}: invalid jump or movement window`),
        );
    }
  }
  const receipt = { ...view.receipt, room, mode, budget };
  let evidenceBytes = 0;
  if (mode === "inspect") return { ...receipt, verdict: "inspected", steps: 0, goals: [] };
  const run = yield* openLandingSearch(view.host);
  let steps = 0;
  const goals = [];
  for (const target of targets) {
    const attempts = [];
    let observedPeriod: number | undefined;
    let verdict = "incomplete";
    let reason: string | undefined = "step-budget";
    for (const route of target.runs) {
      if (evidenceBytes > 8 * 1024 * 1024) {
        reason = "evidence-budget";
        break;
      }
      if (steps + route.wait + route.steps > budget) break;
      const input = expand(route);
      const attempt = {
        seed: room.seed,
        player: room.player,
        spawn: room.spawn,
        enemy: room.enemy,
        movement: room.movement,
        target: target.id,
        period: target.period,
        doubleJump: target.doubleJump,
        input,
      };
      const trace = yield* run(attempt);
      steps += trace.steps;
      observedPeriod ??= trace.observedPeriod;
      const visual =
        mode === "headless"
          ? { images: [], failure: "visual-checkpoint" }
          : yield* capture(view.host, room, target, input, trace, view.receipt.revision).pipe(
              Effect.catch((cause) =>
                Effect.succeed({ images: [], failure: `capture: ${String(cause)}` }),
              ),
            );
      const contradiction =
        claim !== undefined && trace.landing.length && claim !== trace.landing[0]?.step
          ? "claimed-landing-step"
          : undefined;
      let missing = trace.replay.verdict !== "verified" ? trace.replay.summary : visual.failure;
      const controls = [];
      let automaticJump: string | undefined;
      if (!missing && !trace.failure && !contradiction) {
        if (target.period && !observedPeriod) missing = "lift-cycle-incomplete";
        for (const step of trace.jumps) {
          if (missing) break;
          if (steps + step > budget) {
            missing = "step-budget";
            break;
          }
          const prefix = withoutJump(input, step);
          const control = yield* run({ ...attempt, input: prefix });
          steps += control.steps;
          const recording = Buffer.from(control.recording).toString("base64");
          evidenceBytes += recording.length;
          const velocityY = control.finalVelocityY;
          controls.push({
            step,
            input: prefix,
            recording,
            velocityY,
            hash: control.hash,
            replay: control.replay,
          });
          if (
            control.replay.verdict !== "verified" ||
            control.hashes[step - 1] !== trace.hashes[step - 1]
          ) {
            missing = "jump-control-diverged";
            break;
          }
          const priorJump = trace.jumps[0]!;
          const expected =
            step === priorJump
              ? 0
              : room.movement.jumpVelocity +
                ((step - priorJump) * room.movement.gravity) / room.movement.rate;
          if (velocityY < Math.min(0, expected) - 1e-4) {
            automaticJump = "unassisted-jump";
            break;
          }
        }
      }
      const encoded = Buffer.from(trace.recording).toString("base64");
      evidenceBytes +=
        encoded.length + visual.images.reduce((sum, image) => sum + image.png.length, 0);
      if (evidenceBytes > 8 * 1024 * 1024) {
        reason = "evidence-budget";
        break;
      }
      const failure = trace.failure ?? contradiction ?? automaticJump ?? missing;
      attempts.push({
        ...trace,
        input,
        controls,
        recording: encoded,
        images: visual.images,
        ...(failure && { failure }),
      });
      if (!failure) {
        verdict = "witnessed";
        reason = undefined;
        break;
      }
      if (missing) {
        reason = missing;
        if (missing === "lift-cycle-incomplete") continue;
        break;
      }
      if (
        contradiction ||
        failure === "enemy-count" ||
        failure === "lift-period" ||
        failure === "step-rate"
      ) {
        verdict = "failed";
        reason = failure;
        break;
      }
      if (attempts.length === target.runs.length) {
        if (target.period && !observedPeriod) {
          reason = "lift-cycle-incomplete";
          break;
        }
        verdict = mode === "finite" ? "impossible-within-list" : "failed";
        reason = failure;
      }
    }
    const period = observedPeriod;
    const evidence = period
      ? attempts.map((attempt, index) => ({ ...attempt, phase: target.runs[index]!.wait % period }))
      : attempts;
    goals.push({ target: target.id, verdict, ...(reason && { reason }), attempts: evidence });
  }
  const first = goals.find((goal) => goal.verdict !== "witnessed");
  return {
    ...receipt,
    steps,
    goals,
    verdict: goals.some((goal) => goal.verdict === "incomplete")
      ? "incomplete"
      : (first?.verdict ?? "witnessed"),
  };
}, Effect.scoped);
