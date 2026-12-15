import * as stylex from "@stylexjs/stylex";
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
} from "react";

import {
  applyTheme,
  Button,
  FileIcon,
  Icon,
  IconButton,
  Menu,
  MenuChoice,
  NoticeList,
  Picker,
  Popover,
  RowButton,
  ScrollFade,
  shared,
  Toolbar,
  TooltipProvider,
  UsedColors,
  type IconName,
} from "../ui";
import { color, font, motion, radius, size, space } from "../ui/tokens.stylex";
import { isOfKind, withoutEnding } from "./assets/kinds";
import { CodeWorkspace } from "./code/CodeWorkspace";
import { useOptionalCodeBridge } from "./code/context";
import { CodeWorkspaceStore } from "./code/store";
import {
  CommandDialog,
  createCommandDialogStore,
  type CommandDialogStore,
  type FrecencyStore,
} from "./commandDialog";
import { CodeUsagesDialog } from "./codeUsages";
import type { DesktopBridge } from "./desktopBridge";
import { PluginErrorBoundary } from "./errorBoundary";
import { useDocument, useEditor, useExtensions, useSession, useUi, useUnsaved } from "./hooks";
import { focusPanel } from "./layout/actions";
import { DropPreview } from "./layout/dragPanel";
import { LayoutMenu, NameLayout } from "./layout/layoutMenu";
import { AwayPanels, Floats, Region } from "./layout/regions";
import { readSavedLook, writeSavedLook, type Look } from "./look";
import { actionTitle, t } from "./messages";
import { visualTabsMessages as vt } from "./messages/visualTabs";
import { NavigationButtons } from "./navigation/buttons";
import { useOptionalNavigation } from "./navigation/context";
import { bindMouseNavigation } from "./navigation/mouseNav";
import type { PlayService } from "./play/plugin";
import { projectColors } from "./projectColors";
import { ServicesDrawer, useServicesController } from "./ServicesDrawer";
import type { ServicesController } from "./servicesState";
import { createShortcutGuide, ShortcutGuide, type ShortcutGuideStore } from "./shortcutGuide";
import {
  elementOf,
  isMacPlatform,
  matchDesktopCloseShortcut,
  runCodeEditorPassthroughShortcut,
  runShortcut,
  shortcutLabel,
} from "./shortcuts";
import { Store, useStore } from "./store";
import { setUiPreviewWorkspaceActive, uiPreviewModeStore } from "./uiMode";
import { TasksIndicator } from "./tasks/panel";
import { bindServicesTasks } from "./tasks/sources";
import {
  buildDocumentSwitcherModel,
  collectUnsavedSummary,
  performSaveAll,
  VisualDocTabs,
} from "./visualTabs";
import { WindowCaptionButtons } from "./windowCaptionButtons";
import { useWindowChrome } from "./windowChrome";

const DesktopBridgeContext = createContext<DesktopBridge | null>(null);
export const DesktopBridgeProvider = DesktopBridgeContext.Provider;

export function useOptionalDesktopBridge(): DesktopBridge | null {
  return useContext(DesktopBridgeContext);
}

const FALLBACK_CODE_MODE_STORE = new CodeWorkspaceStore();
const FALLBACK_COMMAND_DIALOG_STORE = createCommandDialogStore();
const FALLBACK_SHORTCUT_GUIDE_STORE = createShortcutGuide();

interface ShellState extends Look {
  /** The page still runs older code: the new one has an error, or waits until everything is saved. */
  readonly code: { readonly error: string | null } | null;
}

/** How the editor looks is kept per browser. It is a matter of taste, not of the project. */
export class Shell extends Store<ShellState> {
  constructor() {
    super({ ...readSavedLook(), code: null });
    let look: Look = this.state;
    // Only what the user picks is kept, so a default that is never chosen can still change.
    this.subscribe(() => {
      const { scheme, density, darkFlavor } = this.state;
      if (scheme === look.scheme && density === look.density && darkFlavor === look.darkFlavor) {
        return;
      }
      look = { scheme, density, darkFlavor };
      writeSavedLook(look);
    });
  }
}

