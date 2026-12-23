import type { App } from "@takten/core";
import { inspectFields } from "@takten/debug";
import { utf8ByteLength, type EntityId, type SlotIndex } from "@takten/ecs";
import {
  isSensitiveKey,
  recordedHistory,
  redactReproString,
  replayEvents,
  reproExpectedHash,
  reproGaps,
  type ReplayResult,
  type ReplaySource,
} from "@takten/report";
import { currentScene, sceneEntity, sceneSourceOf } from "@takten/scene/runtime";
import { Effect } from "effect";

import type { GameModule, StartOptions } from "./createGameApp";
import { resolveEntityByKey, trackerForWorld } from "./entityRef";
import {
  inspectionLimits,
  inspectionPage,
  navigationPage,
  type InspectionEntity,
  type InspectionQuery,
  type InspectionRequest,
  type PlaybackResult,
} from "./inspectionQuery";
import { inspectPhysics3d } from "./inspectPhysics3d";
import { motionLayers } from "./inspectModelLayers";
import { reproductionSteps, type ReproductionOptions } from "./reproduction";
import type { RunHashes } from "./runHashes";

function lookup(app: App, entity: InspectionEntity) {
  const { world } = app;
  if (typeof entity === "string")
    return sceneEntity(world, entity) ?? resolveEntityByKey(world, entity);
  if ("lifetime" in entity) return entity.lifetime as EntityId;
  return entity.slot <= world.maxEntities
    ? world.entityAtSlot(entity.slot as SlotIndex)
    : undefined;
}

function sample(
  app: App,
  entity: InspectionEntity,
  fields: readonly string[],
  step: number,
  hash: number,
) {
  const id = lookup(app, entity);
  if (!id || !app.world.isAlive(id)) return null;
  const state = inspectFields(app.world, id, fields);
  if (!state) return null;
  for (const [path, value] of Object.entries(state.values)) {
    if (typeof value === "string" && redactReproString(value) !== value) {
      delete state.values[path];
      state.unavailable.push(path);
    }
  }
  const source = sceneSourceOf(app.world, id);
  return { step, hash, ...state, ...(source && { source }) };
}

type State = ReturnType<typeof sample>;

function changes(before: State, after: State, fields: readonly string[]) {
  const rows = [];
  for (const field of fields) {
    const expected = before?.values[field];
    const actual = after?.values[field];
    if (expected === undefined && actual === undefined) continue;
    if (before?.lifetime !== after?.lifetime) {
      if (expected !== undefined) rows.push({ kind: "removed", field, expected });
      if (actual !== undefined) rows.push({ kind: "added", field, actual });
    } else if (expected !== actual) {
      const kind = expected === undefined ? "added" : actual === undefined ? "removed" : "changed";
      rows.push({
        kind,
        field,
        ...(expected !== undefined && { expected }),
        ...(actual !== undefined && { actual }),
      });
    }
  }
  return rows;
}

function historyRows(states: readonly State[], from: number, fields: readonly string[]) {
  const rows = [];
  for (const [i, state] of states.entries()) {
    const before = states[i - 1] ?? null;
    const step = from + i;
    if (before?.lifetime !== state?.lifetime) {
      if (before) rows.push({ step, kind: "destroyed", lifetime: before.lifetime });
      if (state) rows.push({ ...state, kind: i === 0 ? "present" : "created" });
    } else if (state) {
      const delta = changes(before, state, fields);
      if (delta.length)
        rows.push({ step, kind: "changed", lifetime: state.lifetime, changes: delta });
    }
  }
  return rows;
}

type Compare = Extract<InspectionQuery, { op: "compare" }>;

function referenceDifference(query: Compare, states: readonly State[], hashes: readonly number[]) {
  if (!query.reference) return null;
  let from = query.from;
  for (const expected of query.reference) {
    const index = expected.step - query.from;
    if (expected.step < from || expected.step > query.to)
      throw new Error("reference steps must increase inside the selected interval");
    const actual = states[index];
    const actualHash = hashes[index];
    if (actualHash === undefined) break;
    const comparable = actual && expected.lifetime === actual.lifetime;
    const field =
      comparable &&
      query.fields.find(
        (name) =>
          expected.values?.[name] !== undefined &&
          actual.values[name] !== undefined &&
          actual.values[name] !== expected.values[name],
      );
    if (actualHash !== expected.hash || field) {
      return {
        from,
        through: expected.step,
        expectedHash: expected.hash,
        actualHash,
        field:
          field && actual
            ? { name: field, expected: expected.values?.[field], actual: actual.values[field] }
            : null,
      };
    }
    from = expected.step + 1;
  }
  return null;
}

