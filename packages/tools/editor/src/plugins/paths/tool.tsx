import { DataError } from "@takten/assets";
import type { CurvePoint, Vec2 } from "@takten/math";
import type { PathDef } from "@takten/path";
import { previewTerrain } from "@takten/path/edit";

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
  UserError,
  type EditorService,
  type Viewport,
  type ViewportInteraction,
} from "../../client/api";
import { Button, IconButton } from "../../ui";
import { pathMatrix } from "./handles";
import { asDataRoot, entityPath, terrainPath, PATH_SUFFIX, type PathComponent } from "./model";
import { drawTerrain } from "./preview";

/** Pixels within which clicking the last point finishes drawing, or the first point closes the path. */
const HIT_REACH = 10;
const POINT_RADIUS = 4.5;

export interface DrawState {
  readonly component: PathComponent;
  readonly mode: "replace" | "append";
  readonly points: readonly CurvePoint[];
  readonly closed: boolean;
  readonly file: string | null;
}

export type DrawStore = Store<DrawState>;

export function createDrawState(component: PathComponent): DrawStore {
  return new Store<DrawState>({
    component,
    mode: "append",
    points: [],
    closed: false,
    file: null,
  });
}

function selectedPath(editor: EditorService, state: DrawStore) {
  const [id, ...others] = editor.ui.state.selection;
  if (id === undefined || others.length) return null;
  return entityPath(editor, id, state.state.component);
}

function draftPath(state: DrawState, path: PathDef | null, forceClose?: boolean): PathDef {
  const append = state.mode === "append" && path !== null;
  const points = append ? [...path.points, ...state.points] : state.points;
  const closed = path?.terrain ? path.terrain.kind === "bank" : (forceClose ?? state.closed);
  const next: PathDef = {
    points,
    ...(closed && { closed: true }),
    ...(append && path.markers && { markers: path.markers }),
    ...(path?.terrain && { terrain: path.terrain }),
  };
  if (!path?.terrain && state.component === "PathTerrain2D")
    return terrainPath(next, closed ? "bank" : "hill");
  return next;
}

/** Whether the current draft has enough points to produce a valid path (at least 2 distinct points). */
export function canCommitDraft(editor: EditorService, state: DrawStore): boolean {
  const target = selectedPath(editor, state);
  if (!target) return false;
  const { mode, points } = state.state;
  const total =
    mode === "replace" || !target.path ? points.length : target.path.points.length + points.length;
  const bank =
    target.path?.terrain?.kind === "bank" ||
    (target.component === "PathTerrain2D" && state.state.closed);
  const minimum = bank ? 3 : 2;
  return points.length > 0 && total >= minimum;
}

/** Commits the drawn points as one undo step and switches back to the select tool. */
export function commitDraft(
  editor: EditorService,
  state: DrawStore,
  forceClose?: boolean,
): boolean {
  const target = selectedPath(editor, state);
  if (!target || !canCommitDraft(editor, state)) return false;
  const nextPath = draftPath(state.state, target.path, forceClose);
  try {
    previewTerrain(nextPath);
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    editor.report(
      new UserError(t.paths.invalid, [target.file, error.message].filter(Boolean).join(" ")),
    );
    return false;
  }
  if (target.file) {
    void editor.runAll("paths.draw", [
      { name: "document.write", input: { file: target.file, document: asDataRoot(nextPath) } },
    ]);
  } else {
    const kind = editor.kindOf(PATH_SUFFIX);
    if (!kind?.create) return false;
    const { file, command } = newFile(editor, kind, {
      title: t.paths.title,
      document: asDataRoot(nextPath),
    });
    const assetPath = editor.assetPathOf(file);
    if (!assetPath) return false;
    void editor.runAll("paths.draw", [
      command,
      {
        name: "component.set",
        input: {
          file: target.openFile,
          entity: target.entityId,
          component: target.component,
          fields: { path: assetPath },
        },
      },
    ]);
  }

  cancelDraft(editor, state);
  return true;
}

export function cancelDraft(editor: EditorService, state: DrawStore): void {
  state.set({ mode: "append", points: [], closed: false, file: null });
  editor.viewport.set({ tool: "select" });
}

const dist = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y);

/** Canvas interaction for drawing in the coordinate space of the selected path. */
export const pathTool =
  (state: DrawStore) =>
  (viewport: Viewport): ViewportInteraction => {
    let over: Vec2 | null = null;

    const initial = selectedPath(viewport.editor, state);
    const stop = viewport.editor.ui.subscribe(() => {
      const target = selectedPath(viewport.editor, state);
      if (target?.entityId !== initial?.entityId || target?.openFile !== initial?.openFile) {
        cancelDraft(viewport.editor, state);
      }
    });

    const context = () => {
      const target = selectedPath(viewport.editor, state);
      if (!target) return null;
      const matrix = pathMatrix(viewport, target.entityId, target.component);
      if (!matrix || matrix.a * matrix.d === matrix.b * matrix.c) return null;
      return { ...target, matrix };
    };

    return {
      draw(draw) {
        const ctx = context();
        if (!ctx) return;
        const { matrix, path } = ctx;
        const { mode, points: draft } = state.state;
        const px = viewport.pixel;
        const candidate = draftPath(state.state, path);
        const { points: shown, closed = false } = candidate;
        if (candidate.terrain && draft.length && shown.length >= (closed ? 3 : 2)) {
          try {
            const terrain = previewTerrain(candidate);
            if (terrain) drawTerrain(draw, terrain, matrix, px);
          } catch (error) {
            if (!(error instanceof DataError)) throw error;
            const last = shown.at(-1)!;
            const at = toWorld(matrix, last.x, last.y);
            draw.text(at.x + 10 * px, at.y + 12 * px, error.message, { color: canvasColor.danger });
          }
        }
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
            (!path?.terrain || closed) &&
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
        if (
          first &&
          (!ctx.path?.terrain || ctx.path.closed) &&
          mode === "replace" &&
          draft.length >= 3
        ) {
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
        state.set({
          file: ctx.file,
          ...(draft.length === 0 &&
            mode === "append" &&
            ctx.path && { closed: Boolean(ctx.path.closed) }),
          points: [...draft, { x: local.x, y: local.y }],
        });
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
        stop();
        over = null;
        if (state.state.points.length > 0 || state.state.mode === "replace" || state.state.closed) {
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
    const target = selectedPath(editor, state);
    const isDrawing = draw.points.length > 0 || draw.mode === "replace";
    const isClosed = isDrawing || !target?.path ? draw.closed : Boolean(target.path.closed);

    const toggleClosed = () => {
      if (isDrawing || !target?.path) {
        state.set({ closed: !draw.closed });
        return;
      }
      if (!target.file) return;
      const { closed: _old, ...rest } = target.path;
      const next: PathDef = target.path.closed ? rest : { ...rest, closed: true };
      void editor.run("document.write", { file: target.file, document: asDataRoot(next) });
    };

    const canFinish = canCommitDraft(editor, state);

    return (
      <>
        {!target?.path?.terrain && (
          <IconButton
            icon="polygon"
            label={t.paths.closed}
            pressed={isClosed}
            onClick={toggleClosed}
          />
        )}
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
