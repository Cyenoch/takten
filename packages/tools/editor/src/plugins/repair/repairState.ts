import type {
  DataRepairFile,
  DataRepairSaveFile,
  DataRepairSaveResponse,
  DataRepairState,
} from "../../client/api";

export interface RepairDraft {
  readonly text: string;
  /** Disk baseline captured when this draft was first started (or explicitly rebased on overwrite). */
  readonly expectedText: string | null;
}

export type RepairPhase =
  | { readonly kind: "loading" }
  | { readonly kind: "ready" }
  | { readonly kind: "saving" }
  | { readonly kind: "busy"; readonly message: string }
  | {
      readonly kind: "alreadyRecovered";
      readonly redirectUrl?: string;
      readonly message: string;
    }
  | {
      readonly kind: "conflict";
      readonly files: readonly string[];
      readonly message: string;
    }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "recovered"; readonly redirectUrl?: string };

export interface RepairModel {
  readonly serverState: DataRepairState | null;
  readonly drafts: ReadonlyMap<string, RepairDraft>;
  readonly selectedPath: string | null;
  readonly phase: RepairPhase;
}

export const INITIAL_REPAIR_MODEL: RepairModel = {
  serverState: null,
  drafts: new Map(),
  selectedPath: null,
  phase: { kind: "loading" },
};

export function defaultSelectedRepairPath(files: readonly DataRepairFile[]): string | null {
  return files.find((f) => f.error !== undefined)?.path ?? files[0]?.path ?? null;
}

function driftedDraftPaths(
  drafts: ReadonlyMap<string, RepairDraft>,
  files: readonly DataRepairFile[],
): readonly string[] {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const drifted: string[] = [];
  for (const [path, draft] of drafts) {
    const serverFile = byPath.get(path);
    if (serverFile && serverFile.text !== draft.expectedText) {
      drifted.push(path);
    }
  }
  return drifted;
}

function isTerminalRepairPhase(phase: RepairPhase): boolean {
  return phase.kind === "alreadyRecovered" || phase.kind === "recovered";
}

/** Transitions to `loading` unless the model is already in a terminal phase (`alreadyRecovered` / `recovered`). */
export function beginRepairLoading(model: RepairModel): RepairModel {
  if (isTerminalRepairPhase(model.phase)) return model;
  return { ...model, phase: { kind: "loading" } };
}

/** Records a load/network failure without clobbering terminal `alreadyRecovered` / `recovered` state. */
export function applyRepairLoadError(model: RepairModel, message: string): RepairModel {
  if (isTerminalRepairPhase(model.phase)) return model;
  return { ...model, phase: { kind: "error", message } };
}

/**
 * Merges a freshly fetched disk `DataRepairState` (initial load or "Re-check"):
 * - Terminal phases (`alreadyRecovered` / `recovered`) are never overwritten by late GET responses.
 * - When `alreadyRecovered === true` or `active === false`: NEVER clears uncommitted user drafts
 *   and NEVER auto-redirects; converges onto `alreadyRecovered` so the user can inspect/copy drafts
 *   and explicitly confirm leaving for the workbench.
 * - Preserves all uncommitted drafts WITH their original `expectedText` baseline.
 * - If any draft's baseline drifted from the new disk text, enters `conflict` phase instead of
 *   silently rebasing (preventing accidental silent overwrite on the next normal save).
 */
export function applyRefreshedRepairState(
  model: RepairModel,
  nextState: DataRepairState,
): RepairModel {
  if (isTerminalRepairPhase(model.phase)) return model;
  if (nextState.alreadyRecovered === true || !nextState.active) {
    return {
      ...model,
      serverState: nextState.files.length > 0 ? nextState : model.serverState,
      phase: {
        kind: "alreadyRecovered",
        ...(nextState.redirectUrl !== undefined ? { redirectUrl: nextState.redirectUrl } : {}),
        message:
          nextState.reason !== ""
            ? nextState.reason
            : "Workbench recovered in another tab; local edits on this page were not saved to disk",
      },
    };
  }

  const nextDrafts = new Map<string, RepairDraft>();
  const fileByPath = new Map(nextState.files.map((f) => [f.path, f]));
  for (const [path, draft] of model.drafts) {
    const serverFile = fileByPath.get(path);
    if (!serverFile) continue;
    if (serverFile.text === draft.text) continue;
    nextDrafts.set(path, draft);
  }

  const drifted = driftedDraftPaths(nextDrafts, nextState.files);
  const selectedPath =
    model.selectedPath && fileByPath.has(model.selectedPath)
      ? model.selectedPath
      : defaultSelectedRepairPath(nextState.files);

  if (drifted.length > 0) {
    return {
      serverState: nextState,
      drafts: nextDrafts,
      selectedPath,
      phase: {
        kind: "conflict",
        files: drifted,
        message: "Disk files changed externally; local draft baselines are outdated",
      },
    };
  }

  return {
    serverState: nextState,
    drafts: nextDrafts,
    selectedPath,
    phase: { kind: "ready" },
  };
}

