import type { CommandCall } from "@takten/commands";
import type { CurvePoint, Vec2 } from "@takten/math";
import type { PathDef } from "@takten/path";
import { insertPoint } from "@takten/path/edit";
import { own } from "@takten/scene";

import {
  canvasColor,
  newFile,
  pointIn,
  Store,
  t,
  toWorld,
  useDocument,
  useEditor,
  useSession,
  useStore,
  type EditorService,
  type Viewport,
  type ViewportInteraction,
} from "../../client/api";
import { Button, IconButton } from "../../ui";
import { parentMatrix } from "./handles";
import { asDataRoot, isPathDef, NEW_PATH, PATH_SUFFIX } from "./model";

export const PATH_TOOL_ID = "path";

/** Pixels within which clicking the last point finishes drawing, or the first point closes the path. */
const HIT_REACH = 10;
const POINT_RADIUS = 4.5;

export interface DrawState {
  readonly mode: "replace" | "append";
  readonly points: readonly CurvePoint[];
  readonly closed: boolean;
  readonly file: string | null;
}

export type DrawStore = Store<DrawState>;

export function createDrawState(): DrawStore {
  return new Store<DrawState>({
    mode: "append",
    points: [],
    closed: false,
    file: null,
  });
}

function selectedFollower(editor: EditorService): {
  readonly openFile: string;
  readonly entityId: string;
  readonly assetPath: string;
  readonly file: string | null;
  readonly path: PathDef | null;
} | null {
  const open = editor.document;
  const [entityId, ...others] = editor.ui.state.selection;
  if (open.kind !== "ok" || open.live || entityId === undefined || others.length > 0) return null;
  const follow = own(open.resolved.entities.get(entityId)?.components ?? {}, "PathFollow");
  if (!follow) return null;
  const assetPath = typeof follow["path"] === "string" ? follow["path"] : "";
  if (assetPath === "")
    return { openFile: open.file, entityId, assetPath: "", file: null, path: null };
  const file = editor.assetFileOf(assetPath);
  const raw = editor.connection.state.data.get(file);
  return {
    openFile: open.file,
    entityId,
    assetPath,
    file,
    path: isPathDef(raw) ? raw : null,
  };
}

/** Whether the current draft has enough points to produce a valid path (at least 2 distinct points). */
export function canCommitDraft(editor: EditorService, state: DrawStore): boolean {
  const target = selectedFollower(editor);
  if (!target) return false;
  const { mode, points } = state.state;
  const total =
    mode === "replace" || !target.path ? points.length : target.path.points.length + points.length;
  return points.length > 0 && total >= 2;
}

/** Commits the drawn points as one undo step and switches back to the select tool. */
export function commitDraft(
  editor: EditorService,
  state: DrawStore,
  forceClose?: boolean,
): boolean {
  const target = selectedFollower(editor);
  const { mode, points, closed } = state.state;
  if (!target || points.length === 0) return false;
  const isClosed = forceClose ?? closed;

  if (!target.path || mode === "replace") {
    if (points.length < 2) return false;
    const nextPath: PathDef = {
      ...(isClosed ? { closed: true } : {}),
      points,
    };
    if (target.file !== null) {
      void editor.run("document.write", { file: target.file, document: asDataRoot(nextPath) });
    } else {
      const kind = editor.extensions.state.fileKinds.find((k) => k.files === PATH_SUFFIX);
      if (!kind) return false;
      const { file } = newFile(editor, kind, { title: t.files.empty, document: NEW_PATH as never });
      const assetPath = editor.assetPathOf(file);
      if (assetPath === null) return false;
      const commands: readonly CommandCall[] = [
        { name: "document.write", input: { file, document: asDataRoot(nextPath) } },
        {
          name: "component.set",
          input: {
            file: target.openFile,
            entity: target.entityId,
            component: "PathFollow",
            fields: { path: assetPath },
          },
        },
      ];
      void editor.runAll("paths.draw", commands);
    }
  } else if (target.file !== null) {
    let next: PathDef = target.path;
    for (const pt of points) next = insertPoint(next, next.points.length, pt);
    if (forceClose !== undefined && Boolean(next.closed) !== forceClose) {
      const { closed: _old, ...rest } = next;
      next = forceClose ? { ...rest, closed: true } : rest;
    }
    void editor.run("document.write", { file: target.file, document: asDataRoot(next) });
  }

  state.set({ mode: "append", points: [], closed: false, file: null });
  editor.viewport.set({ tool: "select" });
  return true;
}

export function cancelDraft(editor: EditorService, state: DrawStore): void {
  state.set({ mode: "append", points: [], closed: false, file: null });
  editor.viewport.set({ tool: "select" });
}

const dist = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y);

