import { Debug } from "@takten/debug";
import {
  clearDebugStyleOverride,
  inspect,
  setDebugStyleOverride,
  UiApi,
  type InspectedNode,
  type Style,
  type Theme,
  type Ui,
  type UiNode,
} from "@takten/ui";
import type { UiDebugOverlay } from "@takten/ui/debug";
import * as stylex from "@stylexjs/stylex";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  openCodeLocation,
  useEditor,
  useSettledPlay,
  useStore,
  UserError,
  type PlayRun,
  type PlayService,
  type UiStyleWritebackAdapter,
  type UiStyleWritebackTarget,
} from "../../client/api";
import { Store } from "../../client/store";
import { activePreviewUiStore, uiPreviewModeStore, type PreviewUiTarget } from "../uiPreview/model";
import {
  dispatchUiWriteback,
  formatStyleOverridesAsCode,
  selectUiWritebackAdapter,
} from "./codeFormat";
import {
  Button,
  CheckboxRow,
  Empty,
  Icon,
  IconButton,
  PanelToolbar,
  Popover,
  SearchInput,
  Select,
  shared,
  TextInput,
} from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { BoxModelDiagram } from "./boxModel";
import {
  findUiNodeById,
  syncUiDebugTargets,
  UI_DEBUG_OVERLAY_ITEMS,
  type UiPickState,
} from "./overlay";
import { collectAllNodeIds, collectAncestorIds, remapExpandedIdsByPath, UiTree } from "./tree";

const TIME_SCALE_PRESETS = [
  { value: 0, label: "0x" },
  { value: 0.1, label: "0.1x" },
  { value: 0.25, label: "0.25x" },
  { value: 0.5, label: "0.5x" },
  { value: 1, label: "1x" },
] as const;

const DISPLAY_OPTIONS = [
  { value: "__inherit__", title: "(authored)" },
  { value: "flex", title: "flex" },
  { value: "grid", title: "grid" },
  { value: "stack", title: "stack" },
  { value: "none", title: "none" },
] as const;

const EXPAND_ALL_ICON = {
  path: "M5 6.2 8 3.2l3 3M5 9.8 8 12.8l3-3",
} as const;

const COLLAPSE_ALL_ICON = {
  path: "M5 2.5 8 5.5l3-3M3.5 8h9M5 13.5 8 10.5l3 3",
} as const;

const REFRESH_MS = 160;
const WIDE = "@container (min-width: 620px)";

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
    containerType: "inline-size",
    backgroundColor: color.panel,
    color: color.ink,
    userSelect: "none",
    cursor: "default",
  },
  toolbar: {
    flexShrink: 0,
    height: 36,
    minHeight: 36,
    paddingBlock: 0,
    paddingInline: size.inset,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "nowrap",
    gap: space.s,
    backgroundColor: color.panel,
  },
  toolbarLeft: {
    flex: "1 1 0",
    minWidth: 0,
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    overflow: "hidden",
  },
  toolbarRight: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
  },
  compactHeaderBtn: {
    height: 24,
    paddingInline: space.m,
    gap: space.xs,
    fontSize: size.small,
  },
  timeScaleBar: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s,
    minHeight: 30,
    paddingInline: size.inset,
    paddingBlock: 3,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: color.panel,
  },
  treeToolbar: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    flexWrap: "nowrap",
    gap: space.xs,
    paddingInline: size.inset,
    paddingBlock: space.s,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  searchWrap: {
    flex: "1 1 0",
    minWidth: 0,
  },
  strip: {
    display: "inline-flex",
    alignItems: "center",
    gap: 2,
    padding: 2,
    borderRadius: radius.control,
    backgroundColor: color.field,
  },
  stripLabel: {
    color: color.muted,
    fontSize: size.small,
    userSelect: "none",
  },
  sourcePrefix: {
    color: color.muted,
  },
  sourceFile: {
    color: color.inkSecondary,
    fontWeight: font.strong,
  },
  presetBtn: {
    height: 20,
    minWidth: 26,
    paddingInline: space.xs,
    borderWidth: 0,
    borderRadius: radius.sm,
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
    },
    color: color.inkSecondary,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
    cursor: "default",
    userSelect: "none",
  },
  presetBtnActive: {
    backgroundColor: {
      default: color.accentSoft,
      ":hover": color.accentSoft,
    },
    color: color.accent,
    fontWeight: font.strong,
  },
  overlayPopup: {
    minWidth: 176,
    padding: space.l,
  },
  overlayList: {
    display: "grid",
    gap: space.xs,
  },
  overlayDivider: {
    height: 1,
    marginBlock: space.xs,
    backgroundColor: color.line,
  },
  body: {
    flex: "1 1 0",
    minHeight: 0,
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr)",
      [WIDE]: "minmax(220px, 1fr) minmax(280px, 1.2fr)",
    },
    gridTemplateRows: { default: "minmax(140px, 1fr) minmax(0, 1.2fr)", [WIDE]: "minmax(0, 1fr)" },
  },
  treePane: {
    display: "flex",
    flexDirection: "column",
    minHeight: 0,
    minWidth: 0,
    overflow: "hidden",
    borderInlineEndWidth: { default: 0, [WIDE]: 1 },
    borderInlineEndStyle: "solid",
    borderInlineEndColor: color.line,
    borderBottomWidth: { default: 1, [WIDE]: 0 },
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  detailPane: {
    minHeight: 0,
    minWidth: 0,
    overflowY: "auto",
    paddingBottom: space.l,
    userSelect: "none",
  },
  section: {
    paddingInline: size.inset,
    paddingBottom: space.m,
    borderTopWidth: { default: 1, ":first-child": 0 },
    borderTopStyle: "solid",
    borderTopColor: color.line,
  },
  sectionHeader: {
    position: "sticky",
    top: 0,
    zIndex: 2,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s,
    minHeight: size.row,
    backgroundColor: color.panel,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
    textTransform: "uppercase",
    scrollMarginTop: size.row,
    userSelect: "none",
  },
  sectionActions: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    textTransform: "none",
    fontWeight: font.regular,
  },
  writebackStatus: {
    paddingBlock: space.xs,
    paddingInline: space.s,
    marginBottom: space.s,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: "solid",
    fontSize: size.small,
    userSelect: "text",
  },
  writebackStatusApplied: {
    borderColor: color.line,
    backgroundColor: color.field,
    color: color.muted,
  },
  writebackStatusRejected: {
    borderColor: color.error,
    backgroundColor: color.errorSoft,
    color: color.error,
  },
  nodeHeader: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.m,
    padding: size.inset,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  nodeTitle: {
    fontWeight: font.strong,
    color: color.ink,
  },
  nodeId: {
    fontFamily: font.code,
    fontSize: size.small,
    color: color.muted,
    userSelect: "text",
    cursor: "text",
  },
  sourceLink: {
    marginInlineStart: "auto",
    maxWidth: "100%",
    height: 22,
    paddingInline: space.s,
    borderWidth: 0,
    borderRadius: radius.sm,
    backgroundColor: {
      default: color.field,
      ":hover": color.hover,
    },
    color: color.accent,
    fontFamily: font.code,
    fontSize: size.small,
    cursor: "default",
    userSelect: "text",
  },
  kvGrid: {
    display: "grid",
    gridTemplateColumns: "92px minmax(0, 1fr)",
    gap: `${space.xs} ${space.m}`,
    alignItems: "center",
  },
  kvLabel: {
    color: color.muted,
    fontSize: size.small,
    userSelect: "none",
  },
  kvValue: {
    minWidth: 0,
    color: color.ink,
    fontSize: size.small,
    userSelect: "text",
    cursor: "text",
  },
  warnText: {
    color: color.warning,
    fontWeight: font.strong,
  },
  overrideGrid: {
    display: "grid",
    gridTemplateColumns: "92px minmax(0, 1fr)",
    gap: `${space.s} ${space.m}`,
    alignItems: "center",
  },
  overrideInput: {
    height: 22,
    fontSize: size.small,
    userSelect: "text",
    cursor: "text",
  },
  listItem: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.m,
    minHeight: 22,
    fontSize: size.small,
  },
  listKey: {
    fontFamily: font.code,
    color: color.ink,
    userSelect: "text",
    cursor: "text",
  },
  listVal: {
    color: color.muted,
    fontFamily: font.code,
    userSelect: "text",
    cursor: "text",
  },
});

function formatSignalValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return String(value);
  }
  if (value === undefined) return "undefined";
  try {
    const json = JSON.stringify(value);
    return json.length > 64 ? `${json.slice(0, 61)}...` : json;
  } catch {
    return String(value);
  }
}

function formatOverridePropValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.join(", ");
  return "";
}

function parseSizeOverride(raw: string): Style["width"] | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (trimmed === "auto") return "auto";
  if (trimmed.endsWith("%")) {
    const pctStr = trimmed.slice(0, -1).trim();
    if (pctStr === "") return undefined;
    const pct = Number(pctStr);
    return Number.isFinite(pct) && pct >= 0 ? (trimmed as `${number}%`) : undefined;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function parseFiniteNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

function parseSpaceOverride(raw: string, theme: Theme): Style["gap"] | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const num = Number(trimmed);
  if (Number.isFinite(num) && num >= 0) return num;
  if (Object.hasOwn(theme.space, trimmed)) {
    return trimmed as keyof Theme["space"];
  }
  return undefined;
}

function parseColorOverride(raw: string, theme: Theme): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (trimmed === "transparent") return "transparent";
  if (trimmed.startsWith("#")) {
    return /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed) ? trimmed : undefined;
  }
  const parts = trimmed.split("/");
  if (parts.length > 2) return undefined;
  const [name = "", percentStr] = parts;
  if (!Object.hasOwn(theme.colors, name)) return undefined;
  if (percentStr !== undefined) {
    if (percentStr === "") return undefined;
    const pct = Number(percentStr);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return undefined;
  }
  return trimmed;
}

const EMPTY_WRITEBACKS: readonly UiStyleWritebackAdapter[] = [];
const EMPTY_EXTENSIONS_STORE = new Store({ uiWritebacks: EMPTY_WRITEBACKS });