const styles = stylex.create({
  app: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    paddingInline: size.gap,
    paddingBottom: size.gap,
  },
  columns: { flexGrow: 1, display: "flex", gap: size.gap, minHeight: 0 },
  rows: {
    flexGrow: 1,
    display: "flex",
    flexDirection: "column",
    gap: size.gap,
    minWidth: 0,
  },
  top: {
    flexShrink: 0,
    display: "grid",
    height: size.bar,
    // Keep center centered on wide screens; below 1200px let left reclaim unused right space.
    gridTemplateColumns: {
      default: "minmax(0, 1fr) auto minmax(max-content, 1fr)",
      "@media (max-width: 1200px)": "minmax(0, 1fr) auto auto",
    },
    columnGap: space.m,
    alignItems: "center",
    // The colour of a running game goes to the edges of the window.
    marginInline: `calc(-1 * ${size.gap})`,
    paddingInline: space.l,
    overflow: "hidden",
    transitionProperty: "background-color",
    transitionDuration: motion.normal,
  },
  running: { backgroundColor: color.runSoft },
  group: {
    display: "flex",
    alignItems: "center",
    height: "100%",
    gap: space.s,
    minWidth: 0,
    overflow: "hidden",
  },
  centerGroup: {
    display: "flex",
    alignItems: "center",
    justifySelf: "center",
    height: "100%",
    gap: space.s,
    flexShrink: 0,
  },
  noDragGroup: {
    display: "inline-flex",
    alignItems: "center",
    height: "100%",
    gap: space.s,
    minWidth: 0,
  },
  rightArea: {
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    justifySelf: "end",
    height: "100%",
    gap: space.l,
    flexShrink: 0,
  },
  rightTools: {
    display: "flex",
    alignItems: "center",
    height: "100%",
    minWidth: 0,
    transitionProperty: "opacity",
    transitionDuration: motion.fast,
  },
  chromeDimmed: {
    opacity: 0.68,
    transitionProperty: "opacity",
    transitionDuration: motion.fast,
  },
  end: { justifyContent: "flex-end" },
  document: {
    maxWidth: 280,
    minWidth: 0,
    flexShrink: 1,
    overflow: "hidden",
    fontWeight: font.strong,
  },
  documentMuted: {
    maxWidth: 160,
    minWidth: 0,
    flexShrink: 2,
    overflow: "hidden",
    fontWeight: font.regular,
    color: color.muted,
    opacity: 0.78,
  },
  documentText: { minWidth: 0 },
  codeContext: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    maxWidth: 240,
    minWidth: 0,
    flexShrink: 1,
    overflow: "hidden",
    height: size.control,
    paddingInline: space.m,
    borderRadius: radius.control,
    backgroundColor: color.field,
    color: color.ink,
    fontSize: size.small,
    fontWeight: font.strong,
  },
  unsavedButton: {
    paddingInline: space.m,
    gap: space.xs,
    cursor: "default",
    userSelect: "none",
  },
  unsaved: { color: color.ink, fontWeight: font.strong, whiteSpace: "nowrap" },
  unsavedPopover: {
    width: 340,
    maxWidth: "85vw",
    maxHeight: "60vh",
    display: "flex",
    flexDirection: "column",
  },
  unsavedScroll: {
    flex: "1 1 auto",
    minHeight: 0,
    overflow: "auto",
  },
  unsavedHead: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.m,
    paddingInline: space.l,
    paddingBlock: space.m,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: color.raised,
  },
  unsavedTitle: { fontWeight: font.strong, color: color.ink },
  unsavedBody: {
    padding: space.s,
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
  },
  unsavedSection: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    paddingInline: space.l,
    paddingBlock: space.xs,
    backgroundColor: color.raised,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
  },
  unsavedRowText: {
    flex: "1 1 0",
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: 1,
  },
  unsavedPath: { color: color.muted, fontSize: size.small },
  unsavedUnfinished: {
    flexShrink: 0,
    paddingInline: space.xs,
    borderRadius: radius.sm,
    backgroundColor: color.warningSoft,
    color: color.warning,
    fontSize: "10px",
    fontWeight: font.strong,
  },
  entryBadge: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    height: 15,
    paddingInline: space.xs,
    borderRadius: radius.sm,
    backgroundColor: color.accentSoft,
    color: color.accent,
    fontSize: "10px",
    fontWeight: font.strong,
    lineHeight: 1,
  },
  dot: {
    flexShrink: 0,
    width: 7,
    height: 7,
    borderRadius: "50%",
    backgroundColor: color.accent,
  },
  inactiveDot: {
    flexShrink: 0,
    width: 6,
    height: 6,
    borderRadius: "50%",
    backgroundColor: color.accent,
  },
  lost: { color: { default: color.error, ":hover": color.error }, whiteSpace: "nowrap" },
  /** Not rounded itself: the corners of the floating panels would be cut twice, with the canvas shining through. */
  middle: {
    flexGrow: 1,
    display: "flex",
    flexDirection: "column",
    minWidth: 0,
    minHeight: 0,
  },
  viewportStage: { flex: "1 1 0", position: "relative", minWidth: 0, minHeight: 0 },
  center: {
    position: "absolute",
    inset: 0,
    borderRadius: radius.panel,
    overflow: "hidden",
  },
  centerWithTabs: {
    borderStartStartRadius: 0,
    borderStartEndRadius: 0,
  },
  documentView: {
    position: "absolute",
    inset: 0,
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    backgroundColor: color.panel,
  },
  documentScroll: { flex: "1 1 0", minHeight: 0, height: "100%", overflow: "auto" },
  covered: { visibility: "hidden" },
  code: {
    flexShrink: 0,
    display: "flex",
    flexDirection: "column",
    maxHeight: "28vh",
    marginBottom: size.gap,
    overflow: "hidden",
    borderRadius: radius.panel,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.lineStrong,
    backgroundColor: color.raised,
  },
  codeScroll: {
    flex: "1 1 auto",
    minHeight: 0,
    display: "flex",
    alignItems: "center",
    gap: space.m,
    paddingInline: space.l,
    paddingBlock: space.s,
    overflow: "auto",
    fontSize: size.small,
  },
  codeText: { whiteSpace: "pre-wrap", userSelect: "text", cursor: "text" },
  warning: { color: color.warning },
  viewSwitch: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    padding: space.xs,
    borderRadius: radius.control,
    backgroundColor: color.field,
    gap: space.xs,
  },
  viewTab: {
    flexShrink: 0,
    whiteSpace: "nowrap",
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    height: "20px",
    paddingInline: space.m,
    borderRadius: radius.control,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: color.muted,
    fontSize: size.small,
    cursor: "default",
    userSelect: "none",
    ":hover": {
      color: color.ink,
    },
  },
  viewTabActive: {
    backgroundColor: color.raised,
    color: color.ink,
    fontWeight: font.strong,
  },
});

