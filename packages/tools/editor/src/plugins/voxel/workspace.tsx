import * as stylex from "@stylexjs/stylex";
import {
  readVoxel,
  selectVoxel,
  voxelBounds,
  voxelColor,
  voxelColors,
  voxelStamp,
  type VoxelChange,
  type VoxelDocument,
  type VoxelGrid,
} from "@takten/voxel";
import { voxelRigs } from "@takten/voxel/authoring";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  assetNames,
  shortcutLabel,
  useEditor,
  useSession,
  type EditorService,
} from "../../client/api";
import {
  Button,
  Dialog,
  Empty,
  IconButton,
  Popover,
  Select,
  Toolbar,
  Tooltip,
  type IconSource,
} from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { openModelInAnimationEditing } from "../animation/editing";
import { Canvas, type Proposal } from "./canvas";
import { axes, Options, point, styles, words, zero } from "./controls";
import { Delivery, ImportColors, type Result } from "./delivery";
import { ModelOptions, SelectionOptions, ToolOptions } from "./options";
import { Palette } from "./palette";
import { uniqueId } from "./model";
import { runJob } from "./jobs";
import { useStrokes } from "./strokes";
import type { Cleanup } from "./work";
import { Parts } from "./parts";
import {
  projections,
  visibleGrid,
  type CameraView,
  type Finish,
  type Plane,
  type Projection,
  type VoxelScene,
} from "./scene";
import { actions, initialBrush, propose, selectionInfo, shapes, type Brush } from "./tools";

const narrow = "@container (max-width: 560px)";
const layout = stylex.create({
  root: {
    height: "100%",
    minHeight: 260,
    display: "grid",
    gridTemplateRows: "auto minmax(0,1fr)",
    padding: space.s,
    gap: space.s,
    containerType: "inline-size",
    position: "relative",
  },
  draft: { height: "min(calc(68vh - 44px),510px)", width: "100%", minWidth: 0 },
  main: {
    display: "grid",
    gridTemplateColumns: { default: "minmax(0,1fr) 224px", [narrow]: "minmax(0,1fr)" },
    gridTemplateRows: { default: "minmax(0,1fr)", [narrow]: "minmax(0,1fr) minmax(0,40%)" },
    gap: space.s,
    minHeight: 0,
  },
  stage: {
    position: "relative",
    display: "grid",
    gridTemplateRows: "minmax(0,1fr)",
    gridTemplateColumns: "minmax(0,1fr)",
    minHeight: 0,
    minWidth: 0,
  },
  tools: { display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0, gap: space.s },
  scroll: { overflowY: "auto", minHeight: 0, padding: space.s },
  bar: { flexWrap: "wrap", columnGap: space.l, rowGap: space.s, padding: space.xs },
  group: { display: "flex", alignItems: "center", gap: space.xs, flexWrap: "wrap" },
  command: { paddingInline: space.m },
  view: { display: "flex", flexWrap: "wrap", flexGrow: 1, columnGap: space.l, rowGap: space.s },
  end: { marginInlineStart: "auto" },
  swap: { paddingInline: space.xs, gap: space.xs, color: color.muted },
  secondary: { width: 14, height: 14 },
  colorButton: { width: size.control, paddingInline: 0 },
  gestures: {
    display: "grid",
    gridTemplateColumns: "auto auto",
    columnGap: space.xl,
    rowGap: space.m,
    padding: space.m,
    alignItems: "center",
  },
  shortcut: { textAlign: "end", color: color.muted, fontSize: size.small },
  overlay: {
    position: "absolute",
    insetInline: space.m,
    bottom: space.m,
    padding: space.m,
    display: "flex",
    gap: space.s,
    alignItems: "center",
    flexWrap: "wrap",
    backgroundColor: color.raised,
    boxShadow: color.shadow,
    borderRadius: radius.control,
    overflowWrap: "anywhere",
    zIndex: 1,
    maxHeight: "60%",
    overflowY: "auto",
  },
});
const toolIcons: Record<Brush["action"], IconSource> = {
  add: "plus",
  cut: "eraser",
  paint: "brush",
  select: "marquee",
  sample: "eyedropper",
  extrude: { path: "M8 10V2M5 5l3-3 3 3M5 8 2 10l6 3.5 6-3.5-3-2" },
  flood: "bucket",
  measure: { path: "M2 10.5 10.5 2 14 5.5 5.5 14zM5 8l1.5 1.5M7.5 5.5l1.5 1.5M10 3l1.5 1.5" },
  stamp: { path: "M2 14h12M3 11V9l3-1V6a2.5 2.5 0 1 1 4 0v2l3 1v2z" },
};

