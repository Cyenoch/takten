import type { ContentTarget } from "@takten/commands";
import * as stylex from "@stylexjs/stylex";
import type { UnknownCodeReason } from "@takten/tools-host/lsp";

import { Badge, Dialog, Empty, FileIcon, Icon, IconButton, RowButton, shared } from "../ui";
import { color, font, radius, size, space } from "../ui/tokens.stylex";
import { placeOf } from "./changes";
import { openCodeLocation } from "./codeIntel";
import { useContentReferences, type CoverageStatus } from "./contentState";
import { CoveragePopover, coverageStatusText } from "./coveragePopover";
import type { EditorService } from "./editor";
import { useEditor } from "./hooks";
import { t } from "./messages";
import { panelsUxText } from "./messages/panelsUx";
import { revealFocusedUnderSticky } from "./panels/problems";
import { useStore } from "./store";
import { dispatchUsages, showComponentUsages, usagesStore, type UsagesState } from "./usagesModel";

export { reduceUsagesState, type UsagesEvent, type UsagesState } from "./usagesModel";
export { dispatchUsages, showComponentUsages, usagesStore };

const styles = stylex.create({
  box: { display: "flex", flexDirection: "column", minHeight: 0, maxHeight: "inherit" },
  head: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.m,
    minHeight: 40,
    paddingInline: space.xl,
    paddingBlock: space.l,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    fontWeight: font.strong,
  },
  banner: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.m,
    marginInline: space.xl,
    marginTop: space.m,
    marginBottom: space.m,
    paddingInline: space.l,
    paddingBlock: space.s,
    borderRadius: radius.control,
    backgroundColor: color.warningSoft,
    color: color.warning,
    fontSize: size.small,
  },
  errorBanner: {
    flexShrink: 0,
    marginInline: space.xl,
    marginTop: space.m,
    marginBottom: space.m,
    paddingInline: space.l,
    paddingBlock: space.m,
    borderRadius: radius.control,
    backgroundColor: color.errorSoft,
    color: color.error,
    fontSize: size.small,
  },
  section: {
    position: "sticky",
    top: 0,
    zIndex: 2,
    display: "flex",
    alignItems: "center",
    gap: space.m,
    backgroundColor: color.raised,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    paddingInline: space.l,
    paddingBlock: space.s,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
  },
  list: {
    flex: "1 1 auto",
    minHeight: 0,
    overflowY: "auto",
    scrollPaddingTop: `calc(${size.row} + 2px)`,
    paddingInline: space.s,
    paddingBottom: space.l,
  },
  rowWrap: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
  },
  rowItem: {},
  preview: {
    color: color.muted,
    fontFamily: font.code,
    fontSize: size.small,
  },
  badge: {
    flexShrink: 0,
    fontSize: size.small,
    color: color.warning,
  },
  place: { flexShrink: 0, fontWeight: font.strong },
});

function groupByFile<T extends { readonly file: string }>(
  items: readonly T[],
): ReadonlyArray<readonly [string, readonly T[]]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const bucket = groups.get(item.file);
    if (bucket) bucket.push(item);
    else groups.set(item.file, [item]);
  }
  return [...groups.entries()];
}

function CoverageBanner({
  coverage,
  reasons,
  onNavigate,
}: {
  readonly coverage: CoverageStatus;
  readonly reasons: readonly UnknownCodeReason[];
  readonly onNavigate: () => void;
}) {
  if (coverage === "complete") return null;
  return (
    <div {...stylex.props(styles.banner)}>
      <span {...stylex.props(shared.grow, shared.ellipsis)}>
        {`Incomplete reference coverage (${coverageStatusText(coverage, "en")})`}
      </span>
      {reasons.length > 0 && (
        <CoveragePopover
          coverage={coverage}
          reasons={reasons}
          label="Unanalyzed code details"
          locale="en"
          onNavigate={onNavigate}
        />
      )}
    </div>
  );
}