function StyleOverridesSection({
  liveNode,
  inspectedNode,
  run,
  extraWritebacks,
  onApplied,
}: {
  readonly liveNode: UiNode;
  readonly inspectedNode: InspectedNode;
  readonly run?: PlayRun;
  readonly extraWritebacks: readonly UiStyleWritebackAdapter[];
  onApplied(): void;
}) {
  const editor = useEditor();
  const registeredWritebacks = useStore(
    editor.extensions ?? (EMPTY_EXTENSIONS_STORE as typeof editor.extensions),
    (state) => state.uiWritebacks ?? EMPTY_WRITEBACKS,
  );
  const debug = liveNode.sources.debug;
  const overrideCode = useMemo(() => formatStyleOverridesAsCode(debug), [debug]);
  const hasOverrides = overrideCode !== null;
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [copied, setCopied] = useState(false);
  const [writingBack, setWritingBack] = useState(false);
  const [writebackStatus, setWritebackStatus] = useState<{
    readonly applied: boolean;
    readonly message: string;
  } | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportedAdapterErrorsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setDrafts({});
    setCopied(false);
    setWritebackStatus(null);
    reportedAdapterErrorsRef.current.clear();
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [liveNode.id]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const writebackTarget = useMemo((): UiStyleWritebackTarget | null => {
    if (!hasOverrides || !debug) return null;
    return {
      nodeId: inspectedNode.id,
      nodeName: inspectedNode.name,
      ...(inspectedNode.debugSource !== undefined && { debugSource: inspectedNode.debugSource }),
      overrides: debug,
      code: overrideCode,
      liveNode,
      inspectedNode,
      ...(run !== undefined && { run }),
    };
  }, [hasOverrides, debug, overrideCode, inspectedNode, liveNode, run]);

  const { writebackAdapter, adapterErrors } = useMemo(() => {
    if (!writebackTarget) {
      return {
        writebackAdapter: null as UiStyleWritebackAdapter | null,
        adapterErrors: [] as { readonly id: string; readonly error: unknown }[],
      };
    }
    const combined =
      extraWritebacks.length > 0
        ? [...registeredWritebacks, ...extraWritebacks]
        : registeredWritebacks;
    const adapterErrors: { readonly id: string; readonly error: unknown }[] = [];
    const writebackAdapter = selectUiWritebackAdapter(
      combined,
      writebackTarget,
      editor,
      (adapter, error) => {
        adapterErrors.push({ id: adapter.id, error });
      },
    );
    return { writebackAdapter, adapterErrors };
  }, [writebackTarget, registeredWritebacks, extraWritebacks, editor]);

  useEffect(() => {
    for (const entry of adapterErrors) {
      const msg = entry.error instanceof Error ? entry.error.message : String(entry.error);
      const key = `${entry.id}\0${msg}`;
      if (reportedAdapterErrorsRef.current.has(key)) continue;
      reportedAdapterErrorsRef.current.add(key);
      editor.report?.(new UserError(`UI writeback adapter "${entry.id}" failed`, msg));
    }
  }, [adapterErrors, editor]);

  const copyAsCode = async () => {
    if (overrideCode === null) return;
    const writeText = globalThis.navigator?.clipboard?.writeText;
    if (typeof writeText !== "function") {
      editor.report?.(new UserError("Clipboard is unavailable", ""));
      return;
    }
    try {
      await writeText.call(globalThis.navigator.clipboard, overrideCode);
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch (error) {
      editor.report?.(error);
    }
  };

  const applyWriteback = async () => {
    if (!writebackAdapter || !writebackTarget || writingBack) return;
    setWritingBack(true);
    setWritebackStatus(null);
    try {
      const result = await dispatchUiWriteback(writebackAdapter, writebackTarget, editor);
      if (!result.applied) {
        const message =
          result.message?.trim() || `${writebackAdapter.title} could not apply overrides`;
        setWritebackStatus({ applied: false, message });
        editor.report?.(new UserError("Style writeback failed", message));
      } else if (result.message?.trim()) {
        setWritebackStatus({ applied: true, message: result.message.trim() });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setWritebackStatus({ applied: false, message });
      editor.report?.(error);
    } finally {
      setWritingBack(false);
    }
  };

  const readField = (key: keyof Style & string): string => {
    if (Object.hasOwn(drafts, key)) return drafts[key] ?? "";
    if (debug && debug[key] !== undefined) return formatOverridePropValue(debug[key]);
    return "";
  };

  const placeholderFor = (key: keyof Style & string): string => {
    const resolvedVal = liveNode.resolved[key];
    return resolvedVal !== undefined ? formatOverridePropValue(resolvedVal) : "unset";
  };

  const applyPatch = (patch: Style) => {
    setDebugStyleOverride(liveNode, patch);
    setWritebackStatus(null);
    onApplied();
  };

  const setTextDraft = (
    key: keyof Style & string,
    raw: string,
    parse: (value: string) => unknown,
  ) => {
    setDrafts((prev) => ({ ...prev, [key]: raw }));
    if (raw.trim() === "") {
      applyPatch({ [key]: undefined } as Style);
      return;
    }
    const parsed = parse(raw);
    if (parsed !== undefined) {
      applyPatch({ [key]: parsed } as Style);
    }
  };

  const displayOverride = debug?.display ?? "__inherit__";

  return (
    <section {...stylex.props(styles.section)} data-ui-overrides="">
      <div {...stylex.props(styles.sectionHeader)}>
        <span>Live Style Overrides</span>
        <div {...stylex.props(styles.sectionActions)}>
          {writebackAdapter && (
            <Button
              look="quiet"
              icon="apply"
              disabled={writingBack}
              data-ui-writeback={writebackAdapter.id}
              onClick={() => void applyWriteback()}
            >
              {writebackAdapter.title}
            </Button>
          )}
          <Button
            look="quiet"
            icon="copy"
            disabled={!hasOverrides}
            data-ui-copy-code=""
            onClick={() => void copyAsCode()}
          >
            {copied ? "Copied" : "Copy as code"}
          </Button>
          <Button
            look="quiet"
            disabled={!hasOverrides}
            data-ui-reset-overrides=""
            onClick={() => {
              clearDebugStyleOverride(liveNode);
              setDrafts({});
              setCopied(false);
              setWritebackStatus(null);
              onApplied();
            }}
          >
            Reset
          </Button>
        </div>
      </div>
      {writebackStatus && (
        <div
          role={writebackStatus.applied ? "status" : "alert"}
          data-ui-writeback-status={writebackStatus.applied ? "applied" : "rejected"}
          {...stylex.props(
            styles.writebackStatus,
            writebackStatus.applied
              ? styles.writebackStatusApplied
              : styles.writebackStatusRejected,
          )}
        >
          {writebackStatus.message}
        </div>
      )}
      <div {...stylex.props(styles.overrideGrid)}>
        <span {...stylex.props(styles.kvLabel)}>opacity</span>
        <TextInput
          label="opacity"
          value={readField("opacity")}
          placeholder={placeholderFor("opacity")}
          style={styles.overrideInput}
          onChange={(val) =>
            setTextDraft("opacity", val, (raw) => {
              const n = parseFiniteNumber(raw);
              return n === undefined ? undefined : Math.max(0, Math.min(1, n));
            })
          }
        />

        <span {...stylex.props(styles.kvLabel)}>width</span>
        <TextInput
          label="width"
          value={readField("width")}
          placeholder={placeholderFor("width")}
          style={styles.overrideInput}
          onChange={(val) => setTextDraft("width", val, parseSizeOverride)}
        />

        <span {...stylex.props(styles.kvLabel)}>height</span>
        <TextInput
          label="height"
          value={readField("height")}
          placeholder={placeholderFor("height")}
          style={styles.overrideInput}
          onChange={(val) => setTextDraft("height", val, parseSizeOverride)}
        />

        <span {...stylex.props(styles.kvLabel)}>background</span>
        <TextInput
          label="background"
          value={readField("background")}
          placeholder={placeholderFor("background")}
          style={styles.overrideInput}
          onChange={(val) =>
            setTextDraft("background", val, (raw) =>
              parseColorOverride(raw, liveNode.theme.current()),
            )
          }
        />

        <span {...stylex.props(styles.kvLabel)}>borderWidth</span>
        <TextInput
          label="borderWidth"
          value={readField("borderWidth")}
          placeholder={placeholderFor("borderWidth")}
          style={styles.overrideInput}
          onChange={(val) =>
            setTextDraft("borderWidth", val, (raw) => {
              const n = parseFiniteNumber(raw);
              return n === undefined ? undefined : Math.max(0, n);
            })
          }
        />

        <span {...stylex.props(styles.kvLabel)}>borderColor</span>
        <TextInput
          label="borderColor"
          value={readField("borderColor")}
          placeholder={placeholderFor("borderColor")}
          style={styles.overrideInput}
          onChange={(val) =>
            setTextDraft("borderColor", val, (raw) =>
              parseColorOverride(raw, liveNode.theme.current()),
            )
          }
        />

        <span {...stylex.props(styles.kvLabel)}>padding</span>
        <TextInput
          label="padding"
          value={readField("padding")}
          placeholder={placeholderFor("padding")}
          style={styles.overrideInput}
          onChange={(val) =>
            setTextDraft("padding", val, (raw) => parseSpaceOverride(raw, liveNode.theme.current()))
          }
        />

        <span {...stylex.props(styles.kvLabel)}>gap</span>
        <TextInput
          label="gap"
          value={readField("gap")}
          placeholder={placeholderFor("gap")}
          style={styles.overrideInput}
          onChange={(val) =>
            setTextDraft("gap", val, (raw) => parseSpaceOverride(raw, liveNode.theme.current()))
          }
        />

        <span {...stylex.props(styles.kvLabel)}>display</span>
        <Select
          label="display"
          value={displayOverride}
          items={[...DISPLAY_OPTIONS]}
          onChange={(next) => {
            applyPatch({
              display: next === "__inherit__" ? undefined : (next as Style["display"]),
            });
          }}
        />
      </div>
    </section>
  );
}

function findInspectedById(node: InspectedNode | null, id: number | null): InspectedNode | null {
  if (!node || id === null) return null;
  if (node.id === id) return node;
  for (let i = 0; i < node.children.length; i++) {
    const hit = findInspectedById(node.children[i]!, id);
    if (hit) return hit;
  }
  return null;
}

export type UiInspectionSource =
  | { readonly kind: "play"; readonly run: PlayRun; readonly ui: Ui }
  | { readonly kind: "preview"; readonly preview: PreviewUiTarget; readonly ui: Ui };

const EMPTY_REV_STORE = new Store({ revision: 0 });
const handledPickSeqByStore = new WeakMap<Store<UiPickState>, number>();

export function ActiveUiInspector({
  source,
  writebackAdapters = EMPTY_WRITEBACKS,
  sourceSwitch,
}: {
  readonly source: UiInspectionSource;
  readonly writebackAdapters?: readonly UiStyleWritebackAdapter[];
  readonly sourceSwitch?: React.ReactNode;
}) {
  const editor = useEditor();
  const playRun = source.kind === "play" ? source.run : undefined;
  const previewTarget = source.kind === "preview" ? source.preview : undefined;
  const { ui } = source;
  const uiPickStore = playRun ? playRun.uiPick : previewTarget!.uiPick;

  const runState = useSettledPlay(playRun ?? null);
  const previewRev = useStore(previewTarget?.revision ?? EMPTY_REV_STORE, (s) => s.revision);
  const pickState = useStore(uiPickStore, (state) => state);
  const [query, setQuery] = useState("");
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<number>>(() => new Set([ui.root.id]));
  const [timeScale, setTimeScale] = useState<number>(() => ui.timeScale.peek());
  const [revision, setRevision] = useState(0);
  const [, setOverlayRevision] = useState(0);
  const [scrollToNode, setScrollToNode] = useState<{
    readonly id: number;
    readonly seq: number;
  } | null>(null);

  const isSourceDisposed = useCallback(
    () => (playRun ? playRun.isDisposed : previewTarget!.isDisposed()),
    [playRun, previewTarget],
  );

  const rootSnapshot = useMemo(() => {
    void revision;
    void runState?.revision;
    void previewRev;
    if (isSourceDisposed() || ui.root.disposed) return null;
    return inspect(ui.root);
  }, [isSourceDisposed, ui, revision, runState?.revision, previewRev]);

  // Expand top-level tree roots on first snapshot; preserve expanded branches across hot-reloads.
  const initializedRef = useRef(false);
  const prevRootRef = useRef<InspectedNode | null>(null);
  useEffect(() => {
    initializedRef.current = false;
    prevRootRef.current = null;
  }, [playRun, previewTarget?.ui, previewTarget?.file]);

  useEffect(() => {
    if (!rootSnapshot) return;
    if (!initializedRef.current) {
      initializedRef.current = true;
      prevRootRef.current = rootSnapshot;
      const initial = new Set<number>([rootSnapshot.id]);
      for (const child of rootSnapshot.children) initial.add(child.id);
      setExpandedIds(initial);
      return;
    }
    const prevRoot = prevRootRef.current;
    prevRootRef.current = rootSnapshot;
    if (!prevRoot || prevRoot === rootSnapshot) return;
    setExpandedIds((prev) => remapExpandedIdsByPath(prevRoot, rootSnapshot, prev) ?? prev);
  }, [rootSnapshot]);

  // Periodic live refresh at ~6 Hz while Play mode is running.
  useEffect(() => {
    setTimeScale(ui.timeScale.peek());
    if (!playRun) return;
    const id = setInterval(() => {
      if (playRun.isDisposed) return;
      const nextScale = ui.timeScale.peek();
      setTimeScale((prev) => (prev === nextScale ? prev : nextScale));
      setRevision((n) => n + 1);
    }, REFRESH_MS);
    return () => clearInterval(id);
  }, [playRun, ui]);

  const selectedNode = useMemo(
    () => findInspectedById(rootSnapshot, pickState.selectedId),
    [rootSnapshot, pickState.selectedId],
  );
  const liveSelectedNode = useMemo(() => {
    void revision;
    void previewRev;
    if (pickState.selectedId === null) return undefined;
    return findUiNodeById(ui.root, pickState.selectedId);
  }, [ui, pickState.selectedId, revision, previewRev]);

  const debug = playRun?.app.tryGet(Debug);
  const uiLayer = debug?.layers.find((layer) => layer.name === "ui");

  const updatePick = useCallback(
    (patch: Partial<UiPickState>, options?: { readonly refreshTree?: boolean }) => {
      const next: UiPickState = { ...uiPickStore.state, ...patch };
      uiPickStore.set(next);
      if (playRun) {
        syncUiDebugTargets(ui, playRun.uiDebug, next);
      } else if (previewTarget?.uiDebug) {
        syncUiDebugTargets(ui, previewTarget.uiDebug, next);
      }
      if (options?.refreshTree) {
        setRevision((n) => n + 1);
      }
    },
    [uiPickStore, playRun, previewTarget, ui],
  );

  // Auto-expand ancestors, scroll picked row into view, and disarm Pick Mode after an external pick.
  const prevPickRef = useRef<{ readonly active: boolean; readonly selectedId: number | null }>({
    active: pickState.active,
    selectedId: pickState.selectedId,
  });
  const treeClickSelectRef = useRef<number | null>(null);
  const scrollSeqRef = useRef(0);

  useEffect(() => {
    const fromTreeClick =
      pickState.selectedId !== null && treeClickSelectRef.current === pickState.selectedId;
    treeClickSelectRef.current = null;

    const prev = prevPickRef.current;
    const handledSeq = handledPickSeqByStore.get(uiPickStore) ?? 0;
    const nextSeq = pickState.pickSeq ?? 0;
    const hasNewPickEvent = nextSeq > handledSeq;
    const selectedChanged =
      pickState.selectedId !== null && pickState.selectedId !== prev.selectedId;
    const externalPick =
      pickState.selectedId !== null && !fromTreeClick && (hasNewPickEvent || selectedChanged);

    if (externalPick && rootSnapshot) {
      if (hasNewPickEvent) {
        handledPickSeqByStore.set(uiPickStore, nextSeq);
      }
      const ancestors = collectAncestorIds(rootSnapshot, pickState.selectedId);
      if (ancestors.length > 0) {
        setExpandedIds((current) => {
          let changed = false;
          const next = new Set(current);
          for (const id of ancestors) {
            if (!next.has(id)) {
              next.add(id);
              changed = true;
            }
          }
          return changed ? next : current;
        });
      }
      scrollSeqRef.current += 1;
      setScrollToNode({ id: pickState.selectedId!, seq: scrollSeqRef.current });
    }

    const shouldDisarm = prev.active && pickState.active && selectedChanged && !fromTreeClick;
    if (shouldDisarm) {
      updatePick({ active: false, hoveredId: null });
    }

    prevPickRef.current = {
      active: shouldDisarm ? false : pickState.active,
      selectedId: pickState.selectedId,
    };
  }, [
    pickState.active,
    pickState.selectedId,
    pickState.pickSeq,
    rootSnapshot,
    uiPickStore,
    updatePick,
  ]);

  const toggleExpand = useCallback((id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const expandAll = useCallback(() => {
    setExpandedIds(collectAllNodeIds(rootSnapshot));
  }, [rootSnapshot]);

  const collapseAll = useCallback(() => {
    setExpandedIds(rootSnapshot ? new Set([rootSnapshot.id]) : new Set());
  }, [rootSnapshot]);

  const handleTreeSelect = useCallback(
    (id: number) => {
      setScrollToNode(null);
      if (id !== uiPickStore.state.selectedId) {
        treeClickSelectRef.current = id;
      }
      updatePick({ selectedId: id });
    },
    [uiPickStore, updatePick],
  );

  const handleTreeHover = useCallback(
    (id: number | null) => {
      updatePick({ hoveredId: id });
    },
    [updatePick],
  );

  const perfWarn =
    selectedNode !== null && (selectedNode.clipMode === "mask" || selectedNode.canvasGroup);

  return (
    <div {...stylex.props(styles.root)} data-ui-inspector="">
      <PanelToolbar label="UI Inspector" style={styles.toolbar}>
        <div {...stylex.props(styles.toolbarLeft)}>{sourceSwitch}</div>
        <div {...stylex.props(styles.toolbarRight)}>
          <Button
            look="quiet"
            icon="select"
            pressed={pickState.active}
            style={styles.compactHeaderBtn}
            data-ui-pick-toggle=""
            onClick={() => updatePick({ active: !pickState.active, hoveredId: null })}
          >
            Pick
          </Button>

          {playRun && (
            <Popover
              label="UI Debug Overlays"
              style={styles.overlayPopup}
              trigger={
                <Button
                  look="quiet"
                  icon="visibility"
                  pressed={Boolean(uiLayer?.enabled)}
                  style={styles.compactHeaderBtn}
                  data-ui-overlays-btn=""
                >
                  Overlays
                  <Icon name="down" size={12} />
                </Button>
              }
            >
              {() => (
                <div {...stylex.props(styles.overlayList)}>
                  {uiLayer && (
                    <>
                      <CheckboxRow
                        label="Show UI Layer"
                        checked={uiLayer.enabled}
                        onChange={(on) => {
                          uiLayer.enabled = on;
                          setOverlayRevision((n) => n + 1);
                        }}
                      />
                      <div {...stylex.props(styles.overlayDivider)} />
                    </>
                  )}
                  {UI_DEBUG_OVERLAY_ITEMS.map((item) => (
                    <CheckboxRow
                      key={item.key}
                      label={item.label}
                      checked={playRun.uiDebug.overlays[item.key]}
                      onChange={(on) => {
                        playRun.uiDebug.setOverlay(item.key as UiDebugOverlay, on);
                        setOverlayRevision((n) => n + 1);
                      }}
                    />
                  ))}
                </div>
              )}
            </Popover>
          )}
        </div>
      </PanelToolbar>

      <div {...stylex.props(styles.timeScaleBar)}>
        <span {...stylex.props(styles.stripLabel)}>ui.timeScale</span>
        <div {...stylex.props(styles.strip)} role="group" aria-label="UI Time Scale">
          {TIME_SCALE_PRESETS.map((preset) => {
            const active = Math.abs(timeScale - preset.value) < 1e-4;
            return (
              <button
                key={preset.label}
                type="button"
                aria-pressed={active}
                data-ui-timescale={preset.value}
                onClick={() => {
                  ui.timeScale.set(preset.value);
                  setTimeScale(ui.timeScale.peek());
                  setRevision((n) => n + 1);
                }}
                {...stylex.props(styles.presetBtn, shared.focus, active && styles.presetBtnActive)}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      </div>

      <div {...stylex.props(styles.body)}>
        <div {...stylex.props(styles.treePane)}>
          <div {...stylex.props(styles.treeToolbar)} data-ui-tree-toolbar="">
            <div {...stylex.props(styles.searchWrap)}>
              <SearchInput
                label="Search UI nodes"
                clearLabel="Clear search"
                placeholder="Filter nodes..."
                value={query}
                onChange={setQuery}
              />
            </div>
            <IconButton
              icon={EXPAND_ALL_ICON}
              label="Expand All"
              tooltip="Expand All"
              data-ui-expand-all=""
              onClick={expandAll}
            />
            <IconButton
              icon={COLLAPSE_ALL_ICON}
              label="Collapse All"
              tooltip="Collapse All"
              data-ui-collapse-all=""
              onClick={collapseAll}
            />
          </div>
          <UiTree
            root={rootSnapshot}
            query={query}
            expandedIds={expandedIds}
            selectedId={pickState.selectedId}
            hoveredId={pickState.hoveredId}
            scrollToNode={scrollToNode}
            onToggleExpand={toggleExpand}
            onSelect={handleTreeSelect}
            onHover={handleTreeHover}
          />
        </div>

        <div {...stylex.props(styles.detailPane)} data-ui-details="">
          {!selectedNode ? (
            <Empty>Select a UI node to inspect</Empty>
          ) : (
            <>
              <div {...stylex.props(styles.nodeHeader)}>
                <span {...stylex.props(styles.nodeTitle)}>{selectedNode.name}</span>
                <span data-selectable="true" {...stylex.props(styles.nodeId)}>
                  #{selectedNode.id}
                </span>
                {selectedNode.debugSource && (
                  <button
                    type="button"
                    data-ui-debug-source=""
                    data-selectable="true"
                    title="Open source location"
                    onClick={() => openCodeLocation(editor, selectedNode.debugSource!)}
                    {...stylex.props(styles.sourceLink, shared.focus, shared.ellipsis)}
                  >
                    {selectedNode.debugSource.file}:{selectedNode.debugSource.line}:
                    {selectedNode.debugSource.column}
                  </button>
                )}
              </div>

              <section {...stylex.props(styles.section)}>
                <div {...stylex.props(styles.sectionHeader)}>
                  <span>Box Model</span>
                </div>
                <BoxModelDiagram boxModel={selectedNode.boxModel} />
              </section>

              <section {...stylex.props(styles.section)}>
                <div {...stylex.props(styles.sectionHeader)}>
                  <span>Node Details</span>
                </div>
                <div {...stylex.props(styles.kvGrid)}>
                  <span {...stylex.props(styles.kvLabel)}>clipMode</span>
                  <span
                    data-selectable="true"
                    data-ui-clip-mode={selectedNode.clipMode}
                    {...stylex.props(styles.kvValue, shared.code, perfWarn && styles.warnText)}
                  >
                    {selectedNode.clipMode}
                    {selectedNode.canvasGroup ? " · canvasGroup" : ""}
                    {perfWarn ? " (offscreen cost)" : ""}
                  </span>

                  <span {...stylex.props(styles.kvLabel)}>focus</span>
                  <span data-selectable="true" {...stylex.props(styles.kvValue, shared.code)}>
                    {`focusable=${String(selectedNode.focusable)} · focused=${String(selectedNode.focused)}`}
                  </span>

                  <span {...stylex.props(styles.kvLabel)}>hit</span>
                  <span data-selectable="true" {...stylex.props(styles.kvValue, shared.code)}>
                    {selectedNode.hit}
                  </span>

                  {selectedNode.role !== undefined && (
                    <>
                      <span {...stylex.props(styles.kvLabel)}>role</span>
                      <span data-selectable="true" {...stylex.props(styles.kvValue, shared.code)}>
                        {selectedNode.role}
                      </span>
                    </>
                  )}

                  {selectedNode.text !== undefined && (
                    <>
                      <span {...stylex.props(styles.kvLabel)}>text</span>
                      <span
                        data-selectable="true"
                        {...stylex.props(styles.kvValue, shared.ellipsis)}
                        title={selectedNode.text}
                      >
                        {selectedNode.text}
                      </span>
                    </>
                  )}
                </div>
              </section>

              {liveSelectedNode && (
                <StyleOverridesSection
                  liveNode={liveSelectedNode}
                  inspectedNode={selectedNode}
                  {...(playRun !== undefined && { run: playRun })}
                  extraWritebacks={writebackAdapters}
                  onApplied={() => {
                    ui.update(0);
                    previewTarget?.bumpRevision();
                    setRevision((n) => n + 1);
                  }}
                />
              )}

              <section {...stylex.props(styles.section)}>
                <div {...stylex.props(styles.sectionHeader)}>
                  <span>Tracks ({selectedNode.tracks.length})</span>
                </div>
                {selectedNode.tracks.length === 0 ? (
                  <span {...stylex.props(shared.muted, shared.small)}>No active tracks</span>
                ) : (
                  selectedNode.tracks.map((track) => (
                    <div key={track.key} {...stylex.props(styles.listItem)}>
                      <span data-selectable="true" {...stylex.props(styles.listKey)}>
                        {track.key} ({track.kind})
                      </span>
                      <span data-selectable="true" {...stylex.props(styles.listVal, shared.number)}>
                        {track.elapsed.toFixed(2)}s / {track.duration.toFixed(2)}s
                      </span>
                    </div>
                  ))
                )}
              </section>

              {selectedNode.vector && (
                <section {...stylex.props(styles.section)}>
                  <div {...stylex.props(styles.sectionHeader)}>
                    <span>Vector ({selectedNode.vector.kind})</span>
                  </div>
                  <div {...stylex.props(styles.listItem)}>
                    <span {...stylex.props(styles.listKey)}>geometryRevision</span>
                    <span {...stylex.props(styles.listVal, shared.number)}>
                      {selectedNode.vector.geometryRevision}
                    </span>
                  </div>
                  <div {...stylex.props(styles.listItem)}>
                    <span {...stylex.props(styles.listKey)}>paintRevision</span>
                    <span {...stylex.props(styles.listVal, shared.number)}>
                      {selectedNode.vector.paintRevision}
                    </span>
                  </div>
                  <div {...stylex.props(styles.listItem)}>
                    <span {...stylex.props(styles.listKey)}>chunks / bytes</span>
                    <span {...stylex.props(styles.listVal, shared.number)}>
                      {selectedNode.vector.chunkCount} / {selectedNode.vector.geometryBytes} B
                    </span>
                  </div>
                </section>
              )}

              {rootSnapshot?.diagnostics && (
                <section {...stylex.props(styles.section)}>
                  <div {...stylex.props(styles.sectionHeader)}>
                    <span>UI Diagnostics</span>
                  </div>
                  <div {...stylex.props(styles.listItem)}>
                    <span {...stylex.props(styles.listKey)}>layouts / textMeasures</span>
                    <span {...stylex.props(styles.listVal, shared.number)}>
                      {rootSnapshot.diagnostics.layouts} / {rootSnapshot.diagnostics.textMeasures}
                    </span>
                  </div>
                  <div {...stylex.props(styles.listItem)}>
                    <span {...stylex.props(styles.listKey)}>vectorRebuilds / geometryBytes</span>
                    <span {...stylex.props(styles.listVal, shared.number)}>
                      {rootSnapshot.diagnostics.vectorRebuilds} /{" "}
                      {rootSnapshot.diagnostics.vectorGeometryBytes} B
                    </span>
                  </div>
                  <div {...stylex.props(styles.listItem)}>
                    <span {...stylex.props(styles.listKey)}>groups / groupBytes</span>
                    <span {...stylex.props(styles.listVal, shared.number)}>
                      {rootSnapshot.diagnostics.groups.length} /{" "}
                      {rootSnapshot.diagnostics.groupBytes} B
                    </span>
                  </div>
                </section>
              )}

              <section {...stylex.props(styles.section)}>
                <div {...stylex.props(styles.sectionHeader)}>
                  <span>Bound Signals ({selectedNode.signals?.length ?? 0})</span>
                </div>
                {!selectedNode.signals || selectedNode.signals.length === 0 ? (
                  <span {...stylex.props(shared.muted, shared.small)}>No bound signals</span>
                ) : (
                  selectedNode.signals.map((sig, index) => (
                    <div key={`${sig.name ?? "anon"}:${index}`} {...stylex.props(styles.listItem)}>
                      <span data-selectable="true" {...stylex.props(styles.listKey)}>
                        {sig.name ?? "(anonymous)"}
                      </span>
                      <span
                        data-selectable="true"
                        {...stylex.props(styles.listVal, shared.ellipsis)}
                      >
                        {formatSignalValue(sig.value)}
                      </span>
                    </div>
                  ))
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const runIds = new WeakMap<PlayRun, number>();
let nextRunId = 1;
function idOfRun(run: PlayRun): number {
  let id = runIds.get(run);
  if (id === undefined) {
    id = nextRunId++;
    runIds.set(run, id);
  }
  return id;
}

const previewIds = new WeakMap<Ui, number>();
let nextPreviewId = 1;
function idOfPreview(preview: PreviewUiTarget): number {
  let id = previewIds.get(preview.ui);
  if (id === undefined) {
    id = nextPreviewId++;
    previewIds.set(preview.ui, id);
  }
  return id;
}

/** Live retained UI tree, box-model, style override, and timeScale inspector for Editor Play mode and UI Preview. */
export function UiInspectorPanel({
  play,
  writebackAdapters = EMPTY_WRITEBACKS,
}: {
  readonly play: PlayService;
  readonly writebackAdapters?: readonly UiStyleWritebackAdapter[];
}) {
  const { run } = useStore(play.state, (state) => state);
  const previewTarget = useStore(activePreviewUiStore, (state) => state.target);
  const inUiMode = useStore(uiPreviewModeStore, (state) => state.active);
  const [preferredSource, setPreferredSource] = useState<"play" | "preview">("play");

  const playUi = run && !run.isDisposed ? run.app.tryGet(UiApi) : undefined;
  const activePreview =
    previewTarget && !previewTarget.isDisposed() && !previewTarget.ui.root.disposed
      ? previewTarget
      : null;

  const hasPlay = Boolean(run && !run.isDisposed);
  const usePreview = activePreview !== null && (!hasPlay || preferredSource === "preview");

  const sourceSwitch =
    hasPlay && playUi && activePreview ? (
      <div {...stylex.props(styles.strip)} role="group" aria-label="Inspection Source">
        <button
          type="button"
          aria-pressed={!usePreview}
          data-ui-source-btn="play"
          onClick={() => setPreferredSource("play")}
          {...stylex.props(styles.presetBtn, shared.focus, !usePreview && styles.presetBtnActive)}
        >
          Play
        </button>
        <button
          type="button"
          aria-pressed={usePreview}
          data-ui-source-btn="preview"
          onClick={() => setPreferredSource("preview")}
          {...stylex.props(styles.presetBtn, shared.focus, usePreview && styles.presetBtnActive)}
        >
          Preview
        </button>
      </div>
    ) : activePreview && !hasPlay ? (
      <span
        {...stylex.props(styles.stripLabel, shared.ellipsis)}
        title={activePreview.file ?? undefined}
        data-ui-preview-source=""
      >
        {activePreview.file ? (
          <>
            <span {...stylex.props(styles.sourcePrefix)}>Preview · </span>
            <span {...stylex.props(styles.sourceFile)}>{activePreview.file.split("/").pop()}</span>
          </>
        ) : (
          "UI Preview"
        )}
      </span>
    ) : undefined;

  if (usePreview && activePreview) {
    return (
      <ActiveUiInspector
        key={`preview:${idOfPreview(activePreview)}`}
        source={{ kind: "preview", preview: activePreview, ui: activePreview.ui }}
        writebackAdapters={writebackAdapters}
        sourceSwitch={sourceSwitch}
      />
    );
  }

  if (!run || run.isDisposed) {
    return (
      <div {...stylex.props(styles.root)} data-ui-inspector-empty="">
        <Empty
          hint={
            inUiMode
              ? "Choose a screen in UI Screens or add export const preview."
              : "Open UI Preview to inspect .tsx screens without Play mode."
          }
        >
          {inUiMode
            ? "Select a Preview Ready screen to inspect"
            : "Start Play mode to inspect live UI"}
        </Empty>
      </div>
    );
  }
  if (!playUi) {
    return (
      <div {...stylex.props(styles.root)} data-ui-inspector-empty="">
        <Empty>Active game has no UiApi</Empty>
      </div>
    );
  }
  return (
    <ActiveUiInspector
      key={`play:${idOfRun(run)}`}
      source={{ kind: "play", run, ui: playUi }}
      writebackAdapters={writebackAdapters}
      sourceSwitch={sourceSwitch}
    />
  );
}