const unavailable = (summary: string, checked: ReplayResult["checked"] = null): ReplayResult => ({
  verdict: "incomplete",
  diverged: true,
  checked,
  summary,
});

/** Each operation owns its App. Sampling only happens at completed, post-patch boundaries. */
export const inspectReplay = Effect.fn("Replay.inspect")(function* (
  app: App,
  game: Pick<GameModule, "inputs">,
  parsed: ReplaySource,
  hashes: RunHashes,
  options: ReproductionOptions,
  request: InspectionRequest,
  target: string,
  start: StartOptions,
): Effect.fn.Return<PlaybackResult, unknown> {
  const { query, offset } = request;
  const { recording } = parsed;
  const bundle = parsed.kind === "repro" ? parsed.bundle : undefined;
  const first = recording.firstStep;
  const end = first + recording.steps.length;
  const fault =
    bundle?.diagnostics.fault ??
    (parsed.kind === "report" && parsed.report.error
      ? {
          step: end + 1,
          restoredStep: end,
          message: parsed.report.error.message,
        }
      : null);
  const exact = query.op === "verify" && query.mode === "exact";
  const assertion =
    query.op === "verify" && query.mode === "candidate" ? query.assertion : undefined;
  const from = "from" in query ? query.from : first;
  const requested =
    "to" in query
      ? query.to
      : "step" in query
        ? query.step
        : query.op === "open"
          ? first
          : (assertion?.step ?? end);
  const incident = query.op === "events" && requested === fault?.step;
  const through = incident ? fault.restoredStep : exact && fault ? fault.restoredStep : requested;
  if (from < first || requested < from || through > end)
    return unavailable(`requested ${from}..${requested} outside retained range ${first}..${end}`);
  if (through - first > inspectionLimits.steps)
    return unavailable(`replay work exceeds ${inspectionLimits.steps} steps from ${first}`);
  const entity = "entity" in query ? query.entity : assertion?.entity;
  const fields = "fields" in query ? (query.fields ?? []) : assertion ? [assertion.field] : [];
  if ((!entity && fields.length) || fields.some((path) => path.split(".").some(isSensitiveKey)))
    return unavailable("select an entity and non-sensitive fields");
  if (assertion) {
    if (!recording.codeHash || !recording.contentHash || !recording.layoutHash)
      return unavailable("missing baseline identity");
    if (
      (first !== 0 || recording.state) &&
      (hashes.codeHash !== recording.codeHash || hashes.contentHash !== recording.contentHash)
    )
      return unavailable("a changed build requires a fresh launch at step zero");
    if (fault && through < fault.step)
      return unavailable(`assertion must reach the recorded fault at step ${fault.step}`);
    const gap = bundle && reproGaps(bundle, recording).find((g) => g.step <= through);
    if (gap) return unavailable(`missing baseline evidence at step ${gap.step}: ${gap.reason}`);
  }
  const at = typeof entity === "object" && "slot" in entity ? entity.at : undefined;
  if (at !== undefined && (at < from || at > through))
    return unavailable("qualifying step must be inside the interval");
  const tracker =
    typeof entity === "string" && entity.startsWith("#") ? trackerForWorld(app.world) : undefined;
  if (tracker) {
    tracker.setHasScenes(true);
    tracker.setHasChildOf(app.relations.has("ChildOf"));
  }
  const states: State[] = [];
  const sampledHashes: number[] = [];
  const derived: { step: number; file: string }[] = [];
  let cursor: number | null = null;
  let hash: number | undefined;
  let switches: number | undefined;
  let qualified: EntityId | undefined;
  let bytes = 0;
  const steps = reproductionSteps(app, game, parsed, hashes, {
    ...options,
    ...(exact ? {} : { through, continueAfterDivergence: true, allowChangedBuild: true }),
  });
  let outcome: ReplayResult;
  try {
    for (;;) {
      const next = steps.next();
      if (next.done) {
        outcome = next.value;
        break;
      }
      cursor = next.value;
      if (at === cursor && entity) qualified = lookup(app, entity);
      tracker?.syncWorld(app.world, Math.max(0, cursor - 1));
      if (query.op === "events") {
        const scene = currentScene(app.world);
        if (switches !== undefined && switches !== scene.switches && scene.file)
          derived.push({ step: cursor, file: scene.file });
        switches = scene.switches;
      }
      if (
        cursor === through ||
        (cursor >= from && (query.op === "history" || query.op === "compare"))
      ) {
        hash = app.world.stateHash();
        if (entity) {
          const state = sample(app, entity, fields, cursor, hash);
          bytes += utf8ByteLength(JSON.stringify(state));
          if (bytes > 4 * 1024 * 1024)
            return unavailable("selected history exceeds 4 MiB; narrow the interval");
          states.push(state);
          sampledHashes.push(hash);
        }
      }
      if ((cursor - first) % 16 === 15) yield* Effect.yieldNow;
    }
  } finally {
    steps.return(unavailable("inspection interrupted"));
  }
  const boundary = outcome.checked?.through;
  let firstDifference: object | null =
    boundary !== undefined && outcome.expectedHash !== undefined
      ? {
          from: boundary,
          through: boundary,
          expectedHash: outcome.expectedHash,
          actualHash: outcome.actualHash,
          field: null,
        }
      : null;
  let details: Partial<NonNullable<PlaybackResult["inspection"]>> = {};
  if (cursor === through && entity && typeof entity === "object" && "slot" in entity) {
    if (at !== undefined) {
      if (!qualified) return unavailable(`empty slot at qualifying step ${at}`, outcome.checked);
      for (const [i, state] of states.entries())
        if (state?.lifetime !== qualified) states[i] = null;
    } else if (new Set(states.map((s) => s?.lifetime).filter(Boolean)).size > 1)
      return unavailable(
        "ambiguous slot; specify a qualifying step with at, or a lifetime",
        outcome.checked,
      );
  }
  if (query.op === "events") {
    const evidence = bundle ? recordedHistory(bundle) : {};
    const rows = replayEvents(
      recording,
      { ...evidence, fault, derived, mismatch: firstDifference ? (boundary ?? null) : null },
      from,
      requested,
      query.kinds,
    );
    details = inspectionPage(rows, offset, query.limit ?? 50);
  } else if (cursor === through && query.op === "motion.layers") {
    details = yield* Effect.try({
      try: () => motionLayers(app, start.modelLayers, query.query, offset, query.limit ?? 16, true),
      catch: (cause) => cause,
    });
  } else if (cursor === through && query.op === "navigation3d.inspect") {
    details = yield* Effect.try({
      try: () => navigationPage(app, start, query.query, offset, query.limit ?? 50),
      catch: (cause) => cause,
    });
  } else if (cursor === through && query.op === "physics3d.inspect") {
    details = yield* Effect.try({
      try: () => inspectPhysics3d(app, query.query, offset, query.limit ?? 50),
      catch: (cause) => cause,
    });
  } else if (cursor === through && query.op === "compare") {
    const before = states[0] ?? null;
    const after = states.at(-1) ?? null;
    if (query.reference) firstDifference = referenceDifference(query, states, sampledHashes);
    else if (firstDifference && boundary !== undefined && boundary < from) {
      // A mismatch before this interval can have healed by its start.
      firstDifference = null;
      for (const [index, actualHash] of sampledHashes.entries()) {
        const step = from + index;
        const expectedHash = bundle
          ? reproExpectedHash(bundle, recording, step)
          : recording.steps[step - first - 1]?.hash;
        if (expectedHash === undefined) break;
        if (actualHash !== expectedHash) {
          firstDifference = { from: step, through: step, expectedHash, actualHash, field: null };
          break;
        }
      }
    }
    details = {
      before,
      after,
      ...inspectionPage(changes(before, after, query.fields), offset, query.limit ?? 50),
    };
  } else if (cursor === through && query.op === "history") {
    details = inspectionPage(historyRows(states, from, query.fields), offset, query.limit ?? 50);
  } else if (cursor === through && query.op === "seek" && entity)
    details = { state: states[0] ?? null };
  const gap = options.serviceGap?.();
  if (gap) {
    const gaps = bundle ? reproGaps(bundle, recording) : [];
    outcome = {
      ...unavailable(`incomplete at ${gap.step}: ${gap.reason}`, outcome.checked),
      gaps: [gap, ...gaps],
    };
  }
  if (assertion) {
    const reached =
      cursor === through &&
      !gap &&
      ["verified", "diverged", "initial-mismatch"].includes(outcome.verdict);
    const actual = reached ? states.at(-1)?.values[assertion.field] : undefined;
    details = {
      assertion: { ...assertion, actual: actual ?? null, passed: actual === assertion.equals },
    };
    if (actual !== undefined) {
      const passed = actual === assertion.equals;
      outcome = {
        verdict: passed ? "verified" : "diverged",
        diverged: !passed,
        checked: { from: first, through },
        summary: `candidate assertion ${passed ? "passed" : "failed"} at step ${through}`,
      };
    } else if (reached)
      outcome = unavailable("asserted entity or field unavailable", outcome.checked);
  }
  return {
    ...outcome,
    summary: redactReproString(outcome.summary),
    inspection: {
      cursor,
      ...(cursor === through && { hash }),
      build: hashes,
      target,
      firstDifference,
      ...details,
    },
  };
});