function CanvasHelp() {
  return (
    <Popover label={words.help} align="end" trigger={<IconButton icon="help" label={words.help} />}>
      {() => (
        <div {...stylex.props(layout.gestures)}>
          {(
            [
              [words.draw, words.drag],
              [words.orbit, "Alt+" + words.drag],
              [words.pan, words.rightDrag],
              [words.zoom, words.wheel],
              [words.sample, "Shift+" + words.click],
              [words.locate, "Mod+" + words.click],
              [words.frame, "F"],
              [words.swap, "X"],
            ] as const
          ).map(([action, shortcut]) => (
            <Fragment key={action}>
              <span>{action}</span>
              <span {...stylex.props(layout.shortcut)}>{shortcutLabel(shortcut)}</span>
            </Fragment>
          ))}
        </div>
      )}
    </Popover>
  );
}

type LocalView = {
  camera?: CameraView | undefined;
  plane: Plane;
  finish: Finish;
  bookmark?: CameraView | undefined;
};
const views = new WeakMap<EditorService, Map<string, LocalView>>();
const panels = ["tools", "parts", "palette", "selection", "model", "delivery"] as const;
type Review =
  | {
      kind: "preview";
      proposal: Proposal;
      cleanup?: Cleanup | "pending";
      dependencies?: Readonly<Record<string, string>> | undefined;
    }
  | { kind: "applying"; proposal: Proposal }
  | { kind: "message"; text: string }
  | { kind: "error"; text: string }
  | { kind: "idle" };
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
function CleanupReport({ result }: { result: Cleanup | "pending" }) {
  if (result === "pending") return <> · {words.pending}</>;
  return (
    <>
      {(["components", "cavities", "faces"] as const).map((key) => (
        <span key={key}>
          {" "}
          · {words[key]} {result[key].join(" → ")}
        </span>
      ))}
      {result.lost.length > 0 && (
        <span>
          {" "}
          · {words.lost} · {result.lost.join(", ")}
        </span>
      )}
      {result.contacts.length > 0 && (
        <span>
          {" "}
          · {words.contacts} · {result.contacts.join(", ")}
        </span>
      )}
    </>
  );
}

export default function Workspace({ file }: { file: string }) {
  const data = useSession((state) => state.data.get(file));
  const doc = useMemo(() => (data ? readVoxel(data, file) : undefined), [data, file]);
  if (!doc) return <Empty>{words.setup}</Empty>;
  return <Model key={file} file={file} doc={doc} />;
}
export function Draft({ doc, close }: { doc: VoxelDocument; close(): void }) {
  const [source, setSource] = useState(doc);
  return (
    <Dialog open titled size="command" label={words.draft} onClose={close}>
      <div {...stylex.props(layout.draft)}>
        <Model file="" doc={source} draft={setSource} />
      </div>
    </Dialog>
  );
}

type ModelProps = {
  file: string;
  doc: VoxelDocument;
  draft?: ((next: VoxelDocument) => void) | undefined;
};

function Model({ file, doc, draft }: ModelProps) {
  const status = useSession((state) => state.status.revision);
  const strokes = useStrokes(file, doc, status);
  if (strokes.error) return <Empty>{strokes.error}</Empty>;
  const { grid } = strokes;
  if (!grid) return <Empty>{words.loading}</Empty>;
  return <ModelView {...{ file, draft, grid, strokes }} doc={strokes.loading ? grid.doc : doc} />;
}