export function ActionButton({ id, icon }: { readonly id: string; readonly icon: IconName }) {
  const editor = useEditor();
  const action = useExtensions((state) => state.actions.find((a) => a.id === id));
  const codeBridge = useOptionalCodeBridge();
  // Whatever `blocked` depends on is in one of these.
  useSession((state) => state);
  useUi((state) => state);
  useStore(editor.viewport, (state) => state.tool);
  useStore(editor.unfinished, (state) => state.files);
  useStore(editor.running, (state) => state.resolved);
  useStore(codeBridge?.store ?? FALLBACK_CODE_MODE_STORE, (state) => state);
  if (!action) return null;
  const tooltip =
    action.tooltip === undefined
      ? undefined
      : typeof action.tooltip === "function"
        ? action.tooltip()
        : action.tooltip;
  return (
    <IconButton
      icon={icon}
      label={actionTitle(action)}
      tooltip={tooltip}
      shortcut={action.shortcut && shortcutLabel(action.shortcut)}
      disabled={editor.blocked(action) !== null}
      onClick={() => editor.perform(action)}
    />
  );
}

export function DocumentMenu() {
  const editor = useEditor();
  const file = useUi((state) => state.file);
  const recentFiles = useUi((state) => state.recentFiles);
  const open = useDocument();
  const documents = useSession((state) => state.documents);
  const data = useSession((state) => state.data);
  const sessionStartScene = useSession((state) => state.startScene);
  const fileKinds = useExtensions((state) => state.fileKinds);
  const unsaved = useUnsaved();
  const codeBridge = useOptionalCodeBridge();
  const mode = useStore(codeBridge?.store ?? FALLBACK_CODE_MODE_STORE, (state) => state.mode);
  const inUiMode = useStore(uiPreviewModeStore, (state) => state.active);
  const inCodeMode = codeBridge !== null && mode === "code";
  const isMutedDoc = inCodeMode || inUiMode;
  const startScene = sessionStartScene || editor.project.startScene;
  // The running game may have gone to another scene.
  const shown = open.kind === "ok" && open.live ? open.file : file;

  const model = useMemo(
    () =>
      buildDocumentSwitcherModel({
        files: [...documents.keys(), ...data.keys()],
        fileKinds,
        canOpen: (path) => editor.canOpen(path),
        matchesKind: (kind, path) => isOfKind(kind, path, editor),
        startScene,
        unsaved,
        recentFiles,
      }),
    [documents, data, fileKinds, editor, startScene, unsaved, recentFiles],
  );

  const leafTitle =
    (shown !== null ? model.labelsByPath.get(shown) : undefined) ?? t.app.chooseDocument;
  const fullTitle =
    (shown !== null ? model.fullLabelsByPath.get(shown) : undefined) ?? t.app.chooseDocument;
  const currentIcon = shown !== null ? model.iconsByPath.get(shown) : undefined;
  const isEntryScene = shown !== null && startScene !== "" && shown === startScene;

  return (
    <Popover
      label={t.app.open}
      ownScroll
      trigger={
        <Button
          look="quiet"
          style={isMutedDoc ? styles.documentMuted : styles.document}
          title={
            isMutedDoc
              ? `Current visual document: ${fullTitle} (choose a document to return to visual view)`
              : (shown ?? undefined)
          }
        >
          {shown !== null ? (
            <FileIcon path={shown} fallbackIcon={currentIcon} size={14} />
          ) : (
            currentIcon && <Icon name={currentIcon} />
          )}
          <span {...stylex.props(shared.ellipsis, styles.documentText)}>{leafTitle}</span>
          {isEntryScene && <span {...stylex.props(styles.entryBadge)}>{vt.entryBadge}</span>}
          {shown !== null && unsaved.has(shown) && (
            <span role="img" aria-label={t.app.unsaved} {...stylex.props(styles.dot)} />
          )}
          <Icon name="down" size={12} />
        </Button>
      }
    >
      {(close) => (
        <Picker
          scrollMemoryKey="document-switcher"
          tabs={model.tabs}
          defaultTab={model.defaultTab}
          first={model.first}
          items={model.items}
          placeholder={t.app.chooseDocument}
          empty={t.app.noDocument}
          {...(file !== null && { current: file })}
          onPick={(path) => {
            close();
            setUiPreviewWorkspaceActive(false);
            if (codeBridge && codeBridge.store.state.mode === "code") {
              void codeBridge.handoffCleanManagedTabs();
              codeBridge.store.setMode("visual");
            }
            editor.open(path);
          }}
        />
      )}
    </Popover>
  );
}

function CodeContextLabel() {
  const codeBridge = useOptionalCodeBridge();
  const { mode, activeFile, activeDiff, tabs } = useStore(
    codeBridge?.store ?? FALLBACK_CODE_MODE_STORE,
    (state) => state,
  );
  if (!codeBridge || mode !== "code") return null;
  const activeTab =
    activeFile === null ? null : (tabs.find((tab) => tab.file === activeFile) ?? null);
  const targetFile = activeDiff?.file ?? activeTab?.file ?? null;
  // The empty code view says it already.
  if (targetFile === null) return null;
  const tooltip = activeDiff
    ? `${activeDiff.file} (${activeDiff.originalLabel} ↔ ${activeDiff.modifiedLabel})`
    : activeTab?.file;
  return (
    <div data-code-context="" title={tooltip} {...stylex.props(styles.codeContext)}>
      <FileIcon path={targetFile} size={13} />
      <span {...stylex.props(shared.ellipsis, styles.documentText)}>{targetFile}</span>
      {!activeDiff && activeTab?.dirty && (
        <span role="img" aria-label={t.app.unsaved} {...stylex.props(styles.dot)} />
      )}
    </div>
  );
}

function leafNameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

