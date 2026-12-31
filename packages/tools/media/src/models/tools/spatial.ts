import {
  evaluateVoxel,
  inspectVoxelOperations,
  selectVoxel,
  voxelBounds,
  voxelSelectionDigest,
  voxelRunPage,
  voxelPoint,
  voxelColor,
  voxelCell,
  voxelGap,
  voxelFaces,
  voxelSlice,
  voxelTopology,
  voxelUsage,
  type VoxelBox,
  type VoxelGrid,
} from "@takten/voxel";
import { page, type Row } from "./report";
import type { Args } from "./requests";
import type { ModelInput, ModelSnapshot } from "./input";

const axes = [0, 1, 2] as const;
function intersects(a: VoxelBox, b: VoxelBox) {
  return axes.every((i) => a.min[i] < b.max[i] && a.max[i] > b.min[i]);
}
function partRows(grid: VoxelGrid) {
  const { doc } = grid;
  const operations = inspectVoxelOperations(doc);
  const { facesByOwner } = voxelFaces(grid);
  return doc.order.map((id) => {
    const part = doc.parts[id]!;
    const rows = operations.filter((row) => row.part === id);
    const min = axes.map((i) => Math.min(...rows.map((row) => row.bounds.min[i]))) as [
      number,
      number,
      number,
    ];
    const max = axes.map((i) => Math.max(...rows.map((row) => row.bounds.max[i]))) as [
      number,
      number,
      number,
    ];
    const targets = [...new Set(part.ops.map((op) => op.target).filter(Boolean))];
    const totals = (key: "owned" | "painted" | "missed" | "overlaps" | "overwritten") =>
      rows.reduce((n, row) => n + row[key], 0);
    return {
      id,
      label: part.label,
      parent: part.parent,
      locked: part.locked ?? false,
      bounds: rows.length ? { min, max } : undefined,
      anchors: rows.length
        ? { min, max, center: axes.map((i) => (min[i] + max[i]) / 2) }
        : undefined,
      target: targets.length === 1 ? targets[0] : targets,
      operations: rows.length,
      ownedCells: totals("owned"),
      paintedCells: totals("painted"),
      faces: facesByOwner[id] ?? 0,
      missed: totals("missed"),
      overlaps: totals("overlaps"),
      overwritten: totals("overwritten"),
    };
  });
}

function summarize(grid: VoxelGrid) {
  const { solids, faces, bounds, componentCount, cavityCount, sealedAir } = voxelTopology(
    grid,
    0,
    0,
  );
  const { size, cellSize, pivot, order, palette } = grid.doc;
  return {
    size,
    cellSize,
    pivot,
    solids,
    faces,
    bounds,
    componentCount,
    cavityCount,
    sealedAir,
    parts: order.length,
    swatches: Object.keys(palette).length,
  };
}

// Inspect and preview often alternate on one document. Retain only its small, pure
// geometry summary. The authority, overlays, motion and digests are read on every call.
let recent: { digest: string; summary: ReturnType<typeof summarize> } | undefined;
export function voxelSummary(input: ModelInput, grid?: VoxelGrid) {
  if (recent?.digest !== input.modelDigest) {
    recent = { digest: input.modelDigest, summary: summarize(grid ?? evaluateVoxel(input.voxel!)) };
  }
  return structuredClone(recent.summary);
}