/** Updates one file's draft text while preserving its initial `expectedText` baseline. */
export function updateRepairDraft(model: RepairModel, path: string, text: string): RepairModel {
  if (model.phase.kind === "saving" || model.phase.kind === "recovered") return model;
  const serverFile = model.serverState?.files.find((f) => f.path === path);
  if (!serverFile) return model;

  const existing = model.drafts.get(path);
  const expectedText = existing ? existing.expectedText : serverFile.text;
  const nextDrafts = new Map(model.drafts);

  // Drop draft only if it equals BOTH the original baseline and current disk text (no drift).
  if (text === expectedText && serverFile.text === expectedText) {
    nextDrafts.delete(path);
  } else {
    nextDrafts.set(path, { text, expectedText });
  }
  return { ...model, drafts: nextDrafts };
}

/** Discards the local draft for one file, reverting to the latest server disk text. */
export function discardRepairDraft(model: RepairModel, path: string): RepairModel {
  if (model.phase.kind === "saving") return model;
  if (!model.drafts.has(path)) return model;
  const nextDrafts = new Map(model.drafts);
  nextDrafts.delete(path);
  const drifted = model.serverState ? driftedDraftPaths(nextDrafts, model.serverState.files) : [];
  const phase: RepairPhase =
    model.phase.kind === "conflict"
      ? drifted.length === 0
        ? { kind: "ready" }
        : { ...model.phase, files: drifted }
      : model.phase;
  return { ...model, drafts: nextDrafts, phase };
}

/**
 * Rebases all drifted drafts' `expectedText` onto the latest server disk text.
 * MUST ONLY be called when the user explicitly confirms "Overwrite Latest Disk" after reviewing conflict state.
 */
export function acceptLatestRepairBaselines(model: RepairModel): RepairModel {
  if (!model.serverState) return model;
  const byPath = new Map(model.serverState.files.map((f) => [f.path, f]));
  const nextDrafts = new Map<string, RepairDraft>();
  for (const [path, draft] of model.drafts) {
    const serverFile = byPath.get(path);
    if (!serverFile) continue;
    nextDrafts.set(path, { text: draft.text, expectedText: serverFile.text });
  }
  return { ...model, drafts: nextDrafts };
}

/**
 * Builds the `POST /api/repair/save` payload carrying each draft's captured `expectedText` (`string | null`).
 * Normal saves preserve initial baselines so external disk drift is caught with HTTP `409`.
 */
export function buildRepairSavePayload(model: RepairModel): readonly DataRepairSaveFile[] {
  const files = model.serverState?.files ?? [];
  const fileByPath = new Map(files.map((f) => [f.path, f]));
  const out: DataRepairSaveFile[] = [];
  for (const [path, draft] of model.drafts) {
    if (!fileByPath.has(path)) continue;
    out.push({ path, text: draft.text, expectedText: draft.expectedText });
  }
  if (out.length === 0 && model.selectedPath) {
    const serverFile = fileByPath.get(model.selectedPath);
    if (serverFile) {
      out.push({
        path: serverFile.path,
        text: serverFile.text ?? "",
        expectedText: serverFile.text,
      });
    }
  }
  return out;
}

