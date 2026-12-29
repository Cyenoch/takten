/**
 * What a plugin of the editor may use, together with the controls of `../ui` and its tokens. Whatever is in
 * neither can change at any time.
 */
export { definePlugin, type AnyToolPlugin, type ToolPlugin } from "@takten/tools-host/plugins";
export {
  EditorRegistrationError,
  EditorServiceKey,
  type Action,
  type ComponentCard,
  type ComponentCardProps,
  type ContentLoadState,
  type DataFiles,
  type DataValueName,
  type DocumentInspector,
  type DocumentInspectorProps,
  type DocumentInspectorTarget,
  type EditorService,
  type EditorServiceParts,
  type FieldControl,
  type FieldControlProps,
  type ItemName,
  type ItemNames,
  type OpenDocument,
  type Panel,
  type Problem,
  type UiState,
  type UiStyleWritebackAdapter,
  type UiStyleWritebackResult,
  type UiStyleWritebackTarget,
  type ViewportSettings,
} from "./editor";
export {
  CoveragePopover,
  COVERAGE_POPOVER_FILTER_THRESHOLD,
  COVERAGE_POPOVER_MAX_ITEMS,
  coverageStatusText,
} from "./coveragePopover";
export { openCodeLocation } from "./codeIntel";
export { locateCsvLineForRowId, locateJsonLineForKey } from "./code/engineLinksModel";
export { isCodeEditableExtension } from "./code/store";
export { issuePlace, issueReason } from "./issues";
export { PluginErrorBoundary, type PluginErrorBoundaryProps } from "./errorBoundary";
export { UserError } from "./userError";
export { documentRevision } from "./documentRevision";
export type { EntityIcon } from "./entityIcon";
export { dragFiles, takeOutsideFiles, useFileDrop, type OutsideFiles } from "./assets/drag";
export { canPlace, createFile, newFile, placeFiles } from "./assets/files";
export {
  assetNames,
  assetsOfKind,
  isOfKind,
  isPictureAsset,
  isPictureFieldType,
  withoutEnding,
  type FileKind,
  type Template,
} from "./assets/kinds";
export { framesOf, sheetOf, type Sheet } from "./assets/sheet";
export { SheetRows } from "./assets/sheetRows";
export { createEntities, type NewEntity, type Place } from "./createEntity";
export { AssetField, Field, FieldPair, type FieldBinding } from "./fields";
export { assetRenameSchemaFor } from "./forms";
export { useDocument, useEditor, useExtensions, useFiles, useSession, useUi } from "./hooks";
export {
  createPinnedRangeExtractor,
  extractConflictActual,
  useContentMeta,
  useContentReferences,
  useFocusedCell,
  type CellFocusTarget,
  type ContentCodeSite,
  type ContentMeta,
  type ContentRef,
  type ContentReferencesState,
  type ContentTarget,
  type ContentTargetUsage,
  type CoverageStatus,
  type DataRepairFile,
  type DataRepairSaveFile,
  type DataRepairSaveResponse,
  type DataRepairState,
  type EditorContentStateResponse,
  type ExpectedValue,
  type I18nMeta,
  type TableColumnMeta,
  type TableColumnUsage,
  type TableListItemMeta,
  type TableMeta,
} from "./contentState";
export { imageSize, useImageSize } from "./imageSize";
export { actionTitle, t } from "./messages";
export { fieldName } from "./values";
export { createPlatform } from "./platform";
export { closeEditorScope, editorRuntime, openScopedEditor, runEditorPromise } from "./runtime";
export { shortcutLabel } from "./shortcuts";
export type { Pose, PoseValues } from "./pose";
export { PlayServiceKey, type PlayService } from "./play/plugin";
export type { PlayRun } from "./play/run";
export { useSettledPlay } from "./play/settled";
export { openSequencePreview, type SequencePreview } from "./play/sequencePreview";
export type { SequencePicture, SequenceContact } from "./play/sequencePicture";
export { PendingKeys, pendingKeysFor } from "./pending";
export { Store, useStore, type Observable } from "./store";
export { EditCamera } from "./viewport/camera";
export { gameCameraView } from "./viewport/gameView";
export { canvasColor } from "./viewport/colors";
export {
  canvasHandles,
  fieldHandles,
  type FieldHandle,
  type Handle,
  type HandlePlace,
} from "./viewport/fieldHandles";
export { onStep, pointIn, toWorld } from "./viewport/points";
export { commandGesture, moveGesture, showTransform } from "./viewport/gestures";
export {
  moveCommands,
  pivotOf,
  rotateCommands,
  scaleCommands,
  transformStarts,
  type TransformStart,
} from "./viewport/transform";
export type {
  EntityBounds,
  EntityOutline,
  Gesture,
  Outline,
  TagContent,
  ValueTag,
  ShownWorld,
  Viewport,
  ViewportHandles,
  ViewportInteraction,
  ViewportOffsets3D,
  ViewportPointer,
  ViewportTool,
} from "./viewport/types";
