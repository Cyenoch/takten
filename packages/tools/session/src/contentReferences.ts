import {
  CommandError,
  contentRefsInFiles,
  contentTargetKey,
  dataEqual,
  definedTargetsIn,
  formatContentTarget,
  isDataObject,
  knownTableNames,
  orderedRowIds,
  rowWeightOf,
  type ContentFiles,
  type ContentRef,
  type ContentTarget,
  type DataKind,
  type DataRoot,
  type DataValue,
  type TargetRemovalDecision,
} from "@takten/commands";
import {
  DocumentError,
  compareKeys,
  jsonPointer,
  own,
  type ComponentRegistry,
  type DocumentIssue,
  type SourceDocument,
} from "@takten/scene";
import {
  collectProjectDiskManifest,
  verifySnapshotAgainstDisk,
  type CodeRefSite,
  type CoverageStatus,
  type LspLiveOverlayState,
  type TableCoverage,
  type TsCodeRefSnapshot,
  type UnknownCodeReason,
} from "@takten/tools-host/lsp";

import type { Content } from "./merge";

export interface TargetReferenceSummary {
  readonly target: ContentTarget;
  /** Deterministic references (confirmed code sites + scenes/prefabs + data files). */
  readonly confirmed: number;
  /** Conservative possible code references (finite unions, template prefixes, globs). */
  readonly possible: number;
  readonly coverage: CoverageStatus;
  readonly nonCodeRefs: readonly ContentRef[];
  readonly codeSites: readonly CodeRefSite[];
}

export interface ContentReferencesSnapshot {
  readonly status: CoverageStatus;
  readonly revision: number;
  readonly epoch: number;
  readonly messagesCoverage: CoverageStatus;
  readonly tablesCoverage: Readonly<Record<string, TableCoverage>>;
  readonly unknownReasons: readonly UnknownCodeReason[];
  readonly nonCodeRefs: readonly ContentRef[];
  readonly codeSites: readonly CodeRefSite[];
  readonly byTarget: ReadonlyMap<string, TargetReferenceSummary>;
}

const EMPTY_CODE_SNAPSHOT: TsCodeRefSnapshot = {
  status: "unavailable",
  revision: 0,
  epoch: 0,
  fileHashes: {},
  messagesCoverage: "unavailable",
  tablesCoverage: {},
  sites: [],
  unknownReasons: [],
  missingMessageKeys: [],
  reason: "No code reference snapshot available",
};

function codeSiteTarget(site: CodeRefSite): ContentTarget | null {
  if (site.target.kind === "message") return { kind: "message", key: site.target.key };
  if (site.target.kind === "table-row") {
    return { kind: "table", table: site.target.table, key: site.target.key };
  }
  return null;
}

function coverageForTarget(snapshot: TsCodeRefSnapshot, target: ContentTarget): CoverageStatus {
  if (snapshot.status === "unavailable" || snapshot.status === "stale") {
    return snapshot.status;
  }
  if (target.kind === "message") return snapshot.messagesCoverage;
  return snapshot.tablesCoverage[target.table]?.rows ?? snapshot.status;
}

/**
 * Pure in-memory domain reference aggregator (§4.3): merges deterministic non-code references
 * from unexpanded `EditSession.documents` and `EditSession.data` with the latest published
 * `TsCodeRefSnapshot` from `ProjectLsp` without touching TS ASTs.
 */
