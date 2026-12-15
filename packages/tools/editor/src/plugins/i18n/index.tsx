import { Effect, Layer } from "effect";

import { definePlugin, EditorServiceKey, t } from "../../client/api";
import { CatalogView } from "./CatalogView";
import { attachCatalogDraftSession } from "./catalogDraftSession";
import { classifyCatalogFile } from "./catalogState";

export {
  CatalogEntryRow,
  CatalogView,
  HighlightedMessageText,
  HighlightedText,
  MissingParamsBadge,
  ParamHelperBar,
  type CatalogEntryRowProps,
} from "./CatalogView";
export {
  analyzeMessageParams,
  buildInlineMessageSegments,
  consumePendingSelection,
  extractUsedParamNames,
  findSearchMatches,
  insertParamAtSelection,
  insertParamIntoTextArea,
  scanMessageParamSpans,
  type AnalyzeMessageParamsOptions,
  type InlineMessageSegment,
  type InlineParamStatus,
  type InlineParamToken,
  type InlineTextRun,
  type KeyedSelection,
  type MessageParamAnalysis,
  type MissingParamInfo,
  type ScannedParamSpan,
  type TextAreaLike,
  type TextRange,
} from "./messageParams";
export {
  CatalogDraftSession,
  attachCatalogDraftSession,
  disposeCatalogDraftSession,
  getCatalogDraftSession,
  type CatalogDraftHost,
  type CatalogDraftState,
  type CreateModalDraft,
  type RenameModalDraft,
} from "./catalogDraftSession";
export {
  buildCatalogRows,
  buildCommitCommand,
  buildCreateKeyCommand,
  catalogCellReducer,
  catalogTabsOf,
  classifyCatalogFile,
  computeNamespaceTree,
  decideDraftTransition,
  defaultSampleParams,
  escapeAttrValue,
  filterCatalogRows,
  formatExpectedValue,
  guardKeyMutation,
  hasActiveLocalDraft,
  isCellDirty,
  isRowConfirmedUnused,
  matchesNamespace,
  namespaceOfKey,
  parsePreviewParams,
  readCatalogMap,
  renderCatalogPreview,
  summarizeCatalogCounts,
  validateCatalogDraft,
  visibleNamespaceItems,
  withRetainedActiveRow,
  type ActiveCell,
  type ActiveCellEvent,
  type CatalogFileRole,
  type CatalogFileTab,
  type CatalogFilter,
  type CatalogRow,
  type CatalogRowStatus,
  type DataSetCommitPayload,
  type DraftTransitionDecision,
  type FilterCatalogOptions,
  type KeyMutationGuard,
  type NamespaceItem,
} from "./catalogState";

const MESSAGES_SUFFIX = ".messages";

/** Visual catalog editor for managed `<i18n.dir>/*.messages` files. */
export const i18nPlugin = definePlugin({
  name: "editor-i18n",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        yield* editor.fileKind(
          {
            files: MESSAGES_SUFFIX,
            matches: (file, ed) => classifyCatalogFile(file, ed.contentMeta.state.i18n) !== null,
            title: t.assets.kinds.i18n,
            icon: "text",
            view: CatalogView,
          },
          "editor-i18n",
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => attachCatalogDraftSession(editor)),
          (stop) => Effect.sync(stop),
        );
      }),
    ),
});