function ModelView({
  file,
  doc,
  draft,
  grid,
  strokes,
}: ModelProps & {
  grid: VoxelGrid;
  strokes: ReturnType<typeof useStrokes>;
}) {
  const editor = useEditor();
  // Saving changes the project hash without advancing the undo cursor.
  const session = useSession((state) => state.status);
  const status = session.revision;
  const connection = useSession((state) => state.connection);
  const [authority, setAuthority] = useState<{
    revision: string;
    session: typeof session;
    doc: VoxelDocument;
  }>();
  const [review, setReview] = useState<Review>({ kind: "idle" });
  const applying = review.kind === "applying";
  const [panel, setPanel] = useState<(typeof panels)[number]>("tools");
  const [partId, setPart] = useState(doc.order[0] ?? "");
  const [operation, setOp] = useState<string>();
  const part = Object.hasOwn(doc.parts, partId) ? partId : (doc.order[0] ?? "");
  const op = doc.parts[part]?.ops.find((item) => item.id === operation)?.id;
  const [solo, setSolo] = useState(false);
  const [brush, setBrush] = useState(initialBrush);
  const previousBrush = useRef(initialBrush);
  const update = (patch: Partial<Brush>) => setBrush((prior) => ({ ...prior, ...patch }));
  const previous = useRef<Result>(undefined);
  const sceneRef = useRef<VoxelScene | null>(null);
  const [stage, setStage] = useState<HTMLElement | null>(null);
  const [saved] = useState(() => views.get(editor)?.get(file));
  const [projection, setProjection] = useState<Projection>(saved?.camera?.projection ?? "iso");
  const [bookmark, setBookmark] = useState(saved?.bookmark);
  const [finish, setFinish] = useState<Finish>(saved?.finish ?? "shaded");
  const [planeState, setPlane] = useState<Plane>(
    saved?.plane ?? { axis: "y", layer: 0, slice: false, lock: false, grid: true },
  );
  const maxLayer = doc.size[axes.indexOf(planeState.axis)]! - 1;
  const plane = useMemo(
    () => ({ ...planeState, layer: Math.min(planeState.layer, maxLayer) }),
    [maxLayer, planeState],
  );
  const remember = (camera: CameraView) => {
    if (!file) return;
    let files = views.get(editor);
    if (!files) {
      files = new Map();
      views.set(editor, files);
    }
    files.set(file, { camera, plane, finish, bookmark });
  };
  useEffect(() => {
    if (review.kind !== "preview" || review.cleanup !== "pending") return;
    return runJob({ kind: "cleanup", before: grid, after: review.proposal.next }, (answer) => {
      setReview((current) => {
        if (current !== review) return current;
        if ("error" in answer) return { kind: "error", text: answer.error };
        if ("cleanup" in answer) return { ...current, cleanup: answer.cleanup };
        return current;
      });
    });
  }, [review, grid]);
  const [mask, setSelection] = useState<{ size: string; cells: Uint8Array }>();
  function setMask(cells: Uint8Array) {
    setReview({ kind: "idle" });
    setSelection({ size: doc.size.join(), cells });
  }
  const { selected, scope, selectionError } = useMemo(() => {
    if (mask?.size === grid.doc.size.join()) {
      const selected = mask.cells.map((n, i) => (grid.cells[i] ? n : 0));
      try {
        return { selected, scope: selectionInfo(grid.doc.size, selected) };
      } catch (error) {
        return {
          selected: new Uint8Array(grid.cells.length),
          scope: { runs: [] },
          selectionError: errorMessage(error),
        };
      }
    }
    return { selected: new Uint8Array(grid.cells.length), scope: { runs: [] } };
  }, [mask, grid]);
  const ids = useMemo(() => voxelColors(doc), [doc]);
  const [pair, setPair] = useState(["gold", "ink"]);
  const [recent, setRecent] = useState<readonly string[]>([]);
  const paint = useMemo(() => {
    const fg = ids.includes(pair[0]!) ? pair[0]! : (ids[0] ?? "");
    const bg = ids.includes(pair[1]!) ? pair[1]! : (ids.find((id) => id !== fg) ?? fg);
    return { fg, bg, revision: status };
  }, [ids, pair, status]);
  const { fg, bg } = paint;
  function pick(id: string) {
    if (brush.action === "sample") setBrush(previousBrush.current);
    setPair([id, bg]);
    setRecent((previous) => [id, ...previous.filter((item) => item !== id)].slice(0, 7));
  }
  const swap = () => setPair([bg, fg]);
  const colorHint = (label: string, id: string) =>
    id ? label + " · " + id + " " + voxelColor(doc.palette[id]!) : label;
  const report = (error: unknown) => setReview({ kind: "error", text: errorMessage(error) });
  const measure = (text: string) => setReview({ kind: "message", text });
  const singleSource = !draft && brush.action !== "stamp" && !!globalThis.crypto?.subtle;
  const needRevision =
    !draft &&
    !strokes.loading &&
    !strokes.pending &&
    (!singleSource ||
      panel === "delivery" ||
      panel === "selection" ||
      panel === "palette" ||
      review.kind === "preview");
  const revision =
    !strokes.loading &&
    !strokes.pending &&
    connection === "open" &&
    authority?.doc === doc &&
    authority.session === session
      ? authority.revision
      : undefined;
  useLayoutEffect(() => {
    setReview((prior) => {
      if (prior.kind === "applying") return prior;
      return prior.kind === "preview" ? { kind: "message", text: words.changed } : { kind: "idle" };
    });
  }, [connection, session, doc]);
  useLayoutEffect(() => {
    if (!needRevision || revision || connection !== "open") return;
    let active = true;
    void editor.connection.request({ type: "list" }).then(
      (info) => {
        if (active) setAuthority({ session, doc, revision: info.revision });
      },
      (error) => {
        if (active) report(error);
      },
    );
    return () => {
      active = false;
    };
  }, [needRevision, revision, connection, session, doc, editor]);
  useLayoutEffect(() => {
    if (selectionError) {
      setSelection(undefined);
      setReview({ kind: "error", text: selectionError });
    }
  }, [selectionError]);
  function previewChanges(
    changes: readonly VoxelChange[],
    dependencies?: Readonly<Record<string, string>>,
    inlineError = false,
  ) {
    try {
      const proposal = propose(grid, changes);
      if (JSON.stringify(proposal.next.doc) === JSON.stringify(doc)) {
        measure(words.noChange);
        return words.noChange;
      }
      const cleanup = changes.some((change) =>
        ["clean", "shrink", "shell", "grow", "fill"].includes(change.kind),
      );
      setReview({
        kind: "preview",
        proposal,
        dependencies,
        ...(cleanup && { cleanup: "pending" }),
      });
      return proposal;
    } catch (reason) {
      if (inlineError) setReview({ kind: "idle" });
      else report(reason);
      return errorMessage(reason);
    }
  }
  const stampDependency = (changes: readonly VoxelChange[]) =>
    brush.motif && changes.some((c) => c.kind === "stamp")
      ? { [brush.motif.file]: brush.motif.digest }
      : undefined;
  const preview = (...changes: VoxelChange[]) => previewChanges(changes, stampDependency(changes));
  async function apply(
    proposal: Proposal,
    expectedDependencies?: Readonly<Record<string, string>>,
  ) {
    const created = proposal.changes.find((c) => c.kind === "split" || c.kind === "insertPart");
    function selectNewPart() {
      if (!created) return;
      setPart(created.kind === "split" ? created.pieces[0]! : created.part);
      setOp(undefined);
      setSolo(false);
      setSelection(undefined);
      if (plane.slice) setPlane({ ...plane, slice: false });
    }
    if (draft) {
      setReview({ kind: "idle" });
      selectNewPart();
      strokes.acceptDraft(proposal.next);
      draft(proposal.next.doc);
      return;
    }
    if (!revision || editor.connection.state.status !== session || editor.ui.state.file !== file) {
      measure(words.changed);
      return;
    }
    setReview({ kind: "applying", proposal });
    try {
      const input = {
        file,
        changes: proposal.changes,
        ...(expectedDependencies && { expectedDependencies }),
      };
      const applied = await strokes.submit(
        proposal.next,
        editor.sendAll(words.title, [{ name: "voxel.edit", input }], revision),
      );
      if (applied) selectNewPart();
    } finally {
      setReview({ kind: "idle" });
    }
  }
  const current = review.kind === "preview" ? review.proposal.next : grid;
  const focus = (id: string, operation?: string) => {
    setPart(id);
    setOp(operation);
    setPanel("parts");
  };
  function partMask() {
    if (op) return selectVoxel(grid, { operation: { part, id: op } });
    return selectVoxel(visibleGrid(grid, { ...plane, slice: false }, part, undefined), {});
  }
  function frame(mask?: Uint8Array) {
    showCanvas();
    const bounds = mask && voxelBounds(doc.size, mask);
    sceneRef.current?.frame(
      projection,
      bounds ?? voxelBounds(doc.size, grid.cells) ?? { min: zero, max: doc.size },
    );
  }
  const saveStamp = async () => {
    const bounds = voxelBounds(doc.size, selected);
    if (!bounds) return;
    if (!revision) throw new Error(words.changed);
    const size = point((i) => bounds.max[i] - bounds.min[i]);
    const stamp = voxelStamp(grid, selected, bounds.min);
    const name = uniqueId(
      [...assetNames(editor)].map((path) => path.replace(/^models\//, "").replace(/\.voxel$/, "")),
      "motif",
    );
    const target = editor.assetFileOf("models/" + name + ".voxel");
    const create = readVoxel({
      version: 1,
      size,
      pivot: [size[0] / 2, 0, size[2] / 2],
      cellSize: doc.cellSize,
      order: ["motif"],
      palette: Object.fromEntries(Object.keys(stamp.colors).map((id) => [id, doc.palette[id]])),
      parts: {
        motif: {
          offset: point((i) => -bounds.min[i]),
          ops: Object.entries(stamp.colors).map(([color, runs], i) => ({
            id: "paint" + i,
            action: "add",
            color,
            shape: { kind: "runs", runs },
          })),
        },
      },
    });
    if (
      await editor.sendAll(
        words.saveStamp,
        [{ name: "voxel.edit", input: { file: target, create } }],
        revision,
      )
    )
      measure(target);
  };
  function showCanvas() {
    if (panel === "delivery") setPanel("tools");
  }
  function chooseTool(action: Brush["action"]) {
    setPanel("tools");
    if (action === brush.action) return;
    if (action === "sample") previousBrush.current = brush;
    update({
      action,
      shape:
        action === "flood"
          ? "connected"
          : action === "select" || shapes.some((shape) => shape === brush.shape)
            ? brush.shape
            : "brush",
    });
  }
  const creation =
    review.kind === "preview" || applying
      ? review.proposal.changes.find((c) => c.kind === "split" || c.kind === "insertPart")
      : undefined;
  const activePart = solo && !creation ? part : undefined;
  const previewSelection = useMemo(() => {
    if (!creation) return selected;
    const mask = new Uint8Array(current.cells.length);
    if (creation.kind === "split" && creation.crease === false) {
      // Mark alternate bands only in the preview so a flush, unshaded split is visible.
      const marked = new Set(creation.pieces.filter((_, i) => i % 2 === 0));
      const refs = current.operations.map((op) => marked.has(op.part));
      for (let i = 0; i < mask.length; i++) mask[i] = refs[current.owners[i]! - 1] ? 1 : 0;
    }
    return mask;
  }, [creation, selected, current]);
  return (
    <div
      data-voxel-workspace
      inert={strokes.loading || applying}
      aria-busy={strokes.loading || applying}
      {...stylex.props(layout.root)}
      onKeyDown={(event) => {
        if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
        if (event.key === "Escape" && review.kind !== "idle") {
          setReview({ kind: "idle" });
          event.stopPropagation();
          return;
        }
        if (draft && event.key === "Escape") return;
        if (event.target instanceof HTMLCanvasElement && !event.metaKey && !event.ctrlKey) {
          if (event.key === "x") swap();
          if (event.key === "f") frame(selected);
          event.stopPropagation();
        }
      }}
    >
      <Toolbar label={words.action} style={layout.bar}>
        <div {...stylex.props(layout.group)}>
          {actions.map((action) => (
            <IconButton
              key={action}
              icon={toolIcons[action]}
              label={words[action]}
              pressed={brush.action === action}
              onClick={() => chooseTool(action)}
            />
          ))}
        </div>
        <div {...stylex.props(layout.group)}>
          <Tooltip text={colorHint(words.foreground, fg)}>
            <Button
              look="quiet"
              style={layout.colorButton}
              aria-label={words.foreground}
              pressed={panel === "palette"}
              onClick={() => setPanel("palette")}
            >
              <span
                {...stylex.props(styles.swatch(voxelColor(doc.palette[fg] ?? "transparent")))}
              />
            </Button>
          </Tooltip>
          <Tooltip text={colorHint(words.swap, bg)} hint="X">
            <Button
              look="quiet"
              style={layout.swap}
              aria-label={words.swap}
              icon={{ path: "M2 5h11l-3-3M14 11H3l3 3" }}
              onClick={swap}
            >
              <span
                {...stylex.props(
                  styles.swatch(voxelColor(doc.palette[bg] ?? "transparent")),
                  layout.secondary,
                )}
              />
            </Button>
          </Tooltip>
        </div>
        <div {...stylex.props(layout.view)}>
          <div {...stylex.props(layout.group)}>
            <Options
              compact
              label={words.view}
              value={projection}
              items={projections}
              onChange={(next) => {
                showCanvas();
                setProjection(next);
                sceneRef.current?.frame(next, { min: zero, max: doc.size });
              }}
            />
            <Options
              compact
              label={words.surface}
              value={finish}
              items={["shaded", "raw", "wire", "silhouette", "contacts", "components"] as const}
              onChange={(next) => {
                showCanvas();
                setFinish(next);
              }}
            />
          </div>
          <div {...stylex.props(layout.group)}>
            <IconButton
              icon="frame"
              label={words.frame}
              shortcut="F"
              onClick={() => frame(selected)}
            />
            <IconButton
              icon="save"
              label={words.bookmark}
              onClick={() => setBookmark(sceneRef.current?.capture())}
            />
            <IconButton
              icon="reset"
              label={words.restore}
              disabled={!bookmark}
              onClick={() => {
                if (bookmark) {
                  showCanvas();
                  setProjection(bookmark.projection);
                  sceneRef.current?.frame(bookmark.projection, undefined, bookmark);
                }
              }}
            />
          </div>
          <div {...stylex.props(layout.group, layout.end)}>
            {!draft && (
              <>
                <Button
                  look="quiet"
                  style={layout.command}
                  icon="animation"
                  onClick={() =>
                    openModelInAnimationEditing(editor, editor.assetPathOf(file)!, part)
                  }
                >
                  {words.animate}
                </Button>
                <Button
                  look="quiet"
                  style={layout.command}
                  pressed={panel === "delivery"}
                  onClick={() => setPanel(panel === "delivery" ? "tools" : "delivery")}
                >
                  {words.delivery}
                </Button>
              </>
            )}
            <CanvasHelp />
          </div>
        </div>
      </Toolbar>
      <div {...stylex.props(layout.main)}>
        <div
          ref={setStage}
          {...stylex.props(layout.stage)}
          onPointerDownCapture={(event) => {
            if (event.target instanceof HTMLCanvasElement) showCanvas();
          }}
        >
          <Canvas
            {...{ sceneRef, brush, fg, part, finish, remember, pick, focus, measure }}
            plane={creation && plane.slice ? { ...plane, slice: false } : plane}
            grid={current}
            selection={previewSelection}
            solo={activePart}
            soloOp={solo ? op : undefined}
            initial={saved?.camera}
            revision={strokes.position}
            select={setMask}
            commit={(proposal) => {
              if (singleSource) {
                setReview({ kind: "idle" });
                strokes.draw(proposal);
              } else void apply(proposal, stampDependency(proposal.changes));
            }}
            readOnly={
              strokes.loading ||
              (!draft && (connection !== "open" || (!singleSource && !revision))) ||
              applying ||
              review.kind === "preview"
            }
          />
          {review.kind !== "idle" && (
            <div role="status" {...stylex.props(layout.overlay)}>
              <span {...stylex.props(styles.grow, review.kind === "error" && styles.error)}>
                {applying
                  ? words.pending
                  : review.kind === "preview"
                    ? review.proposal.summary
                    : review.text}
                {review.kind === "preview" && review.cleanup && (
                  <CleanupReport result={review.cleanup} />
                )}
              </span>
              {review.kind === "preview" && (
                <Button
                  look="primary"
                  disabled={(!draft && !revision) || review.cleanup === "pending"}
                  onClick={() => void apply(review.proposal, review.dependencies)}
                >
                  {words.apply}
                </Button>
              )}
              {!applying && (
                <Button onClick={() => setReview({ kind: "idle" })}>{words.cancel}</Button>
              )}
            </div>
          )}
        </div>
        <aside {...stylex.props(layout.tools)}>
          <div {...stylex.props(panel !== "parts" && styles.pair)}>
            <Options
              label={words.panel}
              value={panel}
              items={draft ? panels.slice(0, -1) : panels}
              onChange={setPanel}
            />
            {panel !== "parts" && (
              <Select
                label={words.part}
                value={part}
                items={doc.order.map((value) => ({
                  value,
                  title: doc.parts[value]!.label ?? value,
                }))}
                onChange={(id) => {
                  setPart(id);
                  setOp(undefined);
                }}
              />
            )}
          </div>
          <div {...stylex.props(layout.scroll, styles.column)}>
            {panel === "tools" && (
              <ToolOptions
                {...{
                  file,
                  revision,
                  grid,
                  plane,
                  brush,
                  part,
                  fg,
                  preview,
                  update,
                  setPlane,
                  measure,
                  report,
                }}
                selection={selected}
                select={setMask}
              />
            )}
            {panel === "selection" && (
              <SelectionOptions
                canSave={!draft}
                {...{ grid, selected, scope, fg, bg, part, brush, update, preview, report }}
                select={setMask}
                save={revision ? () => void editor.attempt(saveStamp()) : undefined}
              />
            )}
            {panel === "parts" && (
              <Parts
                {...{ doc, grid, status, scope, part, op, focus, solo, fg, preview }}
                boundParts={() => {
                  const ids = new Set<string>();
                  const model = file && editor.assetPathOf(file);
                  if (model) {
                    for (const { rig } of voxelRigs(editor.connection.state.data, model))
                      for (const id of Object.keys(rig.bindings)) ids.add(id);
                  }
                  return ids;
                }}
                previewParts={(result) => {
                  if ("error" in result) {
                    setReview({ kind: "idle" });
                    return result.error;
                  }
                  const proposal = previewChanges(result.changes, undefined, true);
                  if (typeof proposal === "string") return proposal;
                  showCanvas();
                  if (result.changes[0]?.kind !== "split")
                    sceneRef.current?.frame(projection, proposal.diff.changedBounds);
                  return undefined;
                }}
                toggleSolo={() => setSolo(!solo)}
                frame={() => frame(partMask())}
                select={() => setMask(partMask())}
              />
            )}
            {panel === "model" && <ModelOptions key={status} {...{ grid, preview }} />}
            {panel === "palette" && (
              <Palette {...{ grid, selected, paint, pick, preview, recent }} select={scope}>
                {revision && (
                  <ImportColors {...{ file, doc, revision, bg }} accept={previewChanges} />
                )}
              </Palette>
            )}
            {panel === "delivery" && revision && (
              <Delivery {...{ file, doc, revision, stage, preview, previous }} />
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
