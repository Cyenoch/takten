import { dataEqual } from "@takten/commands";
import {
  combineVoxelSelections,
  editVoxel,
  inspectVoxelOperations,
  maskCells,
  planVoxelStamp,
  replayVoxel,
  selectVoxel,
  voxelCell,
  voxelDiff,
  voxelExtrusion,
  voxelHand,
  voxelHandConflict,
  voxelRuns,
  voxelStroke,
  voxelUsage,
  type VoxelAxis,
  type VoxelChange,
  type VoxelGrid,
  type VoxelHandOptions,
  type VoxelDocument,
  type VoxelPoint,
  type VoxelSelector,
  type VoxelShape,
  type VoxelStamp,
} from "@takten/voxel";
import { handWords, splitWords, voxel as words } from "../../client/messages/voxel";
import { axes, dimensions, point, zero, uniqueId } from "./model";
import type { Pick, Plane } from "./scene";

export const actions = [
  "add",
  "cut",
  "paint",
  "select",
  "sample",
  "extrude",
  "flood",
  "measure",
  "stamp",
] as const;
export const shapes = ["brush", "line", "box", "ellipsoid", "cylinder"] as const;
export const selectors = [...shapes, "connected", "face", "owner", "swatch", "operation"] as const;
export const modes = ["replace", "union", "subtract", "intersect"] as const;
export type Brush = {
  action: (typeof actions)[number];
  shape: (typeof selectors)[number];
  mode: (typeof modes)[number];
  diameter: number;
  depth: number;
  shell: boolean;
  through: boolean;
  axis: VoxelAxis;
  slab?: { axis: VoxelAxis; min: number; max: number };
  mirror: Partial<Record<VoxelAxis, number>>;
  count: VoxelPoint;
  stride: VoxelPoint;
  stamp?: VoxelStamp | undefined;
  basis: VoxelPoint;
  motif?:
    | {
        file: string;
        digest: string;
        palette: VoxelDocument["palette"];
        mapping: Readonly<Record<string, string>>;
      }
    | undefined;
};
export const initialBrush: Brush = {
  action: "add",
  shape: "brush",
  mode: "replace",
  diameter: 1,
  depth: 1,
  shell: false,
  through: false,
  axis: "y",
  mirror: {},
  count: [1, 1, 1],
  stride: zero,
  basis: [1, 2, 3],
};
export function pattern(brush: Brush) {
  return {
    ...(Object.keys(brush.mirror).length > 0 && { mirror: brush.mirror }),
    ...(brush.count.some((n) => n > 1) && { repeat: { count: brush.count, stride: brush.stride } }),
  };
}

export function targetCell(pick: Pick, brush: Brush, plane: Plane) {
  const { cell, hit } = pick;
  if (!hit || plane.slice || plane.lock || !(brush.action === "add" || brush.action === "stamp"))
    return cell;
  return point((i) => cell[i] + hit.normal[i]);
}

export function selectionInfo(size: VoxelPoint, mask: Uint8Array): VoxelSelector {
  return { runs: voxelRuns(size, mask) };
}

function shapeOf(
  size: VoxelPoint,
  brush: Brush,
  from: VoxelPoint,
  to: VoxelPoint,
  samples: readonly (VoxelPoint | null)[],
): VoxelShape {
  switch (brush.shape) {
    case "brush":
      return { kind: "runs", runs: voxelStroke(size, samples, brush.diameter) };
    case "line":
      return { kind: "line", from, to };
    default: {
      const bounds = {
        min: point((i) => Math.min(from[i], to[i])),
        max: point((i) => Math.max(from[i], to[i]) + 1),
        shell: brush.shell,
      };
      if (brush.shape === "cylinder") return { kind: "cylinder", axis: brush.axis, ...bounds };
      return { kind: brush.shape === "ellipsoid" ? "ellipsoid" : "box", ...bounds };
    }
  }
}