export function aggregateContentReferences(options: {
  readonly files: ContentFiles;
  readonly registry: ComponentRegistry;
  readonly kindOf: (file: string) => DataKind | undefined;
  readonly codeSnapshot?: TsCodeRefSnapshot | null;
}): ContentReferencesSnapshot {
  const snapshot = options.codeSnapshot ?? EMPTY_CODE_SNAPSHOT;
  const defined = definedTargetsIn(options.files.data, options.kindOf);
  const nonCodeRefs = contentRefsInFiles(options.files, options.registry, options.kindOf);

  const nonCodeByKey = new Map<string, ContentRef[]>();
  const allTargets = new Map<string, ContentTarget>();
  for (const [key, entry] of defined) allTargets.set(key, entry.target);
  for (const ref of nonCodeRefs) {
    const key = contentTargetKey(ref.target);
    allTargets.set(key, ref.target);
    const list = nonCodeByKey.get(key);
    if (list) list.push(ref);
    else nonCodeByKey.set(key, [ref]);
  }

  const codeByKey = new Map<string, CodeRefSite[]>();
  for (const site of snapshot.sites) {
    const target = codeSiteTarget(site);
    if (!target) continue;
    const key = contentTargetKey(target);
    allTargets.set(key, target);
    const list = codeByKey.get(key);
    if (list) list.push(site);
    else codeByKey.set(key, [site]);
  }

  const byTarget = new Map<string, TargetReferenceSummary>();
  for (const [key, target] of allTargets) {
    const refs = nonCodeByKey.get(key) ?? [];
    const sites = codeByKey.get(key) ?? [];
    const confirmedCode = sites.filter((s) => s.confidence === "confirmed").length;
    const possibleCode = sites.filter((s) => s.confidence === "possible").length;
    byTarget.set(key, {
      target,
      confirmed: refs.length + confirmedCode,
      possible: possibleCode,
      coverage: coverageForTarget(snapshot, target),
      nonCodeRefs: refs,
      codeSites: sites,
    });
  }

  return {
    status: snapshot.status,
    revision: snapshot.revision,
    epoch: snapshot.epoch,
    messagesCoverage: snapshot.messagesCoverage,
    tablesCoverage: snapshot.tablesCoverage,
    unknownReasons: snapshot.unknownReasons,
    nonCodeRefs,
    codeSites: snapshot.sites,
    byTarget,
  };
}

/**
 * Synchronous code-reference coverage & disk-freshness guard injected into `ProjectDocuments`.
 * Never blocks on LSP inside write locks.
 */
export interface CodeReferenceGuard {
  checkCodeReferences(request: {
    readonly targets: readonly ContentTarget[];
    /**
     * When true (pre-deletion recheck inside `ProjectDocuments.save()`), managed document/data files
     * are already checked by `ProjectDocuments` against `appliedDisk`, so this guard checks only
     * source/config files against `TsCodeRefSnapshot.fileHashes`.
     */
    readonly skipManagedFiles?: boolean;
    /** Explicit user-confirmed override allowing `"unknown-code"` incomplete coverage for all targets. */
    readonly allowIncompleteCoverage?: boolean;
    /** Target keys (`contentTargetKey`) whose removal was explicitly confirmed with `"unknown-code"` coverage. */
    readonly allowIncompleteCoverageTargets?: ReadonlySet<string>;
  }): TargetRemovalDecision;
}

/**
 * Bridges a live `TsCodeRefSnapshot` provider (from `ProjectLsp`) with `verifySnapshotAgainstDisk`
 * to enforce §4.3–4.4 destructive deletion/rename preconditions.
 */
