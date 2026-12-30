export {
  assetUses,
  changeFileSlots,
  codeUses,
  eachReference,
  filesAt,
  fileSlots,
  filesNamedIn,
  findAssets,
  isFileKind,
  type AssetUse,
  type AssetUsers,
  type CodeUse,
  type DataAsset,
  type FileSlot,
} from "./assetUses";
export { assertNotSaved, isStaged, readVersions, STAGED_FILES, type Versions } from "./assetFiles";
export {
  assetKeyOf,
  invertRefEdits,
  partAfterEdits,
  pathAfterEdits,
  uniqueEdits,
  type KeyEdit,
  type RefEdit,
  type ValueEdit,
} from "./assetKeys";
export {
  applyRefEdits,
  applyRefEditsEffect,
  checkRefEdits,
  findRefEdits,
  planRefEdits,
  planRefEditsEffect,
} from "./assetRename";
export {
  defineCommand,
  emptyInput,
  rejectBareEmptyStruct,
  type Command,
  type CommandContext,
  type CommandNeeds,
} from "./command";
export {
  copyEntities,
  freeName,
  planDuplicateIds,
  planPasteIds,
  type Clipboard,
  type ClipboardEntity,
} from "./branch";
export {
  applyDataOps,
  assetIssueFor,
  contentTargetKey,
  dataEqual,
  diffData,
  expectedValueMatches,
  expectedValueOf,
  findDataKind,
  editingRegistry,
  getData,
  isDataObject,
  parseData,
  serializeDataJson,
  setData,
  type ContentRef,
  type ContentTarget,
  type DataKind,
  type DataObject,
  type DataRoot,
  type DataSet,
  type DataValue,
  type ExpectedValue,
  type ProjectView,
  type RemovalCheck,
} from "./data";
export { expectedValueSchema } from "./builtin";
export { contentCommands, orderedRowIds, rowWeightOf } from "./contentCommands";
export {
  contentRefsInFile,
  contentRefsInFiles,
  definedTargetsIn,
  formatContentTarget,
  knownTableNames,
  sceneContentRefsInDocument,
  type ContentFiles,
  type DefinedTargetEntry,
} from "./contentRefs";
export { readerKind, type ReaderKindOptions } from "./readerKind";
export type { Draft } from "./draft";
export { setFields } from "./edit";
export { explainField, type FieldExplanation } from "./explain";
export type { DependencyImpact, EditImpact, ImpactItem, ImpactOptions } from "./impact";
export { CommandError, CommandErrorCodeSchema, type CommandErrorCode } from "./errors";
export { entityDepth, locate, type Location } from "./locate";
export {
  applyMoves,
  diskMoves,
  folderOf,
  invertMoves,
  stepFailure,
  type FileMove,
  type ProjectDisk,
  type Stuck,
} from "./moves";
export { applyDocumentOps, diffDocument, invertOps, isWithin, setAt, type DocumentOp } from "./ops";
export {
  builtinCommands,
  FILE_COMMANDS,
  projectCommands,
  type AuthoringScript,
  type CommandSources,
} from "./table";
export {
  commandsFingerprint,
  decodeCommandInputEffect,
  EditSession,
  replayLog,
  type ChangeEvent,
  type CommandCall,
  type ContentTargetGuard,
  type DryRunEntityImpact,
  type DryRunReport,
  type Files,
  type HistoryEntry,
  type LogEntry,
  type Mark,
  type PreparedStep,
  type RunBatchOptions,
  type RunOptions,
  type SessionOptions,
  type Source,
  type TargetRemovalCheck,
  type TargetRemovalDecision,
  type Transaction,
} from "./session";
