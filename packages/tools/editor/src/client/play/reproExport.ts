import type { App, SandboxSnapshot } from "@takten/core";
import { askedTarget } from "@takten/build/runtime";
import {
  formatEntityRef,
  resolveEntityRefOf,
  type EntityRefSnapshot,
} from "@takten/build/reproduction";
import { bytesToBase64 } from "@takten/replay";
import type { SandboxStorageSnapshot } from "@takten/platform";
import {
  buildReproduction,
  reproGaps,
  type ReproCheckpoint,
  type ReproObservation,
  type ReproStorageChange,
  type ReproV2,
  type TaktenRepro,
} from "@takten/report";
import type { SceneLaunch } from "@takten/scene/runtime";
import { Schema } from "effect";
import type { EditorRunEnvState, NetworkCallRecord } from "./liveDevGuard";
import type { StepFault, Timeline, Write } from "./timeline";

export {
  DEFAULT_MAX_REPRO_BYTES,
  TAKTEN_REPRO_VERSION,
  TaktenReproSchema,
  decodeTaktenReproRecording,
  parseTaktenRepro,
  redactReproValue,
  redactReproString,
  serializeTaktenRepro,
  type TaktenRepro,
} from "@takten/report";

export type ReproLogInput = ReproV2["diagnostics"]["recentLogs"][number];

export interface BuildTaktenReproOptions {
  readonly app: App;
  readonly timeline: Timeline;
  readonly sceneFile: string;
  readonly launch?: SceneLaunch;
  readonly revision?: string;
  readonly imported?: TaktenRepro;
  readonly transitions?: readonly { readonly step: number; readonly file: string }[];
  readonly runEnv: EditorRunEnvState;
  readonly multiplayerMode?: "solo" | "2p-rollback" | "remote-room-replay";
  readonly platformTarget?: string;
  readonly engineVersion?: string;
  readonly fault?: StepFault | null;
  readonly logs?: readonly ReproLogInput[];
  readonly networkCalls?: readonly NetworkCallRecord[];
  readonly maxBytes?: number;
}

function checkpoint(step: number, snapshot: SandboxSnapshot): ReproCheckpoint["sandbox"] | null {
  const storage = snapshot.get("@takten/platform/storage") as SandboxStorageSnapshot | undefined;
  const refs = snapshot.get("editor.entityRefs") as EntityRefSnapshot | undefined;
  const saves = snapshot.get("@takten/save/Saves") as { clock: number } | undefined;
  for (const [id, value] of snapshot) {
    if (
      id === "@takten/platform/storage" ||
      id === "editor.entityRefs" ||
      id === "@takten/save/Saves"
    )
      continue;
    if (id === "@takten/report/observations" && (value as { boundary: number }).boundary < step)
      continue;
    if (id === "@takten/platform/clipboard" && value === "") continue;
    if (id === "@takten/platform/fileStore" && (value as { usedBytes: number }).usedBytes === 0)
      continue;
    return null;
  }
  const entities = [];
  if (refs) {
    for (const [entity, key] of refs.sceneAliases) entities.push({ entity, key });
    for (const [key, entity] of refs.entityBySpawnedKey) entities.push({ entity, key });
  }
  return {
    through: step,
    storage: Object.fromEntries(storage?.entries ?? []),
    entities,
    ...(saves && { saveClock: saves.clock }),
  };
}