export function createLspCodeReferenceGuard(options: {
  readonly projectRoot: string;
  readonly getSnapshot: () => TsCodeRefSnapshot | null | undefined;
  /** Optional view of uncommitted dirty TypeScript editor overlays in `ProjectLsp`. */
  readonly getLiveOverlay?: () => LspLiveOverlayState | null | undefined;
  readonly extraManagedFiles?: () => readonly string[];
}): CodeReferenceGuard {
  let frozenBaseline: {
    readonly revision: number;
    readonly epoch: number;
    readonly sourceConfigKeys: ReadonlySet<string>;
  } | null = null;

  const findTargetIssues = (
    sites: readonly CodeRefSite[],
    targetKeys: ReadonlySet<string>,
    label: string,
  ): TargetRemovalDecision | null => {
    const matched: CodeRefSite[] = [];
    for (const site of sites) {
      const siteTarget = codeSiteTarget(site);
      if (!siteTarget) continue;
      if (targetKeys.has(contentTargetKey(siteTarget))) matched.push(site);
    }
    if (matched.length === 0) return null;
    const issues: DocumentIssue[] = matched.map((site) => ({
      file: site.location.file,
      path: `L${site.location.line}:${site.location.column}`,
      message: `${label} ${site.confidence} reference to ${formatContentTarget(codeSiteTarget(site)!)}`,
    }));
    const summary = issues.map((i) => `${i.file}:${i.path} (${i.message})`).join(", ");
    return {
      ok: false,
      reason: `Cannot remove referenced key(s): ${summary}`,
      issues,
    };
  };

  const checkSnapshotCoverage = (
    snapshot: TsCodeRefSnapshot,
    targets: readonly ContentTarget[],
    where: string,
    allowIncompleteAll: boolean,
    allowIncompleteTargets?: ReadonlySet<string>,
  ): TargetRemovalDecision | null => {
    if (snapshot.status === "unavailable" || snapshot.status === "stale") {
      return {
        ok: false,
        reason:
          snapshot.reason ??
          `${where} coverage is "${snapshot.status}"; wait for scan before removing keys`,
      };
    }
    for (const target of targets) {
      const cov = coverageForTarget(snapshot, target);
      if (cov !== "complete") {
        if (
          cov === "unknown-code" &&
          (allowIncompleteAll || allowIncompleteTargets?.has(contentTargetKey(target)) === true)
        ) {
          continue;
        }
        const detail = snapshot.unknownReasons
          .filter(
            (r) =>
              r.scope === "all" ||
              (target.kind === "message" && r.scope === "messages") ||
              (target.kind === "table" &&
                r.scope === "table-rows" &&
                (r.table === undefined || r.table === target.table)),
          )
          .map((r) => `${r.file}: ${r.message}`);
        return {
          ok: false,
          reason:
            `Cannot remove ${formatContentTarget(target)}: ${where.toLowerCase()} coverage is "${cov}"` +
            (detail.length > 0 ? ` (${detail.join("; ")})` : ""),
        };
      }
    }
    return null;
  };

  return {
    checkCodeReferences({
      targets,
      skipManagedFiles = false,
      allowIncompleteCoverage = false,
      allowIncompleteCoverageTargets,
    }): TargetRemovalDecision {
      if (targets.length === 0) return { ok: true };
      const snapshot = options.getSnapshot();
      if (!snapshot) {
        return {
          ok: false,
          reason: "Code reference scanner is unavailable; cannot prove zero code references",
        };
      }
      const diskCovErr = checkSnapshotCoverage(
        snapshot,
        targets,
        "Code reference",
        allowIncompleteCoverage,
        allowIncompleteCoverageTargets,
      );
      if (diskCovErr) return diskCovErr;

      const extraManaged = options.extraManagedFiles?.();
      const frozenSourceConfigKeys =
        skipManagedFiles &&
        frozenBaseline &&
        frozenBaseline.revision === snapshot.revision &&
        frozenBaseline.epoch === snapshot.epoch
          ? frozenBaseline.sourceConfigKeys
          : undefined;
      const freshness = verifySnapshotAgainstDisk(options.projectRoot, snapshot, extraManaged, {
        skipManagedDataFiles: skipManagedFiles,
        frozenSourceConfigKeys,
      });
      if (!freshness.fresh) {
        return {
          ok: false,
          reason: `Code reference snapshot is stale: ${freshness.reason}`,
        };
      }
      if (!skipManagedFiles) {
        const preManifest = collectProjectDiskManifest(options.projectRoot, extraManaged);
        frozenBaseline = {
          revision: snapshot.revision,
          epoch: snapshot.epoch,
          sourceConfigKeys: new Set([
            ...preManifest.tsFiles,
            ...preManifest.jsFiles,
            ...preManifest.configFiles,
          ]),
        };
      }

      const targetKeys = new Set(targets.map(contentTargetKey));
      const diskRefErr = findTargetIssues(snapshot.sites, targetKeys, "code");
      if (diskRefErr) return diskRefErr;

      // Also enforce references in uncommitted interactive TypeScript editor buffers (`didChange`).
      const liveOverlay = options.getLiveOverlay?.();
      if (liveOverlay?.hasDirtyTs) {
        if (!liveOverlay.fresh || !liveOverlay.snapshot) {
          return {
            ok: false,
            reason:
              "Uncommitted TypeScript edits have not been scanned yet; save or fix TypeScript edits before removing keys",
          };
        }
        const liveCovErr = checkSnapshotCoverage(
          liveOverlay.snapshot,
          targets,
          "Uncommitted TypeScript editor",
          allowIncompleteCoverage,
          allowIncompleteCoverageTargets,
        );
        if (liveCovErr) return liveCovErr;
        const liveRefErr = findTargetIssues(
          liveOverlay.snapshot.sites,
          targetKeys,
          "unsaved TypeScript",
        );
        if (liveRefErr) return liveRefErr;
      }

      return { ok: true };
    },
  };
}