export function SaveState() {
  const editor = useEditor();
  const connection = useSession((state) => state.connection);
  const visualUnsaved = useUnsaved();
  const unfinished = useStore(editor.unfinished, (state) => state.files);
  const fileKinds = useExtensions((state) => state.fileKinds);
  const codeBridge = useOptionalCodeBridge();
  const nav = useOptionalNavigation();
  const codeTabs = useStore(codeBridge?.store ?? FALLBACK_CODE_MODE_STORE, (state) => state.tabs);
  const conflicts = useSession((state) => state.status.conflicts);
  if (connection !== "open") {
    return (
      <span {...stylex.props(styles.lost)} role="status">
        {connection === "connecting" ? t.app.connecting : t.app[connection]}
      </span>
    );
  }
  const summary = collectUnsavedSummary(visualUnsaved, codeBridge !== null ? codeTabs : []);
  const unsaved = summary.totalCount;

  const jumpToVisual = (path: string) => {
    if (codeBridge && codeBridge.store.state.mode === "code") {
      nav?.captureBeforeNavigation();
      void codeBridge.handoffCleanManagedTabs();
      codeBridge.store.setMode("visual");
    }
    if (editor.canOpen(path)) {
      editor.open(path);
    }
  };

  const jumpToCode = (path: string) => {
    if (!codeBridge) return;
    void codeBridge.openFile(path, { switchMode: true, activate: true });
  };

  return (
    <>
      {unsaved > 0 && (
        <Popover
          label={vt.saveState.popoverLabel}
          ownScroll
          style={styles.unsavedPopover}
          trigger={
            <Button
              look="quiet"
              data-save-state-trigger=""
              style={styles.unsavedButton}
              title={vt.saveState.title(unsaved)}
            >
              <span {...stylex.props(styles.unsaved, shared.number)} role="status">
                {t.app.unsavedFiles(unsaved)}
              </span>
              <Icon name="down" size={12} />
            </Button>
          }
        >
          {(close) => (
            <>
              <div data-save-state-header="" {...stylex.props(styles.unsavedHead)}>
                <span {...stylex.props(styles.unsavedTitle, shared.number)}>
                  {vt.saveState.title(unsaved)}
                </span>
                <Button
                  look="primary"
                  data-save-all-button=""
                  title={`${vt.saveState.saveAll} (${shortcutLabel("Mod+Alt+S")})`}
                  onClick={() => {
                    close();
                    void editor.attempt(performSaveAll(editor, codeBridge));
                  }}
                >
                  {vt.saveState.saveAll}
                </Button>
              </div>
              <ScrollFade style={styles.unsavedScroll}>
                <div {...stylex.props(styles.unsavedBody)}>
                  {summary.visualFiles.length > 0 && (
                    <>
                      <div {...stylex.props(styles.unsavedSection)}>
                        {vt.saveState.visualSection}
                      </div>
                      {summary.visualFiles.map((file) => {
                        const kind = fileKinds.find((k) => isOfKind(k, file, editor));
                        const label = kind ? withoutEnding(kind, file) : file;
                        const isUnfinished = unfinished.has(file);
                        return (
                          <RowButton
                            key={`visual:${file}`}
                            title={file}
                            onPress={() => {
                              close();
                              jumpToVisual(file);
                            }}
                          >
                            <FileIcon path={file} fallbackIcon={kind?.icon} size={14} />
                            <div {...stylex.props(styles.unsavedRowText)}>
                              <span {...stylex.props(shared.ellipsis)}>{leafNameOf(label)}</span>
                              <span {...stylex.props(shared.ellipsis, styles.unsavedPath)}>
                                {file}
                              </span>
                            </div>
                            {isUnfinished && (
                              <span {...stylex.props(styles.unsavedUnfinished)}>
                                {vt.saveState.unfinished}
                              </span>
                            )}
                          </RowButton>
                        );
                      })}
                    </>
                  )}
                  {summary.codeTabs.length > 0 && (
                    <>
                      <div {...stylex.props(styles.unsavedSection)}>{vt.saveState.codeSection}</div>
                      {summary.codeTabs.map((tab) => (
                        <RowButton
                          key={`code:${tab.file}`}
                          title={tab.file}
                          onPress={() => {
                            close();
                            jumpToCode(tab.file);
                          }}
                        >
                          <FileIcon path={tab.file} size={14} />
                          <div {...stylex.props(styles.unsavedRowText)}>
                            <span {...stylex.props(shared.ellipsis)}>{leafNameOf(tab.file)}</span>
                            <span {...stylex.props(shared.ellipsis, styles.unsavedPath)}>
                              {tab.file}
                            </span>
                          </div>
                        </RowButton>
                      ))}
                    </>
                  )}
                </div>
              </ScrollFade>
            </>
          )}
        </Popover>
      )}
      {conflicts.length > 0 && (
        <Button
          look="quiet"
          icon="problem"
          style={styles.lost}
          onClick={() => editor.showPanel("problems")}
        >
          {conflicts.every(({ reason }) => reason === "invalid")
            ? t.problems.invalid
            : t.app.conflict}
        </Button>
      )}
    </>
  );
}