function portableObservation(call: NetworkCallRecord): ReproObservation | undefined {
  const { method, response, stepIndex: step } = call;
  if (call.channel !== "HttpApi" || !method || method === "PATCH" || !call.ok || !call.dryRun)
    return;
  const path = call.tag.slice(method.length + 1);
  if (!path.startsWith("/") || /[?#]/.test(path) || !Schema.is(Schema.Json)(response)) return;
  return {
    step,
    method,
    path,
    statusCode: 200,
    data: typeof response === "string" ? response : JSON.stringify(response ?? {}),
  };
}

function launchOf(options: BuildTaktenReproOptions, contentHash: string): ReproV2["launch"] {
  const resolved = options.launch;
  if (resolved?.kind === "layout") return resolved;
  if (resolved) {
    const { params, ...rest } = resolved;
    return {
      ...rest,
      ...(params !== undefined && { params: Schema.decodeUnknownSync(Schema.Json)(params) }),
    };
  }
  const target = askedTarget(contentHash);
  if (typeof target === "object")
    throw new Error("[repro] a resolved definition launch is required");
  return {
    kind: "layout",
    intent: target === undefined ? "project" : "direct",
    file: target ?? options.sceneFile,
  };
}

export const trialExportRestriction =
  "Action trials use fixture inputs that a .takten-repro cannot replay.";

export function buildTaktenRepro(options: BuildTaktenReproOptions): ReproV2 {
  const { app, timeline, imported } = options;
  if (timeline.trial) throw new Error(trialExportRestriction);
  const history = timeline.exportReproHistory();
  const recording = { ...timeline.masterRecording(), ...history.checkpoint };
  const original = imported?.formatVersion === 2 ? imported : undefined;
  const through = timeline.retainedImportEnd;
  const retained = ({ step }: { readonly step: number }) => step <= through;
  // Carry explicit omissions. Derived coverage is calculated from the new hashes and fault.
  const priorGaps = original?.evidence.gaps ?? (imported ? reproGaps(imported, recording) : []);
  const gaps = priorGaps.filter(retained);
  const changes: ReproStorageChange[] = [...(original?.sandbox.changes.filter(retained) ?? [])];
  for (const [step, groups] of history.changes) {
    for (const group of groups) {
      for (const [id, data] of group) {
        if (id !== "@takten/platform/storage") {
          gaps.push({ step, reason: "unavailable sandbox participant" });
          continue;
        }
        for (const [key, change] of data as ReadonlyMap<
          string,
          Pick<ReproStorageChange, "from" | "to">
        >) {
          changes.push({ step, key, ...change });
        }
      }
    }
  }
  const patch = (write: Write) => {
    const ref = write.entityRef ?? resolveEntityRefOf(app.world, write.entity);
    if (!ref) throw new Error(`[repro] missing lifetime of entity ${write.entity}`);
    return {
      entity: formatEntityRef(ref),
      component: write.component.name,
      field: write.field,
      value: write.documentValue !== undefined ? write.documentValue : write.value,
      file: write.file ?? options.sceneFile,
      lifetime: write.entity,
    };
  };
  const fieldEdits = [
    ...(imported?.initialScenePatch.fieldEdits ?? []),
    ...timeline.initialWriteEntries().map(patch),
  ];
  const entityOps = [
    ...(imported?.initialScenePatch.entityOps ?? []),
    ...timeline.initialEntityOps(),
  ];
  const stepOverrides = [...(imported?.stepOverrides.filter(retained) ?? [])];
  for (const [step, writes] of timeline.stepOverrideEntries()) {
    for (const write of writes) stepOverrides.push({ step, ...patch(write) });
  }
  const fault = options.fault ?? timeline.fault ?? history.fault;
  const calls = options.networkCalls ?? [];
  const observations: ReproObservation[] = [
    ...(original?.sandbox.observations.filter(retained) ?? []),
  ];
  for (const call of calls) {
    const observation = portableObservation(call);
    if (observation) observations.push(observation);
    else
      gaps.push({ step: call.stepIndex, reason: `missing portable ${call.channel} observation` });
  }
  const attempt =
    history.selection === "attempt" ||
    original?.selection === "attempt" ||
    fieldEdits.length > 0 ||
    entityOps.length > 0 ||
    stepOverrides.length > 0;
  const error = fault?.error;
  const transitions = options.transitions ?? timeline.transitions();
  const hashes =
    original && history.selection === "original" ? original.evidence.hashes : history.hashes;
  return buildReproduction(
    recording,
    {
      selection: attempt ? "attempt" : "original",
      sceneFile: options.sceneFile,
      launch: launchOf(options, recording.contentHash),
      ...(options.revision !== undefined && { revision: options.revision }),
      currentStep: timeline.step,
      initialScenePatch: { entityOps, fieldEdits },
      stepOverrides: stepOverrides.sort((a, b) => a.step - b.step),
      environment: {
        runEnv: options.runEnv,
        multiplayerMode: options.multiplayerMode ?? "solo",
        platformTarget: options.platformTarget ?? "web-editor",
        engineVersion: options.engineVersion ?? "takten-0.1",
      },
      sandbox: {
        changes: changes.sort((a, b) => a.step - b.step),
        observations: observations.sort((a, b) => a.step - b.step),
      },
      evidence: {
        phase: attempt ? "boundary" : "step",
        gaps,
        ...(attempt && { hashes: hashes ?? [] }),
        ...(transitions && { transitions }),
        ...(fault && history.failingInput && { failingInput: bytesToBase64(history.failingInput) }),
      },
      diagnostics: {
        fault: fault
          ? {
              step: fault.step,
              restoredStep: fault.restoredStep,
              message: error instanceof Error ? error.message : String(error),
              ...(error instanceof Error && error.stack && { stack: error.stack }),
            }
          : null,
        recentLogs: options.logs ?? [],
        recentNetworkCalls: calls.map(
          ({ payload: _payload, response: _response, ...summary }) => summary,
        ),
        truncated: false,
      },
    },
    {
      ...(options.maxBytes !== undefined && { maxBytes: options.maxBytes }),
      ...(original?.checkpoint && {
        retained: original.checkpoint,
        originalFirstStep: original.originalFirstStep,
      }),
      ...(original &&
        through === original.endStep &&
        timeline.inHistory && {
          originalEndStep: Math.max(timeline.end, original.originalEndStep),
        }),
      checkpointAtOrBefore: (step) => {
        const snap = timeline.snapshotAtOrBefore(step);
        if (!snap?.sandbox) return null;
        const sandbox = checkpoint(snap.step, snap.sandbox);
        return sandbox ? { ...snap, sandbox } : null;
      },
    },
  );
}