export type Stroke = {
  first: Pick;
  from: VoxelPoint;
  to: VoxelPoint;
  samples: readonly (VoxelPoint | null)[];
};
export function strokeIntent(
  grid: VoxelGrid,
  visible: VoxelGrid,
  brush: Brush,
  part: string,
  color: string,
  selection: Uint8Array,
  stroke: Stroke,
) {
  const { first, from, to, samples } = stroke;
  const { size } = grid.doc;
  const hit = first.hit;
  const cell = hit ?? voxelCell(visible, first.cell);
  const action = brush.action;
  const changes: VoxelChange[] = [];
  if (action === "measure") {
    const by = point((i) => to[i] - from[i]);
    return {
      measurement:
        by.join(", ") +
        " · " +
        by.map((n) => Math.abs(n) + 1).join(" × ") +
        " · " +
        Number((Math.hypot(...by) * grid.doc.cellSize).toPrecision(5)) +
        " m",
    };
  }
  if (action === "stamp") {
    if (!brush.stamp) throw new Error("Copy a selection before placing a stamp.");
    const placement = { part, at: to, basis: brush.basis, ...pattern(brush) };
    const plan = planVoxelStamp(grid.doc, brush.stamp, placement, brush.motif);
    return { changes: plan.changes };
  } else if (action === "extrude") {
    if (!hit) throw new Error("Pick an exposed face.");
    const face = { at: hit.cell, normal: hit.normal };
    const limit = voxelExtrusion(grid, face, brush.depth < 0);
    if (!brush.depth || Math.abs(brush.depth) > limit.depth)
      throw new Error(
        "Maximum depth " + limit.depth + " · blocked at " + limit.obstacle.join(", "),
      );
    changes.push({ kind: "extrude", ...face, depth: brush.depth });
    return { changes, maxDepth: limit.depth };
  } else if (action === "flood") {
    if (cell) {
      const mask = selectVoxel(
        visible,
        brush.shape === "face" && hit
          ? { face: { at: first.cell, normal: hit.normal, matchColor: true } }
          : { connected: first.cell, swatches: [cell.swatch] },
      );
      changes.push({ kind: "paint", color, select: selectionInfo(size, mask) });
    } else changes.push({ kind: "fill", at: first.cell, part, color });
  } else if (action === "select") {
    const source = brush.through ? grid : visible;
    let selector: VoxelSelector;
    switch (brush.shape) {
      case "connected":
        selector = { connected: first.cell };
        break;
      case "face":
        if (!hit) throw new Error("Pick an exposed face.");
        selector = { face: { at: hit.cell, normal: hit.normal } };
        break;
      case "swatch":
        selector = { swatches: [cell?.swatch ?? color] };
        break;
      case "owner":
        selector = { owners: [cell?.owner.part ?? part] };
        break;
      case "operation":
        if (!cell) throw new Error("Pick an operation.");
        selector = { operation: cell.writer };
        break;
      default: {
        const shape = shapeOf(size, brush, from, to, samples);
        const mask = maskCells(size, { shape, ...pattern(brush) });
        if (brush.through && brush.slab) {
          const axis = axes.indexOf(brush.slab.axis);
          const step = [1, size[0], size[0] * size[1]][axis]!;
          const length = size[axis]!;
          const footprint = new Uint8Array(mask.length / length);
          const column = (i: number) => Math.floor(i / (step * length)) * step + (i % step);
          for (let i = 0; i < mask.length; i++) if (mask[i]) footprint[column(i)] = 1;
          for (let i = 0; i < mask.length; i++) mask[i] = footprint[column(i)]!;
        }
        selector = selectionInfo(size, mask);
      }
    }
    if (brush.through && brush.slab) {
      const { axis, min, max } = brush.slab;
      selector = {
        ...selector,
        bounds: {
          min: point((i) => (axes[i] === axis ? min : 0)),
          max: point((i) => (axes[i] === axis ? max + 1 : size[i])),
        },
      };
    }
    return {
      selection: combineVoxelSelections(selection, selectVoxel(source, selector), brush.mode),
    };
  } else if (action !== "sample") {
    const shape = shapeOf(size, brush, from, to, samples);
    const modifiers = pattern(brush);
    // The session selector already intersects runs with occupied cells.
    if (
      action !== "add" &&
      shape.kind === "runs" &&
      visible === grid &&
      !modifiers.mirror &&
      !modifiers.repeat &&
      !selection.includes(1)
    ) {
      const select = { runs: shape.runs };
      changes.push(action === "cut" ? { kind: "cut", select } : { kind: "paint", color, select });
      return { changes };
    }
    const mask = maskCells(size, { shape, ...modifiers });
    if (action === "add") {
      for (let i = 0; i < mask.length; i++)
        if (mask[i] && grid.cells[i] && !visible.cells[i])
          throw new Error("Blocked by hidden part " + grid.operations[grid.owners[i]! - 1]!.part);
      const item = grid.doc.parts[part];
      if (item && !item.parent && !item.offset && !item.basis && shape.kind !== "runs") {
        const id = uniqueId(
          item.ops.map((op) => op.id),
          shape.kind,
        );
        changes.push({ kind: "insert", part, op: { id, action, color, shape, ...pattern(brush) } });
      } else changes.push({ kind: "brush", part, action, color, shape, ...pattern(brush) });
    } else {
      const restricted = selection.includes(1);
      for (let i = 0; i < mask.length; i++) {
        if (!visible.cells[i] || (restricted && !selection[i])) mask[i] = 0;
      }
      const select = selectionInfo(size, mask);
      changes.push(action === "cut" ? { kind: "cut", select } : { kind: "paint", color, select });
    }
  }
  return { changes };
}