/** One planned file write in a safe multi-file save sequence (§4.4). */
export interface PlannedSaveStep {
  readonly file: string;
  readonly content: Content | undefined;
  /** True when this step removes at least one defined `ContentTarget` from disk. */
  readonly isDeletion: boolean;
  /** False for temporary coexistence intermediate steps; true for the final content of `file`. */
  readonly isFinal: boolean;
}

export interface SavePlan {
  readonly steps: readonly PlannedSaveStep[];
  readonly addedTargets: readonly ContentTarget[];
  readonly removedTargets: readonly ContentTarget[];
}

function applyFileToState(
  state: { documents: Map<string, SourceDocument>; data: Map<string, DataRoot> },
  file: string,
  content: Content | undefined,
  kindOf: (file: string) => DataKind | undefined,
): void {
  if (kindOf(file)) {
    if (content !== undefined) state.data.set(file, content as DataRoot);
    else state.data.delete(file);
  } else {
    if (content !== undefined) state.documents.set(file, content as SourceDocument);
    else state.documents.delete(file);
  }
}

function cloneFilesState(files: ContentFiles): {
  documents: Map<string, SourceDocument>;
  data: Map<string, DataRoot>;
} {
  return {
    documents: new Map(files.documents),
    data: new Map(files.data),
  };
}

function definedInSingleFile(
  file: string,
  content: Content | undefined,
  kindOf: (file: string) => DataKind | undefined,
): Set<string> {
  const out = new Set<string>();
  if (content === undefined) return out;
  const kind = kindOf(file);
  if (!kind?.definedTargets) return out;
  for (const t of kind.definedTargets(content as DataRoot, file)) {
    out.add(contentTargetKey(t));
  }
  return out;
}

function findDanglingForChangedTargets(
  state: ContentFiles,
  changedTargetKeys: ReadonlySet<string>,
  tableNames: ReadonlySet<string>,
  registry: ComponentRegistry,
  kindOf: (file: string) => DataKind | undefined,
): ContentRef[] {
  if (changedTargetKeys.size === 0) return [];
  const defined = definedTargetsIn(state.data, kindOf);
  const refs = contentRefsInFiles(state, registry, kindOf, tableNames);
  return refs.filter((ref) => {
    const key = contentTargetKey(ref.target);
    return changedTargetKeys.has(key) && !defined.has(key);
  });
}

function isSafeTransition(
  simDisk: { documents: Map<string, SourceDocument>; data: Map<string, DataRoot> },
  file: string,
  nextContent: Content | undefined,
  changedTargetKeys: ReadonlySet<string>,
  tableNames: ReadonlySet<string>,
  registry: ComponentRegistry,
  kindOf: (file: string) => DataKind | undefined,
): boolean {
  const isData = kindOf(file) !== undefined;
  const prev = isData ? simDisk.data.get(file) : simDisk.documents.get(file);
  applyFileToState(simDisk, file, nextContent, kindOf);
  const dangling = findDanglingForChangedTargets(
    simDisk,
    changedTargetKeys,
    tableNames,
    registry,
    kindOf,
  );
  applyFileToState(simDisk, file, prev, kindOf);
  return dangling.length === 0;
}

/**
 * Builds an additive intermediate `DataRoot` starting from `currentContent` (keeping all existing
 * rows/keys and their old references intact) and overlaying only newly added entries from
 * `finalContent` that can be safely defined without dangling references in `simDisk`.
 */
