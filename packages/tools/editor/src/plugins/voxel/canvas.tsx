import * as stylex from "@stylexjs/stylex";
import { dataEqual } from "@takten/commands";
import { voxelCell, voxelComponents, type VoxelGrid, type VoxelPoint } from "@takten/voxel";
import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { shared } from "../../ui";
import { axes, words } from "./controls";
import {
  createScene,
  visibleGrid,
  type CameraView,
  type Finish,
  type Pick,
  type Plane,
  type VoxelScene,
} from "./scene";
import { propose, shapes, strokeIntent, strokePlane, targetCell, type Brush } from "./tools";
import { runJob } from "./jobs";

const styles = stylex.create({
  stage: {
    position: "relative",
    minHeight: 0,
    minWidth: 0,
    overflow: "hidden",
    backgroundColor: color.canvas,
    borderRadius: radius.control,
  },
  canvas: {
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
    touchAction: "none",
    cursor: "crosshair",
  },
  info: {
    position: "absolute",
    insetInlineStart: space.m,
    bottom: space.m,
    maxWidth: "calc(100% - 12px)",
    padding: space.s,
    borderRadius: radius.sm,
    pointerEvents: "none",
    backgroundColor: color.panel,
    color: color.muted,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
    overflowWrap: "anywhere",
  },
  message: { top: space.m, bottom: "auto" },
  error: { color: color.error },
});
export type Proposal = ReturnType<typeof propose>;
type Drawing = {
  kind: "draw";
  pointer: number;
  startX: number;
  startY: number;
  first: Pick;
  from: VoxelPoint;
  samples: (VoxelPoint | null)[];
  to: VoxelPoint;
  frame: number;
  preview?: Ghost;
};
type Gesture = { kind: "idle" } | { kind: "navigate"; pointer: number } | Drawing;
type Ghost = { proposal?: Proposal; selection?: Uint8Array; message: string; error?: boolean };
function highlight(grid: VoxelGrid, finish: Finish) {
  if (finish === "components") return voxelComponents(grid).labels;
  if (finish !== "contacts") return;
  const { size } = grid.doc;
  const steps = [1, size[0], size[0] * size[1]];
  const labels = new Uint8Array(grid.cells.length);
  for (let i = 0; i < grid.cells.length; i++)
    if (grid.cells[i]) {
      for (const [axis, step] of steps.entries()) {
        const j = i + step;
        if (!grid.cells[j] || Math.floor(i / step) % size[axis]! === size[axis]! - 1) continue;
        if (
          grid.operations[grid.owners[i]! - 1]!.part !== grid.operations[grid.owners[j]! - 1]!.part
        )
          labels[i] = labels[j] = 1;
      }
    }
  return labels;
}
// Paint changes the writer and swatch, but leaves the mesh and its part boundaries intact.
function sameSurface(a: VoxelGrid, b: VoxelGrid) {
  if (
    a.doc.cellSize !== b.doc.cellSize ||
    !dataEqual(a.doc.delivery.ambientOcclusion, b.doc.delivery.ambientOcclusion) ||
    a.doc.pivot.some((v, i) => v !== b.doc.pivot[i]) ||
    a.doc.size.some((v, i) => v !== b.doc.size[i])
  )
    return false;
  for (let i = 0; i < a.cells.length; i++) {
    if (!!a.cells[i] !== !!b.cells[i]) return false;
    if (a.cells[i] && a.operations[a.owners[i]! - 1]!.part !== b.operations[b.owners[i]! - 1]!.part)
      return false;
  }
  return true;
}
export function Canvas({
  sceneRef,
  grid,
  plane,
  brush,
  fg,
  part,
  selection,
  finish,
  solo,
  soloOp,
  remember,
  initial,
  revision,
  select,
  pick,
  commit,
  readOnly,
  focus,
  measure,
}: {
  sceneRef: RefObject<VoxelScene | null>;
  grid: VoxelGrid;
  plane: Plane;
  brush: Brush;
  fg: string;
  part: string;
  selection: Uint8Array;
  finish: Finish;
  solo?: string | undefined;
  soloOp?: string | undefined;
  remember(view: CameraView): void;
  initial?: CameraView | undefined;
  revision: number;
  select(mask: Uint8Array): void;
  pick(id: string): void;
  commit(proposal: Proposal): void;
  readOnly: boolean;
  focus(part: string, op: string): void;
  measure(text: string): void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [ghost, setGhost] = useState<Ghost & { plane: ReturnType<typeof strokePlane> }>();
  const [hover, setHover] = useState("");
  const [surfaceError, setSurfaceError] = useState("");
  const visible = useMemo(
    () => visibleGrid(grid, plane, solo, soloOp),
    [grid, plane, solo, soloOp],
  );
  const shown = useMemo(
    () => (ghost?.proposal ? visibleGrid(ghost.proposal.next, plane, solo, soloOp) : visible),
    [ghost, visible, plane, solo, soloOp],
  );
  const wire = useRef<{ grid: VoxelGrid; cancel(): void } | undefined>(undefined);
  const retain = useEffectEvent(remember);
  const init = useRef({ grid, plane, initial });
  useLayoutEffect(() => {
    const scene = createScene(
      ref.current!,
      init.current.grid,
      init.current.plane,
      init.current.initial,
    );
    sceneRef.current = scene;
    return () => {
      wire.current?.cancel();
      wire.current = undefined;
      retain(scene.capture());
      scene.dispose();
      sceneRef.current = null;
    };
  }, [sceneRef]);
  const [width, height, depth] = shown.doc.size;
  useLayoutEffect(() => {
    sceneRef.current?.plane(plane, [width, height, depth]);
  }, [plane, width, height, depth, sceneRef]);
  const highlights = useMemo(() => highlight(shown, finish), [shown, finish]);
  useLayoutEffect(() => {
    sceneRef.current?.display(shown, finish, ghost?.selection ?? selection, highlights);
  }, [shown, finish, selection, highlights, ghost?.selection, sceneRef]);
  useLayoutEffect(() => {
    const scene = sceneRef.current!;
    if (wire.current) {
      if (finish === "wire" && sameSurface(wire.current.grid, visible)) return;
      wire.current.cancel();
      wire.current = undefined;
      scene.surface(undefined, visible);
      setSurfaceError("");
    }
    if (finish !== "wire") return;
    const cancel = runJob({ kind: "surface", grid: visible }, (answer) => {
      if ("error" in answer) setSurfaceError(answer.error);
      if ("surface" in answer) scene.surface(answer.surface, visible);
    });
    wire.current = { grid: visible, cancel };
  }, [sceneRef, visible, finish]);

  const complete = useEffectEvent((value: Ghost) => {
    if (value.proposal) commit(value.proposal);
    if (value.selection) select(value.selection);
    if (!value.proposal && !value.selection) measure(value.message);
  });
  const sample = useEffectEvent(pick);
  const locate = useEffectEvent(focus);
  useLayoutEffect(() => {
    const canvas = ref.current!,
      scene = sceneRef.current!;
    const window = canvas.ownerDocument.defaultView!;
    let active: Gesture = { kind: "idle" };
    const controller = new AbortController();
    const { signal } = controller;
    function cancel() {
      const gesture = active;
      active = { kind: "idle" };
      if (gesture.kind === "draw") window.cancelAnimationFrame(gesture.frame);
      if (gesture.kind !== "idle" && canvas.hasPointerCapture(gesture.pointer))
        canvas.releasePointerCapture(gesture.pointer);
      if (sceneRef.current === scene) {
        scene.navigating(true);
        setGhost(undefined);
        setHover("");
        scene.mark();
      }
    }
    function preview(stroke: Drawing): Ghost {
      try {
        const intent = strokeIntent(grid, visible, brush, part, fg, selection, stroke);
        if (intent.selection)
          return {
            selection: intent.selection,
            message: words.selected + " · " + intent.selection.reduce((sum, n) => sum + n, 0),
          };
        if (intent.measurement) return { message: intent.measurement };
        const proposal = propose(grid, intent.changes!);
        if (!proposal.diff.added && !proposal.diff.removed && !proposal.diff.recolored)
          return { message: words.noChange };
        const depth = intent.maxDepth;
        return {
          proposal,
          message:
            depth === undefined
              ? proposal.summary
              : proposal.summary +
                " · " +
                words.max +
                " " +
                depth +
                " (" +
                Number((depth * grid.doc.cellSize).toPrecision(5)) +
                " m)",
        };
      } catch (reason) {
        return { message: reason instanceof Error ? reason.message : String(reason), error: true };
      }
    }
    function show(stroke: Drawing) {
      stroke.preview = preview(stroke);
      scene.mark(stroke.to, stroke.preview.error);
      setGhost({ ...stroke.preview, plane: strokePlane(stroke.first, stroke.from, plane) });
    }
    function update(event: PointerEvent, stroke: Drawing) {
      if (
        stroke.samples.length === 1 &&
        stroke.startX === event.clientX &&
        stroke.startY === event.clientY
      )
        return;
      const flat = strokePlane(stroke.first, stroke.from, plane);
      const cell = scene.pick(event, visible, plane, flat)?.cell;
      if (!cell) {
        if (stroke.samples.at(-1)) stroke.samples.push(null);
        return;
      }
      if (stroke.to.every((n, i) => n === cell[i]) && stroke.samples.at(-1)) return;
      stroke.to = cell;
      stroke.samples.push(cell);
      delete stroke.preview;
    }
    canvas.addEventListener(
      "pointerdown",
      (event) => {
        if (active.kind !== "idle") {
          event.stopImmediatePropagation();
          return;
        }
        canvas.focus({ preventScroll: true });
        if (readOnly || event.button !== 0 || event.altKey) {
          active = { kind: "navigate", pointer: event.pointerId };
          return;
        }
        event.stopImmediatePropagation();
        event.preventDefault();
        const first = scene.pick(event, visible, plane);
        if (!first) return;
        const cell = first.hit ?? voxelCell(visible, first.cell);
        if (event.ctrlKey || event.metaKey) {
          if (cell) locate(cell.writer.part, cell.writer.id);
          return;
        }
        if (event.shiftKey || brush.action === "sample") {
          if (cell) sample(cell.swatch);
          return;
        }
        scene.navigating(false);
        canvas.setPointerCapture(event.pointerId);
        const from = targetCell(first, brush, plane);
        active = {
          kind: "draw",
          startX: event.clientX,
          startY: event.clientY,
          first,
          from,
          to: from,
          samples: [from],
          pointer: event.pointerId,
          frame: 0,
        };
        show(active);
      },
      { signal, capture: true },
    );
    canvas.addEventListener(
      "pointermove",
      (event) => {
        if (active.kind === "navigate" || readOnly) return;
        if (active.kind === "draw") {
          if (active.pointer !== event.pointerId) return;
          update(event, active);
          if (!active.preview && !active.frame)
            active.frame = window.requestAnimationFrame(() => {
              if (active.kind !== "draw") return;
              active.frame = 0;
              show(active);
            });
          return;
        }
        const cursor = scene.pick(event, visible, plane);
        if (!cursor) {
          scene.mark();
          setHover("");
          return;
        }
        const at = targetCell(cursor, brush, plane);
        const invalid = at.some((n, i) => n < 0 || n >= grid.doc.size[i]!);
        scene.mark(at, invalid);
        const hit = cursor.hit ?? voxelCell(visible, cursor.cell);
        const normal = cursor.hit?.normal;
        setHover(
          cursor.cell.join(", ") +
            (normal
              ? " · " +
                axes
                  .map((axis, i) =>
                    normal[i] ? (normal[i]! > 0 ? "+" : "−") + axis.toUpperCase() : "",
                  )
                  .join("")
              : "") +
            (hit
              ? " · " +
                hit.swatch +
                " " +
                hit.color +
                " · " +
                words.owner +
                " " +
                hit.owner.part +
                "/" +
                hit.owner.id +
                (hit.owner === hit.writer
                  ? ""
                  : " · " + words.writer + " " + hit.writer.part + "/" + hit.writer.id)
              : "") +
            (invalid ? " · " + at.join(", ") + " outside grid" : ""),
        );
      },
      { signal },
    );
    canvas.addEventListener(
      "pointerup",
      (event) => {
        if (active.kind === "idle" || active.pointer !== event.pointerId) return;
        if (active.kind === "navigate") {
          active = { kind: "idle" };
          return;
        }
        update(event, active);
        const result = active.preview ?? preview(active);
        cancel();
        complete(result);
      },
      { signal },
    );
    canvas.addEventListener(
      "pointerleave",
      () => {
        if (active.kind === "idle") {
          scene.mark();
          setHover("");
        }
      },
      { signal },
    );
    canvas.addEventListener("lostpointercapture", cancel, { signal });
    canvas.addEventListener("pointercancel", cancel, { signal });
    window.addEventListener("blur", cancel, { signal });
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape" && active.kind !== "idle") {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
      },
      { signal, capture: true },
    );
    return () => {
      controller.abort();
      cancel();
    };
  }, [sceneRef, visible, revision, grid, plane, brush, fg, part, selection, readOnly]);
  const activePlane = ghost?.plane ?? plane;
  const patterned =
    brush.action === "stamp" ||
    ["add", "cut", "paint"].includes(brush.action) ||
    (brush.action === "select" && shapes.some((shape) => shape === brush.shape));
  const feedback = [
    surfaceError,
    ghost?.message,
    plane.slice && words.slice,
    plane.lock && words.lockPlane,
    (ghost || plane.lock || plane.slice) &&
      activePlane.axis.toUpperCase() + " " + activePlane.layer,
    ...Object.entries(patterned ? brush.mirror : {}).map(
      ([axis, n]) => words.mirror + " " + axis.toUpperCase() + " " + n,
    ),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div {...stylex.props(styles.stage)}>
      <canvas
        ref={ref}
        data-voxel-canvas
        data-editable={!readOnly}
        tabIndex={0}
        aria-label={words.title}
        {...stylex.props(styles.canvas, shared.focus)}
      />
      {!readOnly && hover && <div {...stylex.props(styles.info)}>{hover}</div>}
      {feedback && (
        <div
          role="status"
          {...stylex.props(
            styles.info,
            styles.message,
            (ghost?.error || !!surfaceError) && styles.error,
          )}
        >
          {feedback}
        </div>
      )}
    </div>
  );
}