export function AppearanceMenu({ shell }: { readonly shell: Shell }) {
  const { scheme, density, darkFlavor } = useStore(shell, (state) => state);
  const { title: schemes, ...schemeNames } = t.app.scheme;
  const { title: darkFlavors, ...darkFlavorNames } = t.app.darkFlavor;
  const { title: densities, ...densityNames } = t.app.density;
  return (
    <Menu trigger={<IconButton icon="theme" label={t.app.appearance} />}>
      <MenuChoice
        title={schemes}
        value={scheme}
        items={(["system", "light", "dark"] as const).map((value) => ({
          value,
          title: schemeNames[value],
        }))}
        onChange={(next) => shell.set({ scheme: next })}
      />
      <MenuChoice
        title={darkFlavors}
        value={darkFlavor}
        disabled={scheme === "light"}
        items={(["mocha", "macchiato", "frappe"] as const).map((value) => ({
          value,
          title: darkFlavorNames[value],
        }))}
        onChange={(next) => shell.set({ darkFlavor: next })}
      />
      <MenuChoice
        title={densities}
        value={density}
        items={(["compact", "roomy"] as const).map((value) => ({
          value,
          title: densityNames[value],
        }))}
        onChange={(next) => shell.set({ density: next })}
      />
    </Menu>
  );
}

export function ViewModeSwitch({ noDrag = false }: { readonly noDrag?: boolean }) {
  const bridge = useOptionalCodeBridge();
  const nav = useOptionalNavigation();
  const visualUnsaved = useUnsaved();
  const hasUiMode = useExtensions((s) =>
    s.panels.some((p) => p.id === "uiPreview" && p.area === "center"),
  );
  const uiModeActive = useStore(uiPreviewModeStore, (s) => s.active);
  const mode = useStore(bridge?.store ?? FALLBACK_CODE_MODE_STORE, (s) => s.mode);
  const hasDirtyCode = useStore(bridge?.store ?? FALLBACK_CODE_MODE_STORE, (s) =>
    s.tabs.some((tab) => tab.dirty),
  );
  if (!bridge) return null;
  const isCode = mode === "code";
  const isUi = !isCode && hasUiMode && uiModeActive;
  const isScene = !isCode && !isUi;
  const hasVisualUnsaved = visualUnsaved.size > 0;
  const showVisualDot = isCode && hasVisualUnsaved;
  const showCodeDot = !isCode && hasDirtyCode;
  const switchTo = (next: "scene" | "ui" | "code") => {
    if (next === "scene") {
      setUiPreviewWorkspaceActive(false);
      if (mode !== "code") return;
      if (nav) {
        nav.recordModeSwitch("visual");
        return;
      }
      void bridge.handoffCleanManagedTabs();
      bridge.store.setMode("visual");
      return;
    }
    if (next === "ui") {
      setUiPreviewWorkspaceActive(true);
      if (mode === "code") {
        if (nav) {
          nav.recordModeSwitch("visual");
          return;
        }
        void bridge.handoffCleanManagedTabs();
        bridge.store.setMode("visual");
      }
      return;
    }
    if (mode === "code") return;
    setUiPreviewWorkspaceActive(false);
    if (nav) {
      nav.recordModeSwitch("code");
      return;
    }
    bridge.enterCodeMode();
  };
  return (
    <div
      role="tablist"
      aria-label={t.app.toggleCodeView}
      title={`${t.app.toggleCodeView} (${shortcutLabel("Mod+Shift+E")})`}
      data-window-no-drag={noDrag ? "" : undefined}
      {...stylex.props(styles.viewSwitch)}
    >
      <button
        type="button"
        role="tab"
        data-view-mode-tab="scene"
        aria-selected={isScene}
        title={showVisualDot ? vt.viewMode.visualDirtyHint : undefined}
        onClick={() => switchTo("scene")}
        {...stylex.props(styles.viewTab, isScene && styles.viewTabActive)}
      >
        <Icon name="scene" size={12} />
        <span>{t.app.viewScene}</span>
        {showVisualDot && (
          <span
            role="img"
            aria-label={vt.viewMode.visualDirtyHint}
            data-inactive-dirty="visual"
            {...stylex.props(styles.inactiveDot)}
          />
        )}
      </button>
      {hasUiMode && (
        <button
          type="button"
          role="tab"
          data-view-mode-tab="ui"
          aria-selected={isUi}
          onClick={() => switchTo("ui")}
          {...stylex.props(styles.viewTab, isUi && styles.viewTabActive)}
        >
          <Icon name="window" size={12} />
          <span>{t.app.viewUi}</span>
        </button>
      )}
      <button
        type="button"
        role="tab"
        data-view-mode-tab="code"
        aria-selected={isCode}
        title={showCodeDot ? vt.viewMode.codeDirtyHint : undefined}
        onClick={() => switchTo("code")}
        {...stylex.props(styles.viewTab, isCode && styles.viewTabActive)}
      >
        <Icon name="code" size={12} />
        <span>{t.app.viewCode}</span>
        {showCodeDot && (
          <span
            role="img"
            aria-label={vt.viewMode.codeDirtyHint}
            data-inactive-dirty="code"
            {...stylex.props(styles.inactiveDot)}
          />
        )}
      </button>
    </div>
  );
}

function ServicesButton({ controller }: { readonly controller: ServicesController }) {
  const editor = useEditor();
  const open = useStore(controller.store, (s) => s.current.open);
  if ((editor.project.services?.length ?? 0) === 0) return null;
  return (
    <IconButton
      icon="services"
      label={t.services.title}
      pressed={open}
      onClick={() => (open ? controller.close() : void controller.open())}
    />
  );
}