function buildAdditiveIntermediateContent(
  file: string,
  currentContent: Content | undefined,
  finalContent: Content | undefined,
  addedTargetKeys: ReadonlySet<string>,
  simDisk: { documents: Map<string, SourceDocument>; data: Map<string, DataRoot> },
  changedTargetKeys: ReadonlySet<string>,
  tableNames: ReadonlySet<string>,
  registry: ComponentRegistry,
  kindOf: (file: string) => DataKind | undefined,
): DataRoot | null {
  const kind = kindOf(file);
  if (!kind?.definedTargets) return null;
  if (!isDataObject(currentContent) || !isDataObject(finalContent)) return null;

  const currentTargetKeys = new Set(
    kind.definedTargets(currentContent, file).map(contentTargetKey),
  );
  const keysToAdd: string[] = [];
  for (const target of kind.definedTargets(finalContent, file)) {
    const tKey = contentTargetKey(target);
    if (
      addedTargetKeys.has(tKey) &&
      !currentTargetKeys.has(tKey) &&
      !Object.hasOwn(currentContent, target.key) &&
      Object.hasOwn(finalContent, target.key)
    ) {
      keysToAdd.push(target.key);
    }
  }
  if (keysToAdd.length === 0) return null;

  const orderedAdd = kind.rowOrdered
    ? orderedRowIds(finalContent).filter((k) => keysToAdd.includes(k))
    : [...new Set(keysToAdd)].sort(compareKeys);

  const tryBuild = (subset: readonly string[]): DataRoot | null => {
    if (subset.length === 0) return null;
    const merged: Record<string, DataValue> = { ...currentContent };
    let maxRow = -1;
    if (kind.rowOrdered) {
      for (const row of Object.values(currentContent)) {
        const w = rowWeightOf(row);
        if (Number.isFinite(w) && w > maxRow) maxRow = w;
      }
    }
    for (const key of subset) {
      const val = own(finalContent, key);
      if (val === undefined) continue;
      merged[key] = kind.rowOrdered && isDataObject(val) ? { ...val, $row: ++maxRow } : val;
    }
    try {
      return kind.normalize(merged, file);
    } catch (error) {
      if (error instanceof DocumentError) return null;
      throw error;
    }
  };

  const allCandidate = tryBuild(orderedAdd);
  if (
    allCandidate &&
    isSafeTransition(simDisk, file, allCandidate, changedTargetKeys, tableNames, registry, kindOf)
  ) {
    return allCandidate;
  }

  // Fixed-point pruning: keep the maximal subset of newly added rows (including atomic intra-file
  // mutually referencing SCC groups like `{u <-> v}`) whose outgoing references in `changedTargetKeys`
  // are all satisfied by `simDisk ∪ subset`.
  const definedOnSim = new Set(definedTargetsIn(simDisk.data, kindOf).keys());
  const definedByRow = new Map<string, Set<string>>();
  for (const target of kind.definedTargets(finalContent, file)) {
    const tKey = contentTargetKey(target);
    const set = definedByRow.get(target.key);
    if (set) set.add(tKey);
    else definedByRow.set(target.key, new Set([tKey]));
  }
  const refsByRow = new Map<string, Set<string>>();
  for (const ref of kind.references?.(finalContent, file) ?? []) {
    const rowKey = ref.path[0];
    if (rowKey === undefined) continue;
    const tKey = contentTargetKey(ref.target);
    if (!changedTargetKeys.has(tKey)) continue;
    const set = refsByRow.get(rowKey);
    if (set) set.add(tKey);
    else refsByRow.set(rowKey, new Set([tKey]));
  }

  const subset = new Set(orderedAdd);
  let pruned = true;
  while (pruned && subset.size > 0) {
    pruned = false;
    const available = new Set(definedOnSim);
    for (const key of subset) {
      for (const tKey of definedByRow.get(key) ?? []) available.add(tKey);
    }
    for (const key of subset) {
      const refs = refsByRow.get(key);
      if (!refs) continue;
      for (const tKey of refs) {
        if (!available.has(tKey)) {
          subset.delete(key);
          pruned = true;
          break;
        }
      }
    }
  }

  const prunedList = orderedAdd.filter((key) => subset.has(key));
  const prunedCandidate = tryBuild(prunedList);
  if (
    prunedCandidate &&
    isSafeTransition(
      simDisk,
      file,
      prunedCandidate,
      changedTargetKeys,
      tableNames,
      registry,
      kindOf,
    )
  ) {
    return prunedCandidate;
  }
  return null;
}

/**
 * Builds a temporary coexistence intermediate `DataRoot` that combines `finalContent` (including newly
 * added targets) with the entries from `currentContent` that define targets scheduled for removal.
 */