/**
 * Applies a `POST /api/repair/save` response:
 * - On `alreadyRecovered === true` (HTTP `409`): NEVER clears drafts and NEVER auto-navigates; enters
 *   explicit `alreadyRecovered` phase so the user can inspect/copy unwritten drafts or choose to go to workbench.
 * - On `busy === true` (HTTP `409`): preserves ALL drafts and original baselines, shows retryable busy state.
 * - On `conflict === true` (HTTP `409`): refreshes disk `serverState`, preserves ALL drafts with their
 *   original `expectedText` baselines, and enters `conflict` phase until user explicitly discards or overwrites.
 * - On `saved === true` with `recovered === false` (HTTP `500` initial build failure): updates `serverState`
 *   baselines and clears drafts that were actually persisted so the next retry does not hit a false `409`.
 * - On success (`recovered === true` or validation still failing): clears ONLY matching submitted drafts.
 */
export function applyRepairSaveResponse(
  model: RepairModel,
  submitted: readonly DataRepairSaveFile[],
  response: DataRepairSaveResponse,
): RepairModel {
  // Cross-tab already recovered (HTTP 409): this tab's edits were NOT written.
  // Keep every draft intact and do NOT auto-redirect.
  if (response.alreadyRecovered === true) {
    return {
      ...model,
      serverState: response.state.files.length > 0 ? response.state : model.serverState,
      phase: {
        kind: "alreadyRecovered",
        ...(response.redirectUrl !== undefined ? { redirectUrl: response.redirectUrl } : {}),
        message:
          response.error ??
          "Workbench recovered in another tab; local edits were not saved to disk",
      },
    };
  }

  // Busy 409: another save is in progress; keep every draft and its original baseline untouched.
  if (response.busy === true) {
    return {
      ...model,
      phase: {
        kind: "busy",
        message: response.error ?? "Another save is already in progress; try again shortly",
      },
    };
  }

  const nextByPath = new Map(response.state.files.map((f) => [f.path, f]));

  if (response.conflict === true) {
    const nextDrafts = new Map<string, RepairDraft>();
    for (const [path, draft] of model.drafts) {
      const serverFile = nextByPath.get(path);
      if (serverFile && serverFile.text !== draft.text) {
        nextDrafts.set(path, draft);
      }
    }
    const drifted = driftedDraftPaths(nextDrafts, response.state.files);
    const conflictFiles = response.files && response.files.length > 0 ? response.files : drifted;
    const selectedPath =
      conflictFiles[0] && nextByPath.has(conflictFiles[0])
        ? conflictFiles[0]
        : model.selectedPath && nextByPath.has(model.selectedPath)
          ? model.selectedPath
          : defaultSelectedRepairPath(response.state.files);
    return {
      serverState: response.state,
      drafts: nextDrafts,
      selectedPath,
      phase: {
        kind: "conflict",
        files: conflictFiles,
        message: response.error ?? "Disk files changed externally",
      },
    };
  }

  const submittedText = new Map(submitted.map((f) => [f.path, f.text]));
  const nextDrafts = new Map<string, RepairDraft>();

  for (const [path, draft] of model.drafts) {
    if (submittedText.get(path) === draft.text) continue;
    const serverFile = nextByPath.get(path);
    if (serverFile && serverFile.text !== draft.text) {
      nextDrafts.set(path, draft);
    }
  }

  const selectedPath =
    model.selectedPath && nextByPath.has(model.selectedPath)
      ? model.selectedPath
      : defaultSelectedRepairPath(response.state.files);

  if (response.recovered) {
    return {
      serverState: response.state,
      drafts: nextDrafts,
      selectedPath,
      phase: {
        kind: "recovered",
        ...(response.redirectUrl !== undefined ? { redirectUrl: response.redirectUrl } : {}),
      },
    };
  }

  const remainingDrifted = driftedDraftPaths(nextDrafts, response.state.files);
  if (remainingDrifted.length > 0) {
    return {
      serverState: response.state,
      drafts: nextDrafts,
      selectedPath,
      phase: {
        kind: "conflict",
        files: remainingDrifted,
        message: response.error ?? "Some uncommitted files changed externally on disk",
      },
    };
  }

  return {
    serverState: response.state,
    drafts: nextDrafts,
    selectedPath,
    phase:
      response.error !== undefined ? { kind: "error", message: response.error } : { kind: "ready" },
  };
}