export function inspectGrid(selection: ModelSnapshot, query: Args<"voxel.inspect">) {
  const { topic = "summary", ids, bounds } = query;
  const { input } = selection;
  const doc = input.voxel!;
  if (topic === "summary")
    return page(
      selection,
      query,
      [{ id: input.model, ...voxelSummary(input), delivery: doc.delivery }],
      { topic },
    );
  const grid = evaluateVoxel(doc);
  const selected = (id: string) => !ids || ids.includes(id);
  const inside = (row: { bounds?: VoxelBox | undefined }) =>
    !bounds || (!!row.bounds && intersects(bounds, row.bounds));
  const result = (rows: Row[], meta: object = {}) =>
    page(selection, query, rows, { topic, ...meta });
  switch (topic) {
    case "parts":
      return result(partRows(grid).filter((row) => selected(row.id) && inside(row)));
    case "operations":
      return result(
        inspectVoxelOperations(doc)
          .filter(
            (row) =>
              (selected(row.id) || selected(row.part) || selected(row.part + "/" + row.id)) &&
              inside(row),
          )
          .map((row) => {
            const { shape, ...op } = doc.parts[row.part]!.ops.find((item) => item.id === row.id)!;
            return {
              ...op,
              ...row,
              id: row.part + "/" + row.id,
              operation: row.id,
              shape: shape.kind,
            };
          }),
      );
    case "palette":
      return result(voxelUsage(grid).filter((row) => selected(row.id)));
    case "selection": {
      if (!query.select) throw new Error("[INVALID_INPUT] Specify select for the selection query.");
      const mask = selectVoxel(grid, query.select);
      return page(
        selection,
        query,
        (start, limit) => {
          const { runs, total } = voxelRunPage(doc.size, mask, start, limit);
          return { items: runs.map((run, i) => ({ id: String(start + i), run })), total };
        },
        {
          topic,
          bounds: voxelBounds(doc.size, mask),
          cells: mask.reduce((sum, n) => sum + n, 0),
          digest: voxelSelectionDigest(doc.size, mask),
        },
      );
    }
    case "symmetry": {
      const axis = query.axis ?? "x";
      const a = "xyz".indexOf(axis);
      const stride = [1, doc.size[0], doc.size[0] * doc.size[1]][a]!;
      const width = doc.size[a]!;
      const plane = query.coordinate ?? width / 2;
      return page(
        selection,
        query,
        (start, limit) => {
          const items: Row[] = [];
          let total = 0;
          for (let i = 0; i < grid.cells.length; i++) {
            const c = Math.floor(i / stride) % width;
            const reflected = 2 * plane - c - 1;
            const other = reflected < 0 || reflected >= width ? -1 : i + (reflected - c) * stride;
            if ((other !== -1 && i >= other) || grid.cells[i] === (grid.cells[other] ?? 0))
              continue;
            if (total++ < start || items.length >= limit) continue;
            items.push({
              id: String(i),
              cell: voxelPoint(doc.size, i),
              mirror: other < 0 ? null : voxelPoint(doc.size, other),
              swatch: grid.swatches[grid.cells[i]! - 1] ?? null,
              reflected: grid.swatches[(grid.cells[other] ?? 0) - 1] ?? null,
            });
          }
          return { total, items };
        },
        { topic, axis, plane },
      );
    }
    case "cell": {
      const at = query.at;
      if (!at || axes.some((i) => at[i] < 0 || at[i] >= doc.size[i]))
        throw new Error(
          "[INVALID_INPUT] Expected at within [0,0,0] .. " + doc.size.join(",") + " (exclusive)",
        );
      const hit = voxelCell(grid, at);
      const rig = selection.input.motion?.rig;
      const joint =
        hit && rig && rig.kind !== "imported" ? rig.bindings[hit.owner.part] : undefined;
      return result([{ id: at.join(","), cell: at, empty: !hit, ...hit, joint }]);
    }
    case "slice": {
      if (!query.axis || query.coordinate === undefined)
        throw new Error("[INVALID_INPUT] Specify axis and coordinate for a slice.");
      const { runs, ...basis } = voxelSlice(grid, query.axis, query.coordinate);
      const depth = "xyz".indexOf(query.axis);
      if (
        bounds &&
        (query.coordinate < bounds.min[depth]! || query.coordinate >= bounds.max[depth]!)
      )
        return result([], basis);
      const column = "xyz".indexOf(basis.columnAxis),
        rowAxis = "xyz".indexOf(basis.rowAxis);
      const rows = runs.flatMap((run) => {
        const owner = grid.operations[run.owner - 1]!,
          writer = grid.operations[run.writer - 1]!;
        if (!selected(owner.part) && !selected(writer.part) && !selected(run.swatch)) return [];
        if (
          bounds &&
          (run.row < bounds.min[rowAxis]! ||
            run.row >= bounds.max[rowAxis]! ||
            run.end <= bounds.min[column]! ||
            run.start >= bounds.max[column]!)
        )
          return [];
        return [
          {
            ...run,
            id: run.row + ":" + run.start,
            owner,
            writer,
            color: voxelColor(doc.palette[run.swatch]!),
          },
        ];
      });
      return result(rows, basis);
    }
    case "contacts": {
      const pairs =
        ids?.length === 2 ? [voxelGap(grid, ids[0]!, ids[1]!)] : voxelFaces(grid).contacts;
      return result(
        pairs
          .filter((row) => selected(row.a) || selected(row.b))
          .map((row) => ({ ...row, id: row.a + "/" + row.b })),
      );
    }
    case "components":
    case "cavities":
      return page(
        selection,
        query,
        (start, limit) => {
          const topology = voxelTopology(grid, start, limit);
          return {
            items: (topic === "components" ? topology.components : topology.cavities).map(
              (row) => ({ ...row, id: String(row.id) }),
            ),
            total: topic === "components" ? topology.componentCount : topology.cavityCount,
          };
        },
        { topic },
      );
    default:
      throw new Error("[INVALID_INPUT] Unexpected spatial query " + topic);
  }
}
