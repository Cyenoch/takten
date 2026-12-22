import type { Recording } from "@takten/replay";
import type { TaktenRepro } from "./repro";
import { redactReproString } from "./redact";

export const replayEventKinds = [
  "input",
  "transition",
  "edit",
  "service",
  "mismatch",
  "fault",
] as const;
export interface ReplayEvent {
  readonly kind: (typeof replayEventKinds)[number];
  readonly step: number;
  readonly target: number;
  readonly evidence: "recorded" | "derived";
  readonly label: string;
  readonly file?: string;
  readonly entity?: string;
  readonly changedInputs?: readonly string[];
}

export interface ReplayHistory {
  readonly transitions?: readonly { readonly step: number; readonly file: string }[];
  readonly edits?: readonly {
    readonly step: number;
    readonly entity: string;
    readonly file?: string;
    readonly component?: string;
    readonly field?: string;
  }[];
  readonly calls?: readonly {
    readonly stepIndex: number;
    readonly seq: number;
    readonly tag: string;
  }[];
  readonly fault?: {
    readonly step: number;
    readonly restoredStep: number;
    readonly message: string;
  } | null;
  readonly mismatch?: number | null;
  readonly derived?: readonly { readonly step: number; readonly file: string }[];
}

export function recordedHistory(bundle: TaktenRepro): ReplayHistory {
  const evidence = bundle.formatVersion === 2 ? bundle.evidence : undefined;
  const calls: NonNullable<ReplayHistory["calls"]>[number][] = [
    ...bundle.diagnostics.recentNetworkCalls,
  ];
  if (bundle.formatVersion === 2) {
    const seen = new Set(calls.map((call) => JSON.stringify([call.stepIndex, call.tag])));
    for (const { step, method, path } of bundle.sandbox.observations) {
      const tag = `${method} ${path}`;
      if (!seen.has(JSON.stringify([step, tag])))
        calls.push({ stepIndex: step, seq: calls.length, tag });
    }
  }
  return {
    ...(evidence?.transitions && { transitions: evidence.transitions }),
    edits: [
      ...bundle.initialScenePatch.entityOps.map((op) => ({ ...op, step: 0 })),
      ...bundle.initialScenePatch.fieldEdits.map((edit) => ({ ...edit, step: 0 })),
      ...bundle.stepOverrides,
    ],
    calls,
    fault: bundle.diagnostics.fault,
  };
}

/** Input is indexed by the boundary it produced. A failed step navigates to its restored state. */
export function replayEvents(
  source: Recording | (() => Recording),
  history: ReplayHistory,
  from: number,
  through: number,
  kinds: readonly ReplayEvent["kind"][] = replayEventKinds,
): ReplayEvent[] {
  const events: ReplayEvent[] = [];
  function add(
    kind: ReplayEvent["kind"],
    step: number,
    label: string,
    extra: Partial<ReplayEvent> = {},
  ) {
    if (step >= from && step <= through && kinds.includes(kind))
      events.push({
        kind,
        step,
        target: step,
        evidence: "recorded",
        label: redactReproString(label),
        ...extra,
      });
  }
  if (kinds.includes("input")) {
    const recording = typeof source === "function" ? source() : source;
    const resources = recording.inputs.map(({ name, byteLength }) => ({
      name: redactReproString(name.split(":", 1)[0] ?? name),
      byteLength,
    }));
    for (
      let step = Math.max(from, recording.firstStep + 1);
      step <= Math.min(through, recording.firstStep + recording.steps.length);
      step++
    ) {
      const index = step - recording.firstStep - 1;
      const input = recording.steps[index]!.input;
      if (!input.length) continue;
      const prior = recording.steps[index - 1]?.input;
      const changedInputs: string[] = [];
      let offset = 0;
      for (const { name, byteLength } of resources) {
        const end = offset + byteLength;
        for (let i = offset; i < end; i++) {
          if (input[i] !== prior?.[i]) {
            changedInputs.push(name);
            break;
          }
        }
        offset = end;
      }
      const summary = changedInputs.length ? changedInputs.join(", ") : "Unchanged";
      // Resource names were sanitized once above. Never format payload bytes as text.
      events.push({
        kind: "input",
        step,
        target: step,
        evidence: "recorded",
        label: `${summary} · ${input.length} B`,
        changedInputs,
      });
    }
  }
  const known = new Set<number>();
  for (const { file, step } of history.transitions ?? []) {
    known.add(step);
    add("transition", step, file, { file });
  }
  for (const { file, step } of history.derived ?? []) {
    if (!known.has(step)) add("transition", step, file, { file, evidence: "derived" });
  }
  for (const { entity, file, step, component, field } of history.edits ?? []) {
    add("edit", step, component ? `${entity} · ${component}.${field}` : entity, {
      entity,
      ...(file && { file }),
    });
  }
  for (const call of (history.calls ?? []).slice().sort((a, b) => a.seq - b.seq))
    add("service", call.stepIndex, call.tag);
  if (history.mismatch != null)
    add("mismatch", history.mismatch, "State hash", { evidence: "derived" });
  if (history.fault)
    add("fault", history.fault.step, history.fault.message, { target: history.fault.restoredStep });
  return events.sort(
    (a, b) =>
      a.step - b.step || replayEventKinds.indexOf(a.kind) - replayEventKinds.indexOf(b.kind),
  );
}