function ColumnUsagesBody({
  editor,
  table,
  column,
  onClose,
}: {
  readonly editor: EditorService;
  readonly table: string;
  readonly column: string;
  readonly onClose: () => void;
}) {
  const refs = useContentReferences();
  const usage = refs.getColumn(table, column);
  const unknownReasons = refs.unknownReasons.filter(
    (r) =>
      r.scope === "all" ||
      (r.scope === "table-columns" && (r.table === undefined || r.table === table)),
  );
  const fileGroups = groupByFile(usage.codeSites);
  return (
    <>
      <CoverageBanner coverage={usage.coverage} reasons={unknownReasons} onNavigate={onClose} />
      {usage.totalCount === 0 ? (
        <Empty>{"No code usages found for this column in the project"}</Empty>
      ) : (
        <div
          {...stylex.props(styles.list)}
          onFocusCapture={(event) => revealFocusedUnderSticky(event.currentTarget, event.target)}
        >
          {fileGroups.map(([file, sites]) => (
            <section key={file}>
              <div data-sticky-header="true" {...stylex.props(styles.section)}>
                <FileIcon path={file} size={14} />
                <span {...stylex.props(shared.grow, shared.ellipsis)}>{file}</span>
                <Badge look="subtle">{sites.length}</Badge>
              </div>
              {sites.map((site, idx) => (
                <div
                  key={`col:${site.file}:${site.line}:${site.column}:${idx}`}
                  {...stylex.props(styles.rowWrap)}
                >
                  <RowButton
                    style={shared.grow}
                    title={site.preview}
                    onPress={() => {
                      onClose();
                      openCodeLocation(editor, {
                        file: site.file,
                        line: site.line,
                        column: site.column,
                      });
                    }}
                  >
                    <Icon name="code" size={14} />
                    <span {...stylex.props(styles.place, shared.number)}>{`:${site.line}`}</span>
                    {site.confidence === "possible" && (
                      <span {...stylex.props(styles.badge)}>Possible</span>
                    )}
                    <span
                      data-selectable="true"
                      {...stylex.props(shared.grow, shared.ellipsis, styles.preview)}
                    >
                      {site.preview}
                    </span>
                  </RowButton>
                  <IconButton
                    small
                    icon="open"
                    label={panelsUxText.assets.openExternalCode}
                    onClick={() =>
                      openCodeLocation(
                        editor,
                        { file: site.file, line: site.line, column: site.column },
                        { external: true },
                      )
                    }
                  />
                </div>
              ))}
            </section>
          ))}
        </div>
      )}
    </>
  );
}

function TargetUsagesBody({
  editor,
  target,
  onClose,
}: {
  readonly editor: EditorService;
  readonly target: ContentTarget;
  readonly onClose: () => void;
}) {
  const refs = useContentReferences();
  const usage = refs.get(target);
  const unknownReasons = refs.unknownReasons.filter(
    (r) =>
      r.scope === "all" ||
      (target.kind === "message" && r.scope === "messages") ||
      (target.kind === "table" &&
        r.scope === "table-rows" &&
        (r.table === undefined || r.table === target.table)),
  );
  return (
    <>
      <CoverageBanner coverage={usage.coverage} reasons={unknownReasons} onNavigate={onClose} />
      {usage.totalCount === 0 ? (
        <Empty>
          {target.kind === "message"
            ? "No usages found for this message in the project"
            : "No usages found for this row in the project"}
        </Empty>
      ) : (
        <div
          {...stylex.props(styles.list)}
          onFocusCapture={(event) => revealFocusedUnderSticky(event.currentTarget, event.target)}
        >
          {usage.sceneRefs.length > 0 && (
            <section>
              <div
                data-sticky-header="true"
                {...stylex.props(styles.section)}
              >{`Scenes & Prefabs (${usage.sceneRefs.length})`}</div>
              {usage.sceneRefs.map((ref, idx) => (
                <RowButton
                  key={`scene:${ref.file}:${ref.path.join("/")}:${idx}`}
                  style={styles.rowItem}
                  title={ref.label ?? `${ref.file} ${ref.path.join(".")}`}
                  onPress={() => {
                    onClose();
                    editor.open(ref.file);
                    const { entity, component, field } = placeOf(ref.path);
                    let targetId = entity;
                    const openDoc = editor.document;
                    if (openDoc.kind === "ok" && targetId) {
                      for (
                        let depth = 0;
                        depth < 32 && !openDoc.resolved.entities.has(targetId);
                        depth++
                      ) {
                        const mapped = openDoc.resolved.instances.get(targetId);
                        if (mapped === undefined) break;
                        targetId = mapped;
                      }
                    }
                    editor.goTo(
                      ref.file,
                      targetId ? [targetId] : [],
                      component ? { component, ...(field ? { field } : {}) } : null,
                    );
                  }}
                >
                  <Icon name="scene" size={14} />
                  <span {...stylex.props(styles.place)}>{ref.file}</span>
                  <span
                    data-selectable="true"
                    {...stylex.props(shared.grow, shared.ellipsis, styles.preview)}
                  >
                    {ref.label ?? ref.path.join(".")}
                  </span>
                </RowButton>
              ))}
            </section>
          )}
          {usage.dataRefs.length > 0 && (
            <section>
              <div
                data-sticky-header="true"
                {...stylex.props(styles.section)}
              >{`Tables & Config (${usage.dataRefs.length})`}</div>
              {usage.dataRefs.map((ref, idx) => (
                <RowButton
                  key={`data:${ref.file}:${ref.path.join("/")}:${idx}`}
                  style={styles.rowItem}
                  title={ref.label ?? `${ref.file} ${ref.path.join(".")}`}
                  onPress={() => {
                    onClose();
                    const [rowId = "", column] = ref.path;
                    editor.focusCell(ref.file, rowId, column);
                  }}
                >
                  <Icon name="text" size={14} />
                  <span {...stylex.props(styles.place)}>{ref.file}</span>
                  <span
                    data-selectable="true"
                    {...stylex.props(shared.grow, shared.ellipsis, styles.preview)}
                  >
                    {ref.label ?? ref.path.join(".")}
                  </span>
                </RowButton>
              ))}
            </section>
          )}
          {usage.codeSites.length > 0 && (
            <section>
              <div
                data-sticky-header="true"
                {...stylex.props(styles.section)}
              >{`Code Usages (${usage.codeSites.length})`}</div>
              {usage.codeSites.map((site, idx) => (
                <div
                  key={`code:${site.file}:${site.line}:${site.column}:${idx}`}
                  {...stylex.props(styles.rowWrap)}
                >
                  <RowButton
                    style={shared.grow}
                    title={site.preview}
                    onPress={() => {
                      onClose();
                      openCodeLocation(editor, {
                        file: site.file,
                        line: site.line,
                        column: site.column,
                      });
                    }}
                  >
                    <Icon name="code" size={14} />
                    <span {...stylex.props(styles.place)}>{`${site.file}:${site.line}`}</span>
                    {site.confidence === "possible" && (
                      <span {...stylex.props(styles.badge)}>Possible</span>
                    )}
                    <span
                      data-selectable="true"
                      {...stylex.props(shared.grow, shared.ellipsis, styles.preview)}
                    >
                      {site.preview}
                    </span>
                  </RowButton>
                  <IconButton
                    small
                    icon="open"
                    label={panelsUxText.assets.openExternalCode}
                    onClick={() =>
                      openCodeLocation(
                        editor,
                        { file: site.file, line: site.line, column: site.column },
                        { external: true },
                      )
                    }
                  />
                </div>
              ))}
            </section>
          )}
        </div>
      )}
    </>
  );
}