function buildCoexistenceContent(
  file: string,
  currentContent: Content | undefined,
  finalContent: Content | undefined,
  removedTargetKeys: ReadonlySet<string>,
  kindOf: (file: string) => DataKind | undefined,
): DataRoot | null {
  const kind = kindOf(file);
  if (!kind?.definedTargets) return null;
  if (!isDataObject(currentContent) || !isDataObject(finalContent)) return null;

  const currentTargets = kind.definedTargets(currentContent, file);
  const finalTargetKeys = new Set(kind.definedTargets(finalContent, file).map(contentTargetKey));
  const keysToRetain = new Set<string>();
  for (const target of currentTargets) {
    const tKey = contentTargetKey(target);
    if (
      removedTargetKeys.has(tKey) &&
      !finalTargetKeys.has(tKey) &&
      Object.hasOwn(currentContent, target.key)
    ) {
      keysToRetain.add(target.key);
    }
  }
  if (keysToRetain.size === 0) return null;

  const merged: Record<string, DataValue> = { ...finalContent };
  let maxRow = -1;
  if (kind.rowOrdered) {
    for (const row of Object.values(finalContent)) {
      const w = rowWeightOf(row);
      if (Number.isFinite(w) && w > maxRow) maxRow = w;
    }
  }
  const retainOrdered = kind.rowOrdered
    ? orderedRowIds(currentContent).filter((k) => keysToRetain.has(k))
    : [...keysToRetain].sort(compareKeys);
  for (const key of retainOrdered) {
    const val = own(currentContent, key);
    if (val === undefined) continue;
    if (kind.rowOrdered && isDataObject(val)) {
      merged[key] = { ...val, $row: ++maxRow };
    } else {
      merged[key] = val;
    }
  }

  try {
    return kind.normalize(merged, file);
  } catch (error) {
    if (error instanceof DocumentError) return null;
    throw error;
  }
}

/**
 * Computes a validated, per-file ordered save plan (§4.4):
 * - Single-file fast path: validates final state and emits 1 atomic write (no coexistence draft);
 * - Multi-file path: orders new definitions before references, constructs coexistence intermediate
 *   steps on demand, simulates `simDisk` after every step to prove zero dangling references, and
 *   rejects unbreakable cross-file cycles BEFORE writing any bytes to disk.
 */
