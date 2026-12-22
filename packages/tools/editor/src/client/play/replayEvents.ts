import {
  recordedHistory,
  replayEvents,
  type ReplayEvent,
  type ReplayHistory,
} from "@takten/report";
import { formatEntityRef } from "./entityRef";
import type { PlayRun } from "./run";
import type { Write } from "./timeline";

/** Gather only event metadata. Opening the Console never exports or restores the game. */
export function playEvents(
  run: Pick<PlayRun, "timeline" | "importedRepro" | "liveDevGuard">,
  kind?: ReplayEvent["kind"],
) {
  const { timeline, importedRepro } = run;
  const initial: ReplayHistory = importedRepro ? recordedHistory(importedRepro) : {};
  const keep = timeline.retainedImportEnd;
  const edits = (initial.edits ?? []).filter((edit) => edit.step <= keep);
  for (const { file, entity } of timeline.initialEntityOps()) edits.push({ step: 0, file, entity });
  const add = (step: number, write: Write) => {
    if (write.entityRef)
      edits.push({
        step,
        entity: formatEntityRef(write.entityRef),
        component: write.component.name,
        field: write.field,
        ...(write.file && { file: write.file }),
      });
  };
  for (const write of timeline.initialWriteEntries()) add(0, write);
  for (const [step, writes] of timeline.stepOverrideEntries())
    for (const write of writes) add(step, write);
  const incident = timeline.recordedFault;
  const fault = incident
    ? {
        step: incident.step,
        restoredStep: incident.restoredStep,
        message: incident.error instanceof Error ? incident.error.message : String(incident.error),
      }
    : timeline.inAttempt
      ? null
      : (initial.fault ?? null);
  const calls = [
    ...(initial.calls ?? []).filter((call) => call.stepIndex <= keep),
    ...run.liveDevGuard.records(),
  ];
  return replayEvents(
    () => timeline.masterRecording(),
    {
      transitions: timeline.transitions(),
      edits,
      calls,
      fault,
      mismatch: timeline.firstDivergence,
    },
    timeline.first,
    timeline.end + 1,
    kind ? [kind] : undefined,
  );
}