function spacing(doc: VoxelDocument, change: Extract<VoxelChange, { kind: "distribute" }>) {
  const axis = axes.indexOf(change.axis);
  const spans = new Map(change.parts.map((id) => [id, { min: Infinity, max: -Infinity }]));
  for (const { part, bounds } of inspectVoxelOperations(doc)) {
    for (let id: string | undefined = part; id; id = doc.parts[id]!.parent) {
      const span = spans.get(id);
      if (!span) continue;
      span.min = Math.min(span.min, bounds.min[axis]!);
      span.max = Math.max(span.max, bounds.max[axis]!);
    }
  }
  const ordered = Array.from(spans.values()).sort((a, b) => a.min - b.min);
  return ordered.slice(1).map((span, index) => span.min - ordered[index]!.max);
}

export function handPlacement(grid: VoxelGrid, options: VoxelHandOptions) {
  if (!options.color) return { error: handWords.colors };
  const hand = voxelHand(options);
  const conflict = voxelHandConflict(grid, hand);
  switch (conflict?.kind) {
    case "duplicate":
      return { error: handWords.duplicate + " " + conflict.part };
    case "outside":
      return { error: handWords.outside + " [" + conflict.cell.join(", ") + "]" };
    case "occupied":
      return {
        error: handWords.occupied + " " + conflict.owner + " [" + conflict.cell.join(", ") + "]",
      };
  }
  const side = options.prefix ?? handWords.side[options.side];
  const changes = hand.changes.map((change, i) => {
    const { digit, segment } = hand.joints[i]!;
    const label =
      digit && segment
        ? [side, handWords[digit], handWords[segment]].join(handWords.separator)
        : (options.prefix ?? side + handWords.separator + handWords.palm);
    return { ...change, value: { ...change.value, label } };
  });
  return { changes };
}

export function propose(grid: VoxelGrid, changes: readonly VoxelChange[]) {
  const doc = editVoxel(grid.doc, { changes });
  const next = replayVoxel(grid, doc);
  const diff = voxelDiff(grid, next, {});
  const bounds = diff.changedBounds;
  let summary =
    (bounds ? point((i) => bounds.max[i] - bounds.min[i]).join(" × ") + " · " : "") +
    "+" +
    diff.added +
    " −" +
    diff.removed +
    " · " +
    diff.recolored +
    " " +
    words.recolored;
  if (changes.some((c) => c.kind === "merge" || c.kind === "swatch" || c.kind === "palette")) {
    const hidden = voxelUsage(grid).reduce((total, row) => {
      const remapped = changes.some(
        (c) => c.kind === "palette" && c.mapping && c.mapping[row.id] !== row.id,
      );
      return (
        total +
        (remapped || !dataEqual(doc.palette[row.id], grid.doc.palette[row.id]) ? row.hidden : 0)
      );
    }, 0);
    if (hidden)
      summary +=
        " · " + hidden + " " + (hidden === 1 ? words.hiddenOperation : words.hiddenOperations);
  }
  for (const change of changes) {
    if (change.kind === "split")
      summary =
        change.pieces.length +
        " " +
        splitWords.pieces +
        " · " +
        diff.ownershipChanged +
        " " +
        splitWords.reassigned;
    if (change.kind === "distribute")
      summary += " · " + words.gap + " " + spacing(doc, change).join(", ");
    if (change.kind === "grid" || change.kind === "trim")
      summary = doc.size.join(" × ") + " · " + dimensions(doc.size, doc.cellSize);
    if (change.kind === "trim") {
      const limiting = inspectVoxelOperations(doc).filter(({ bounds }) =>
        bounds.min.some(
          (n, i) =>
            n === (change.margin ?? 0) || bounds.max[i] === doc.size[i]! - (change.margin ?? 0),
        ),
      );
      if (limiting.length)
        summary += " · " + limiting.map((op) => op.part + "/" + op.id).join(", ");
    }
  }
  return { next, changes, diff, summary };
}
export function strokePlane(first: Pick, from: VoxelPoint, plane: Plane) {
  const direction = first.hit?.normal.findIndex((n) => !!n) ?? -1;
  const axis = direction < 0 || plane.lock || plane.slice ? plane.axis : axes[direction]!;
  return { axis, layer: from[axes.indexOf(axis)]! };
}