/** Dialog body showing code, scene, and data usages for the active state. */
export function CodeUsagesContent({
  editor,
  state,
  title,
  onClose,
}: {
  readonly editor: EditorService;
  readonly state: Exclude<UsagesState, { readonly status: "closed" }>;
  readonly title: string;
  readonly onClose: () => void;
}) {
  return (
    <div {...stylex.props(styles.box)}>
      <div {...stylex.props(styles.head)}>
        <Icon name="search" />
        <span {...stylex.props(shared.grow, shared.ellipsis)}>{title}</span>
      </div>
      {state.status === "loading" && <Empty>{t.app.connecting}</Empty>}
      {state.status === "error" && <div {...stylex.props(styles.errorBanner)}>{state.message}</div>}
      {state.status === "ready" &&
        state.kind === "component" &&
        (state.locations.length === 0 ? (
          <Empty>{t.components.noUsages}</Empty>
        ) : (
          <div
            {...stylex.props(styles.list)}
            onFocusCapture={(event) => revealFocusedUnderSticky(event.currentTarget, event.target)}
          >
            {groupByFile(state.locations).map(([file, locs]) => (
              <section key={file}>
                <div data-sticky-header="true" {...stylex.props(styles.section)}>
                  <FileIcon path={file} size={14} />
                  <span {...stylex.props(shared.grow, shared.ellipsis)}>{file}</span>
                  <Badge look="subtle">{locs.length}</Badge>
                </div>
                {locs.map((loc) => (
                  <div
                    key={`${loc.file}:${loc.line}:${loc.column}`}
                    {...stylex.props(styles.rowWrap)}
                  >
                    <RowButton
                      style={shared.grow}
                      title={loc.preview ?? `${loc.file}:${loc.line}`}
                      onPress={() => {
                        onClose();
                        openCodeLocation(editor, loc);
                      }}
                    >
                      <Icon name="code" size={14} />
                      <span {...stylex.props(styles.place, shared.number)}>{`:${loc.line}`}</span>
                      {loc.preview && (
                        <span
                          data-selectable="true"
                          {...stylex.props(shared.grow, shared.ellipsis, styles.preview)}
                        >
                          {loc.preview}
                        </span>
                      )}
                    </RowButton>
                    <IconButton
                      small
                      icon="open"
                      label={panelsUxText.assets.openExternalCode}
                      onClick={() => openCodeLocation(editor, loc, { external: true })}
                    />
                  </div>
                ))}
              </section>
            ))}
          </div>
        ))}
      {state.status === "ready" && state.kind === "target" && (
        <TargetUsagesBody editor={editor} target={state.target} onClose={onClose} />
      )}
      {state.status === "ready" && state.kind === "column" && (
        <ColumnUsagesBody
          editor={editor}
          table={state.table}
          column={state.column}
          onClose={onClose}
        />
      )}
    </div>
  );
}

/** Shows code and content references for a component, table row, or message key. */
export function CodeUsagesDialog() {
  const editor = useEditor();
  const state = useStore(usagesStore, (s) => s);
  const refs = useContentReferences();
  const close = () => dispatchUsages({ type: "close" });

  let title = "";
  if (state.status !== "closed") {
    const count =
      state.status === "ready"
        ? state.kind === "component"
          ? state.locations.length
          : state.kind === "column"
            ? refs.getColumn(state.table, state.column).totalCount
            : refs.get(state.target).totalCount
        : 0;
    title = t.components.usagesTitle(state.label, count);
  }

  return (
    <Dialog label={title} open={state.status !== "closed"} onClose={close}>
      {state.status !== "closed" && (
        <CodeUsagesContent editor={editor} state={state} title={title} onClose={close} />
      )}
    </Dialog>
  );
}