/** Canvas interaction for clicking out a path in the parent's coordinate space. */
export const pathTool =
  (state: DrawStore) =>
  (viewport: Viewport): ViewportInteraction => {
    let over: Vec2 | null = null;

    const context = () => {
      const target = selectedFollower(viewport.editor);
      if (!target) return null;
      const matrix = parentMatrix(viewport, target.entityId);
      if (matrix.a * matrix.d === matrix.b * matrix.c) return null;
      return { ...target, matrix };
    };

    return {
      draw(draw) {
        const ctx = context();
        if (!ctx) return;
        const { matrix, path } = ctx;
        const { mode, points: draft, closed } = state.state;
        const px = viewport.pixel;
        const base = mode === "append" && path ? path.points : [];
        const shown = [...base, ...draft];
        const worldPoints = shown.map((pt) => toWorld(matrix, pt.x, pt.y));

        // Draw draft polyline segment(s).
        if (worldPoints.length >= 2) {
          const flat = worldPoints.flatMap(({ x, y }) => [x, y]);
          draw.path(flat, closed, { color: canvasColor.accent, width: 2 });
        }

        // Rubber-band line from the last placed point to the pointer.
        const cursorLocal = over && pointIn(viewport, matrix, over);
        const cursor = cursorLocal && toWorld(matrix, cursorLocal.x, cursorLocal.y);
        const lastWorld = worldPoints.at(-1);
        if (cursor && lastWorld) {
          draw.line(lastWorld.x, lastWorld.y, cursor.x, cursor.y, {
            color: canvasColor.accent,
            alpha: 0.6,
            width: 1.5,
          });
        }

        // Vertices placed so far.
        const reach = HIT_REACH * px;
        const firstWorld = worldPoints[0];
        for (let i = 0; i < worldPoints.length; i++) {
          const pt = worldPoints[i]!;
          const isCloseTarget =
            i === 0 &&
            mode === "replace" &&
            draft.length >= 3 &&
            over !== null &&
            dist(over, pt) <= reach;
          const isEndTarget =
            i === worldPoints.length - 1 &&
            canCommitDraft(viewport.editor, state) &&
            over !== null &&
            dist(over, pt) <= reach;
          const r = (isCloseTarget || isEndTarget ? POINT_RADIUS + 2 : POINT_RADIUS) * px;
          draw.circle(pt.x, pt.y, r, { color: 0xffffff, fill: true });
          draw.circle(pt.x, pt.y, r, { color: canvasColor.accent, width: 2 });
        }

        // Preview dot at the cursor when not snapping onto the start/end point.
        if (
          cursor &&
          !(firstWorld && over && dist(over, firstWorld) <= reach && draft.length >= 3) &&
          !(lastWorld && over && dist(over, lastWorld) <= reach && draft.length >= 1)
        ) {
          draw.circle(cursor.x, cursor.y, (POINT_RADIUS - 1) * px, {
            color: 0xffffff,
            alpha: 0.85,
            fill: true,
          });
          draw.circle(cursor.x, cursor.y, (POINT_RADIUS - 1) * px, {
            color: canvasColor.accent,
            alpha: 0.85,
            width: 1.5,
          });
        }
      },
      press(pointer) {
        const ctx = context();
        if (!ctx) return null;
        const { matrix } = ctx;
        const { mode, points: draft } = state.state;
        const reach = HIT_REACH * viewport.pixel;

        // Clicking on the last point (double click or second click) finishes drawing.
        const last = draft.at(-1);
        if (last && canCommitDraft(viewport.editor, state)) {
          const lastWorld = toWorld(matrix, last.x, last.y);
          if (dist(pointer, lastWorld) <= reach) {
            commitDraft(viewport.editor, state);
            return { move() {}, end() {}, cancel() {} };
          }
        }

        // Clicking on the first point closes the path and finishes.
        const first = draft[0];
        if (first && mode === "replace" && draft.length >= 3) {
          const firstWorld = toWorld(matrix, first.x, first.y);
          if (dist(pointer, firstWorld) <= reach) {
            commitDraft(viewport.editor, state, true);
            return { move() {}, end() {}, cancel() {} };
          }
        }

        const local = pointIn(viewport, matrix, pointer);
        // Ignore a zero-distance click on top of the only point so far.
        if (last && Math.hypot(local.x - last.x, local.y - last.y) < 1e-3) {
          return { move() {}, end() {}, cancel() {} };
        }
        state.set({ points: [...draft, { x: local.x, y: local.y }] });
        return { move() {}, end() {}, cancel() {} };
      },
      hover(pointer) {
        over = pointer;
        return "crosshair";
      },
      leave() {
        over = null;
      },
      dispose() {
        over = null;
        if (state.state.points.length > 0 || state.state.mode === "replace") {
          state.set({ mode: "append", points: [], closed: false, file: null });
        }
      },
    };
  };

/** Controls shown at the right end of the viewport toolbar while the path drawing tool is active. */
export const pathToolOptions = (state: DrawStore) =>
  function PathToolOptions() {
    const editor = useEditor();
    useDocument();
    useSession((s) => s.data);
    const draw = useStore(state, (s) => s);
    const target = selectedFollower(editor);
    const isDrawing = draw.points.length > 0 || draw.mode === "replace";
    const isClosed = isDrawing ? draw.closed : Boolean(target?.path?.closed);

    const toggleClosed = () => {
      if (isDrawing) {
        state.set({ closed: !draw.closed });
        return;
      }
      if (!target?.path || target.file === null) return;
      const { closed: _old, ...rest } = target.path;
      const next: PathDef = target.path.closed ? rest : { ...rest, closed: true };
      void editor.run("document.write", { file: target.file, document: asDataRoot(next) });
    };

    const canFinish = canCommitDraft(editor, state);

    return (
      <>
        <IconButton
          icon="polygon"
          label={t.paths.closed}
          pressed={isClosed}
          onClick={toggleClosed}
        />
        {target?.path && draw.mode !== "replace" && (
          <IconButton
            icon="reset"
            label={t.paths.redraw}
            onClick={() =>
              state.set({
                mode: "replace",
                points: [],
                closed: Boolean(target.path?.closed),
                file: target.file,
              })
            }
          />
        )}
        {canFinish && (
          <Button look="primary" onClick={() => commitDraft(editor, state)}>
            {t.paths.finish}
          </Button>
        )}
      </>
    );
  };