export function TopBar({
  shell,
  running,
  services,
}: {
  readonly shell: Shell;
  readonly running: boolean;
  readonly services: ServicesController;
}) {
  const controls = useExtensions((state) => state.panels.filter((p) => p.area === "top").at(0));
  const chrome = useWindowChrome();
  const isCustomDragChrome =
    chrome.desktop && chrome.titleBarStyle === "hiddenInset" && !chrome.fullScreen;
  const isChromeDimmed = chrome.desktop && !chrome.focused;
  const headerInlineStyle =
    chrome.trafficLightInsetLeft > 0 || chrome.windowControls === "custom-right"
      ? {
          ...(chrome.trafficLightInsetLeft > 0 && {
            paddingLeft: `${chrome.trafficLightInsetLeft}px`,
          }),
          ...(chrome.windowControls === "custom-right" && { paddingRight: 0 }),
        }
      : undefined;

  return (
    <header
      data-window-drag={isCustomDragChrome ? "" : undefined}
      style={headerInlineStyle}
      {...stylex.props(styles.top, running && styles.running)}
    >
      <div {...stylex.props(styles.group, isChromeDimmed && styles.chromeDimmed)}>
        <NavigationButtons />
        <ViewModeSwitch noDrag={isCustomDragChrome} />
        <CodeContextLabel />
        <div
          data-window-no-drag={isCustomDragChrome ? "" : undefined}
          {...stylex.props(styles.noDragGroup)}
        >
          <DocumentMenu />
          <ActionButton id="save" icon="save" />
          <SaveState />
        </div>
      </div>
      <div
        data-window-no-drag={isCustomDragChrome && controls ? "" : undefined}
        {...stylex.props(styles.centerGroup, isChromeDimmed && styles.chromeDimmed)}
      >
        {controls && (
          <PluginErrorBoundary compact label={controls.title} resetKey={controls.id}>
            <controls.render />
          </PluginErrorBoundary>
        )}
      </div>
      <div {...stylex.props(styles.rightArea)}>
        <div
          data-window-no-drag={isCustomDragChrome ? "" : undefined}
          {...stylex.props(styles.rightTools, isChromeDimmed && styles.chromeDimmed)}
        >
          <Toolbar label={t.app.edit} style={styles.end}>
            <ActionButton id="undo" icon="undo" />
            <ActionButton id="redo" icon="redo" />
            <ActionButton id="palette" icon="search" />
            <TasksIndicator />
            <ServicesButton controller={services} />
            <LayoutMenu />
            <AppearanceMenu shell={shell} />
          </Toolbar>
        </div>
        <WindowCaptionButtons />
      </div>
    </header>
  );
}

function CodeState({ shell }: { readonly shell: Shell }) {
  const editor = useEditor();
  const code = useStore(shell, (state) => state.code);
  const pendingReload = useStore(editor.pendingReload, (state) => state.pending);
  const contentState = useStore(editor.contentState, (state) => state);
  const contentError = contentState.status === "error" ? contentState.error : null;
  if (code === null && !pendingReload && contentError === null) return null;
  return (
    <div {...stylex.props(styles.code)} role="alert">
      {code !== null && (
        <ScrollFade style={styles.codeScroll}>
          <Icon name="problem" style={styles.warning} />
          {code.error === null ? (
            t.app.codeWaits
          ) : (
            <pre {...stylex.props(shared.code, styles.codeText)}>{code.error}</pre>
          )}
        </ScrollFade>
      )}
      {pendingReload && (
        <div {...stylex.props(styles.codeScroll)}>
          <Icon name="problem" style={styles.warning} />
          <span>Project updated; will refresh after committing or cancelling the current edit</span>
          <Button look="quiet" onClick={() => editor.reloadNow()}>
            Refresh now
          </Button>
        </div>
      )}
      {contentError !== null && (
        <div {...stylex.props(styles.codeScroll)}>
          <Icon name="problem" style={styles.warning} />
          <span
            {...stylex.props(styles.codeText)}
          >{`Content snapshot sync failed: ${contentError}`}</span>
          <Button look="quiet" onClick={() => void editor.refreshContentState()}>
            Retry
          </Button>
        </div>
      )}
    </div>
  );
}

/** Renders all registered `area: "subtop"` plugin panels behind per-panel error boundaries. */
export function SubtopPanels() {
  const allPanels = useExtensions((state) => state.panels);
  const subtopPanels = useMemo(
    () => allPanels.filter((panel) => panel.area === "subtop"),
    [allPanels],
  );
  return (
    <>
      {subtopPanels.map((panel) => (
        <PluginErrorBoundary key={panel.id} label={panel.title} resetKey={panel.id}>
          <panel.render />
        </PluginErrorBoundary>
      ))}
    </>
  );
}

function isLeftPanelActive(
  state: {
    readonly floats: { readonly left?: string | undefined };
    readonly regions: {
      readonly left: { readonly groups: readonly { readonly shown: string }[] };
    };
  },
  id: string,
): boolean {
  return state.floats.left === id || state.regions.left.groups.some((group) => group.shown === id);
}

function isRightPanelActive(
  state: {
    readonly floats: { readonly right?: string | undefined };
    readonly regions: {
      readonly right: { readonly groups: readonly { readonly shown: string }[] };
    };
  },
  id: string,
): boolean {
  return (
    state.floats.right === id || state.regions.right.groups.some((group) => group.shown === id)
  );
}

export function syncLeftSidebarForViewMode(
  workspace: {
    readonly state: {
      readonly floats: { readonly left?: string | undefined };
      readonly regions: {
        readonly left: { readonly groups: readonly { readonly shown: string }[] };
      };
    };
    show(id: string): void;
  },
  inCodeMode: boolean,
  autoSwitchedFilesRef: { current: boolean },
): void {
  if (inCodeMode) {
    if (
      isLeftPanelActive(workspace.state, "entities") ||
      isLeftPanelActive(workspace.state, "uiFiles")
    ) {
      autoSwitchedFilesRef.current = true;
      workspace.show("files");
    }
  } else if (autoSwitchedFilesRef.current) {
    autoSwitchedFilesRef.current = false;
    if (isLeftPanelActive(workspace.state, "files")) {
      workspace.show("entities");
    }
  }
}

