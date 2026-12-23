export { findSession, type SessionAddress } from "./address";
export { describeCatalog, type CommandInfo, type SessionCatalog } from "./catalog";
export { openSession, type AgentSession, type OpenSessionOptions } from "./connect";
export {
  aggregateContentReferences,
  createLspCodeReferenceGuard,
  planSafeSave,
  type CodeReferenceGuard,
  type ContentReferencesSnapshot,
  type PlannedSaveStep,
  type SavePlan,
  type TargetReferenceSummary,
} from "./contentReferences";
export {
  DEFAULT_MAX_UNDO_DEPTH,
  ManagedInSourceEditError,
  ManagedSourceConflictError,
  ManagedVisualDirtyError,
  ProjectDocuments,
  type ConflictPlace,
  type DiskConflict,
  type DiskProblem,
  type DocumentsState,
  type ProjectDocumentsOptions,
  type SaveManagedSourceOptions,
  type SaveManagedSourceResult,
} from "./documents";
export {
  canEditVisually,
  canWriteFromSource,
  CLEAN_MANAGED_OWNER,
  transitionAcquireSourceLock,
  transitionMarkVisualClean,
  transitionMarkVisualDirty,
  transitionReleaseSourceLock,
  transitionTransferSourceLock,
  type AcquireSourceLockResult,
  type ManagedEditOwner,
  type MarkVisualDirtyResult,
  type TransferSourceLockResult,
} from "./managedOwner";
export {
  commandsLayer,
  commandsPlugin,
  CommandsServiceKey,
  type CommandsServiceShape,
} from "./effectService";
export { OutsideProjectError, ProjectFiles } from "./files";
export { serveSession, UnsavedError, type LiveSession, type SessionOptions } from "./live";
export { lockProject, lockProjectEffect } from "./lock";
export { stageBake, bakeDestination } from "./documents/bake";
export { bakeApproval, type BakePublication, type BakeReceipt } from "./protocol";
export { mergeTableOrder, type MergeMode, type TableOrderMergeResult } from "./merge";
export {
  commandCall,
  explainInput,
  impactInput,
  type ExplanationPage,
  type ImpactPage,
  scriptInput,
  scriptPlan,
  type ScriptPlan,
  saveScope,
  type ProjectIdentity,
  type ProjectSnapshot,
  type ProjectListing,
  type EditPreview,
  type EditReceipt,
  type SaveReceipt,
  type ReadResult,
  type SessionStatus,
  type UndoStatus,
} from "./protocol";
export type { ProjectAuthoring } from "./registry";