export function planSafeSave(options: {
  readonly diskSnapshot: ContentFiles;
  readonly pendingWrites: ReadonlyMap<string, Content | undefined>;
  readonly registry: ComponentRegistry;
  readonly kindOf: (file: string) => DataKind | undefined;
}): SavePlan {
  const { diskSnapshot, pendingWrites, registry, kindOf } = options;
  const finalDisk = cloneFilesState(diskSnapshot);
  for (const [file, content] of pendingWrites) {
    applyFileToState(finalDisk, file, content, kindOf);
  }

  const beforeTargets = definedTargetsIn(diskSnapshot.data, kindOf);
  const afterTargets = definedTargetsIn(finalDisk.data, kindOf);
  const addedTargets: ContentTarget[] = [];
  const removedTargets: ContentTarget[] = [];
  for (const [key, entry] of afterTargets) {
    if (!beforeTargets.has(key)) addedTargets.push(entry.target);
  }
  for (const [key, entry] of beforeTargets) {
    if (!afterTargets.has(key)) removedTargets.push(entry.target);
  }

  const addedKeys = new Set(addedTargets.map(contentTargetKey));
  const removedKeys = new Set(removedTargets.map(contentTargetKey));
  const changedKeys = new Set([...addedKeys, ...removedKeys]);
  const tableNames = knownTableNames(finalDisk.data, kindOf, [...addedTargets, ...removedTargets]);
  for (const t of knownTableNames(diskSnapshot.data, kindOf)) tableNames.add(t);

  // Validate final state first: reject before touching disk if any reference would remain dangling.
  const finalDangling = findDanglingForChangedTargets(
    finalDisk,
    changedKeys,
    tableNames,
    registry,
    kindOf,
  );
  if (finalDangling.length > 0) {
    const issues: DocumentIssue[] = finalDangling.map((ref) => ({
      file: ref.file,
      path: jsonPointer(ref.path),
      message: `would dangle: ${formatContentTarget(ref.target)}`,
    }));
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `cannot save: unresolved references remain (${issues.map((i) => `${i.file}#${i.path}: ${i.message}`).join("; ")})`,
      issues,
    });
  }

  // Fast path: 0 or 1 pending file, or no content targets added/removed at all.
  const pendingFiles = [...pendingWrites.keys()].sort(compareKeys);
  if (pendingFiles.length <= 1 || changedKeys.size === 0) {
    const steps: PlannedSaveStep[] = pendingFiles.map((file) => {
      const prevContent = kindOf(file)
        ? diskSnapshot.data.get(file)
        : diskSnapshot.documents.get(file);
      const nextContent = pendingWrites.get(file);
      const prevDef = definedInSingleFile(file, prevContent, kindOf);
      const nextDef = definedInSingleFile(file, nextContent, kindOf);
      const isDeletion = [...prevDef].some((k) => !nextDef.has(k));
      return { file, content: nextContent, isDeletion, isFinal: true };
    });
    return { steps, addedTargets, removedTargets };
  }

  const simDisk = cloneFilesState(diskSnapshot);
  const remaining = new Set(pendingFiles);
  const coexisted = new Set<string>();
  const steps: PlannedSaveStep[] = [];

  const currentInSim = (file: string): Content | undefined =>
    kindOf(file) ? simDisk.data.get(file) : simDisk.documents.get(file);

  const removesTargetsInSim = (file: string, nextContent: Content | undefined): boolean => {
    const curDef = definedInSingleFile(file, currentInSim(file), kindOf);
    const nextDef = definedInSingleFile(file, nextContent, kindOf);
    return [...curDef].some((k) => !nextDef.has(k));
  };

  while (remaining.size > 0) {
    const candidates = [...remaining].sort(compareKeys);

    // Pass 1a: safe non-deletion final writes first (definitions and reference updates).
    let picked: PlannedSaveStep | null = null;
    let pickedFromCoexist = false;
    for (const file of candidates) {
      const nextContent = pendingWrites.get(file);
      if (removesTargetsInSim(file, nextContent)) continue;
      if (isSafeTransition(simDisk, file, nextContent, changedKeys, tableNames, registry, kindOf)) {
        picked = { file, content: nextContent, isDeletion: false, isFinal: true };
        break;
      }
    }

    // Pass 1b: safe deletion final writes.
    if (!picked) {
      for (const file of candidates) {
        const nextContent = pendingWrites.get(file);
        if (!removesTargetsInSim(file, nextContent)) continue;
        if (
          isSafeTransition(simDisk, file, nextContent, changedKeys, tableNames, registry, kindOf)
        ) {
          picked = { file, content: nextContent, isDeletion: true, isFinal: true };
          break;
        }
      }
    }

    // Pass 2a: additive intermediate step on demand (keeps existing rows & old references intact,
    // overlays only newly defined entries whose own references are satisfied in `simDisk`).
    if (!picked) {
      for (const file of candidates) {
        const curContent = currentInSim(file);
        const finalContent = pendingWrites.get(file);
        const additive = buildAdditiveIntermediateContent(
          file,
          curContent,
          finalContent,
          addedKeys,
          simDisk,
          changedKeys,
          tableNames,
          registry,
          kindOf,
        );
        if (!additive || dataEqual(additive, curContent)) continue;
        const beforeCount = definedInSingleFile(file, curContent, kindOf).size;
        const afterCount = definedInSingleFile(file, additive, kindOf).size;
        if (afterCount <= beforeCount) continue;
        picked = { file, content: additive, isDeletion: false, isFinal: false };
        break;
      }
    }

    // Pass 2b: coexistence intermediate step on demand (`final` + temporarily retained removed keys).
    if (!picked) {
      for (const file of candidates) {
        if (coexisted.has(file)) continue;
        const curContent = currentInSim(file);
        const finalContent = pendingWrites.get(file);
        const coexist = buildCoexistenceContent(
          file,
          curContent,
          finalContent,
          removedKeys,
          kindOf,
        );
        if (!coexist || dataEqual(coexist, curContent)) continue;
        if (isSafeTransition(simDisk, file, coexist, changedKeys, tableNames, registry, kindOf)) {
          picked = { file, content: coexist, isDeletion: false, isFinal: false };
          pickedFromCoexist = true;
          break;
        }
      }
    }

    if (!picked) {
      const stuckFiles = [...remaining].sort(compareKeys);
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `cannot save: unbreakable cross-file dependency cycle among ${stuckFiles.join(", ")}`,
        issues: stuckFiles.map((file) => ({
          file,
          path: "",
          message: "part of an unbreakable cross-file dependency cycle",
        })),
      });
    }

    steps.push(picked);
    applyFileToState(simDisk, picked.file, picked.content, kindOf);
    if (picked.isFinal) {
      remaining.delete(picked.file);
    } else if (pickedFromCoexist) {
      coexisted.add(picked.file);
    }
  }

  return { steps, addedTargets, removedTargets };
}