export function App({
  shell,
  commandDialog = FALLBACK_COMMAND_DIALOG_STORE,
  frecency,
  play = null,
  shortcutGuide = FALLBACK_SHORTCUT_GUIDE_STORE,
  naming,
  desktopBridge = null,
}: {
  readonly shell: Shell;
  readonly commandDialog?: CommandDialogStore;
  readonly frecency?: FrecencyStore;
  readonly play?: PlayService | null;
  readonly shortcutGuide?: ShortcutGuideStore;
  readonly naming: Store<{ readonly open: boolean }>;
  readonly desktopBridge?: DesktopBridge | null;
}) {
  const editor = useEditor();
  const { workspace } = editor;
  const { scheme, density, darkFlavor } = useStore(shell, (state) => state);
  const chrome = useWindowChrome();
  const file = useUi((state) => state.file);
  const openTabsCount = useUi((state) => state.openTabs.length);
  const kinds = useExtensions((state) => state.fileKinds);
  useExtensions((state) => state.documentInspectors);
  // Subscribe to atomic `contentState` so retrying a failed initial load immediately re-evaluates `FileKind.matches`.
  useStore(editor.contentState, (state) => state);
  const matchedKind =
    file === null ? undefined : kinds.find((kind) => isOfKind(kind, file, editor));
  const customViewInspector = file === null ? undefined : editor.viewInspectorFor?.(file);
  const View = customViewInspector ? undefined : matchedKind?.view;
  const hasCustomOrKindView = Boolean(customViewInspector || View);
  const center = useExtensions((state) =>
    state.panels.find((panel) => panel.area === "center" && panel.id !== "uiPreview"),
  );
  const uiCenter = useExtensions((state) =>
    state.panels.find((panel) => panel.area === "center" && panel.id === "uiPreview"),
  );
  const running = useStore(editor.running, (state) => state.resolved !== null);
  const away = useStore(workspace, (state) => state.away);
  const codeBridge = useOptionalCodeBridge();
  const nav = useOptionalNavigation();
  const viewMode = useStore(codeBridge?.store ?? FALLBACK_CODE_MODE_STORE, (state) => state.mode);
  const uiModeActive = useStore(uiPreviewModeStore, (state) => state.active);
  const inCodeMode = codeBridge !== null && viewMode === "code";
  const inUiMode = !inCodeMode && uiModeActive && Boolean(uiCenter);
  const [codeActivated, setCodeActivated] = useState(inCodeMode);
  if (inCodeMode && !codeActivated) {
    setCodeActivated(true);
  }
  const [uiActivated, setUiActivated] = useState(inUiMode);
  if (inUiMode && !uiActivated) {
    setUiActivated(true);
  }
  const autoSwitchedFilesRef = useRef(false);
  const autoSwitchedUiPanelsRef = useRef(false);
  useEffect(() => {
    syncLeftSidebarForViewMode(workspace, inCodeMode, autoSwitchedFilesRef);
  }, [inCodeMode, workspace]);
  useEffect(() => {
    const panels = editor.extensions.state.panels;
    const hasUiFiles = panels.some((p) => p.id === "uiFiles");
    const hasUiInspector = panels.some((p) => p.id === "uiInspector");
    if (inUiMode) {
      autoSwitchedUiPanelsRef.current = true;
      workspace.look();
      if (hasUiFiles && !isLeftPanelActive(workspace.state, "uiFiles")) {
        workspace.show("uiFiles");
      }
      if (hasUiInspector && !isRightPanelActive(workspace.state, "uiInspector")) {
        workspace.show("uiInspector");
      }
    } else if (autoSwitchedUiPanelsRef.current && !inCodeMode) {
      autoSwitchedUiPanelsRef.current = false;
      workspace.look();
      if (
        isLeftPanelActive(workspace.state, "uiFiles") &&
        panels.some((p) => p.id === "entities")
      ) {
        workspace.show("entities");
      }
      if (
        !running &&
        isRightPanelActive(workspace.state, "uiInspector") &&
        panels.some((p) => p.id === "components")
      ) {
        workspace.show("components");
      }
    }
  }, [inUiMode, inCodeMode, running, editor.extensions, workspace]);
  const hasVisualTabs = !inCodeMode && !inUiMode && openTabsCount > 0;

  useEffect(() => {
    applyTheme(scheme, density, document, darkFlavor);
    for (const page of away.values()) applyTheme(scheme, density, page.document, darkFlavor);
  }, [scheme, density, darkFlavor, away]);

  useEffect(() => {
    document.documentElement.dataset.windowControls = chrome.windowControls;
    document.documentElement.dataset.windowFocused = String(chrome.focused);
  }, [chrome.windowControls, chrome.focused]);
  const listen = useCallback(
    (page: Document) => {
      const captureKeyDown = (event: KeyboardEvent) => {
        if (desktopBridge?.isDesktop) {
          const command = matchDesktopCloseShortcut(event);
          if (command !== null) {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat && !isMacPlatform()) {
              desktopBridge.handleKeyboardCloseIntent(command);
            }
            return;
          }
        }
        const passthroughAction = runCodeEditorPassthroughShortcut(
          event,
          editor,
          codeBridge?.store.state.mode ?? "visual",
        );
        if (passthroughAction) editor.perform(passthroughAction);
      };
      const keyDown = (event: KeyboardEvent) => {
        // Games listen on the window and keep keys such as Tab and the arrows from the page.
        if (!elementOf(event.target)?.closest("[data-game]")) event.stopPropagation();
        const action = runShortcut(event, editor, codeBridge?.store.state.mode ?? "visual");
        if (action) editor.perform(action);
      };
      // The browser's own menu (back, reload, inspect) has no place in the editor; it stays for typing and copying.
      const contextMenu = (event: MouseEvent) => {
        const typing = elementOf(event.target)?.closest("input, textarea, [contenteditable]");
        if (!typing && page.getSelection()?.isCollapsed !== false) event.preventDefault();
      };
      const unbindMouseNav = nav
        ? bindMouseNavigation(page, {
            back: () => void nav.back(),
            forward: () => void nav.forward(),
            isBlocked: () =>
              page.querySelector("[aria-modal=true][data-open]") !== null ||
              document.querySelector("[aria-modal=true][data-open]") !== null,
          })
        : undefined;
      page.addEventListener("keydown", captureKeyDown, { capture: true });
      page.addEventListener("keydown", keyDown);
      page.addEventListener("contextmenu", contextMenu);
      return () => {
        unbindMouseNav?.();
        page.removeEventListener("keydown", captureKeyDown, { capture: true });
        page.removeEventListener("keydown", keyDown);
        page.removeEventListener("contextmenu", contextMenu);
      };
    },
    [editor, codeBridge, desktopBridge, nav],
  );
  useEffect(() => listen(document), [listen]);

  const usedColors = useMemo(() => () => projectColors(editor.connection.state), [editor]);
  const servicesController = useServicesController();
  const hasServices = (editor.project.services?.length ?? 0) > 0;
  useEffect(() => {
    if (!hasServices) return;
    return bindServicesTasks(editor.tasks, servicesController);
  }, [editor, hasServices, servicesController]);

  return (
    <DesktopBridgeProvider value={desktopBridge}>
      <TooltipProvider>
        <UsedColors value={usedColors}>
          <div {...stylex.props(styles.app)}>
            <TopBar shell={shell} running={running} services={servicesController} />
            <SubtopPanels />
            <CodeState shell={shell} />
            <div {...stylex.props(styles.columns)}>
              <div {...stylex.props(styles.rows)}>
                <div {...stylex.props(styles.columns)}>
                  <Region workspace={workspace} side="left" />
                  <div {...stylex.props(styles.middle)}>
                    {!inCodeMode && !inUiMode && <VisualDocTabs />}
                    <div {...stylex.props(styles.viewportStage)}>
                      <main
                        data-canvas
                        data-region="center"
                        tabIndex={-1}
                        {...stylex.props(
                          styles.center,
                          hasVisualTabs && styles.centerWithTabs,
                          shared.focus,
                        )}
                      >
                        {/* Stays below another view, because starting it again takes a moment. */}
                        <div
                          {...stylex.props(
                            (hasCustomOrKindView || inCodeMode || inUiMode) && styles.covered,
                          )}
                        >
                          {center && (
                            <PluginErrorBoundary label={center.title} resetKey={center.id}>
                              <center.render />
                            </PluginErrorBoundary>
                          )}
                        </div>
                        {!inCodeMode && !inUiMode && hasCustomOrKindView && file !== null && (
                          <div {...stylex.props(styles.documentView)}>
                            <ScrollFade style={styles.documentScroll}>
                              {customViewInspector ? (
                                <PluginErrorBoundary
                                  label={customViewInspector.title ?? customViewInspector.id}
                                  resetKey={`${customViewInspector.id}\0${file}`}
                                >
                                  <customViewInspector.render
                                    key={file}
                                    file={file}
                                    isFolder={false}
                                    kind={matchedKind}
                                    mode="view"
                                  />
                                </PluginErrorBoundary>
                              ) : (
                                View && (
                                  <PluginErrorBoundary
                                    label={matchedKind?.title ?? file}
                                    resetKey={file}
                                  >
                                    <View key={file} file={file} />
                                  </PluginErrorBoundary>
                                )
                              )}
                            </ScrollFade>
                          </div>
                        )}
                        {uiActivated && uiCenter && (
                          <PluginErrorBoundary label={uiCenter.title} resetKey={uiCenter.id}>
                            {createElement(
                              uiCenter.render as unknown as ComponentType<{
                                readonly hidden?: boolean;
                              }>,
                              { hidden: !inUiMode },
                            )}
                          </PluginErrorBoundary>
                        )}
                        {codeActivated && codeBridge !== null && (
                          <CodeWorkspace
                            scheme={scheme}
                            darkFlavor={darkFlavor}
                            hidden={!inCodeMode}
                          />
                        )}
                      </main>
                      <Floats workspace={workspace} />
                    </div>
                  </div>
                </div>
                <Region workspace={workspace} side="bottom" />
              </div>
              <Region workspace={workspace} side="right" />
            </div>
            <DropPreview workspace={workspace} />
            <AwayPanels workspace={workspace} onPage={listen} />
            <CommandDialog
              store={commandDialog}
              {...(frecency ? { frecency } : {})}
              shell={shell}
              play={play}
              services={servicesController}
              desktopBridge={desktopBridge}
            />
            <ShortcutGuide guide={shortcutGuide} />
            <NameLayout naming={naming} />
            <CodeUsagesDialog />
            <NoticeList
              notices={editor.notices}
              label={t.app.notices}
              closeLabel={t.app.close}
              labels={t.notices}
              onOpenConsole={() => {
                editor.showPanel("console");
                focusPanel(editor.workspace, "console");
              }}
            />
            {hasServices && <ServicesDrawer controller={servicesController} />}
          </div>
        </UsedColors>
      </TooltipProvider>
    </DesktopBridgeProvider>
  );
}
