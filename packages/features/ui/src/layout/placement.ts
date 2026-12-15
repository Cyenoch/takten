import {
  AUTO_TRACK,
  type AutoFill,
  type GridPlacement,
  type LayoutNode,
  type TrackList,
  type TrackSize,
} from "./types";

/** Tracks an item covers, counted from 0. */
export interface Area {
  readonly node: LayoutNode;
  column: number;
  readonly columnSpan: number;
  row: number;
  readonly rowSpan: number;
}

export interface PlacedGrid {
  readonly areas: readonly Area[];
  readonly columns: readonly TrackSize[];
  readonly rows: readonly TrackSize[];
}

/** A fixed span and, unless the item is placed automatically, where it starts. May start before line 1. */
interface Slot {
  readonly start: number | undefined;
  readonly span: number;
}

function slotOf(p: GridPlacement, explicitTracks: number): Slot {
  const line = (n: number) => (n > 0 ? n - 1 : explicitTracks + 1 + n);
  if (p.start !== undefined && p.end !== undefined) {
    const a = line(p.start);
    const b = line(p.end);
    return { start: Math.min(a, b), span: Math.max(1, Math.abs(b - a)) };
  }
  if (p.start !== undefined) return { start: line(p.start), span: p.span };
  if (p.end !== undefined) return { start: line(p.end) - p.span, span: p.span };
  return { start: undefined, span: p.span };
}

const isFill = (t: TrackSize | AutoFill): t is AutoFill => "fill" in t;

/** The fixed size of a track while counting how many `auto-fill` repetitions fit. */
function fixedSize({ min, max }: TrackSize, available: number): number {
  const of = (v: TrackSize["max"]): number | undefined => {
    if (typeof v === "number") return v;
    return typeof v === "object" && "fraction" in v ? v.fraction * available : undefined;
  };
  const low = of(min);
  const high = of(max);
  return low !== undefined && high !== undefined ? Math.max(low, high) : (high ?? low ?? 0);
}

export function expandTracks(
  list: TrackList,
  available: number | undefined,
  gap: number,
): TrackSize[] {
  const out: TrackSize[] = [];
  for (const entry of list) {
    if (!isFill(entry)) {
      out.push(entry);
      continue;
    }
    let count = 1;
    if (available !== undefined && Number.isFinite(available)) {
      const others = list.filter((t): t is TrackSize => !isFill(t));
      const used = others.reduce((sum, t) => sum + fixedSize(t, available) + gap, 0);
      const one = entry.fill.reduce((sum, t) => sum + fixedSize(t, available) + gap, 0);
      if (one > 0) count = Math.max(1, Math.floor((available - used + gap + 1e-3) / one));
    }
    for (let i = 0; i < count; i++) out.push(...entry.fill);
  }
  return out;
}

/** Cells taken so far, addressed along the flow: `major` is the row when items flow by row. */
class Occupancy {
  private readonly taken = new Set<string>();

  fits(major: number, majorSpan: number, minor: number, minorSpan: number): boolean {
    for (let i = major; i < major + majorSpan; i++) {
      for (let j = minor; j < minor + minorSpan; j++) if (this.taken.has(`${i},${j}`)) return false;
    }
    return true;
  }

  take(major: number, majorSpan: number, minor: number, minorSpan: number): void {
    for (let i = major; i < major + majorSpan; i++) {
      for (let j = minor; j < minor + minorSpan; j++) this.taken.add(`${i},${j}`);
    }
  }
}

/** CSS Grid section 8.5. */
export function placeItems(
  nodes: readonly LayoutNode[],
  explicitColumns: readonly TrackSize[],
  explicitRows: readonly TrackSize[],
  autoColumns: readonly TrackSize[],
  autoRows: readonly TrackSize[],
  byColumn: boolean,
  dense: boolean,
): PlacedGrid {
  const pending = nodes.map((node) => {
    const column = slotOf(node.layout.gridColumn, explicitColumns.length);
    const row = slotOf(node.layout.gridRow, explicitRows.length);
    return { node, major: byColumn ? column : row, minor: byColumn ? row : column };
  });
  const explicitMinor = (byColumn ? explicitRows : explicitColumns).length;
  const firstMinor = Math.min(0, ...pending.map((p) => p.minor.start ?? 0));
  const firstMajor = Math.min(0, ...pending.map((p) => p.major.start ?? 0));
  const endMinor = Math.max(
    explicitMinor,
    1,
    ...pending.map((p) => (p.minor.start ?? firstMinor) + p.minor.span),
  );

  const cells = new Occupancy();
  const starts = new Map<LayoutNode, { major: number; minor: number }>();
  const put = (p: (typeof pending)[number], major: number, minor: number) => {
    cells.take(major, p.major.span, minor, p.minor.span);
    starts.set(p.node, { major, minor });
  };

  for (const p of pending) {
    if (p.major.start !== undefined && p.minor.start !== undefined) {
      put(p, p.major.start, p.minor.start);
    }
  }
  const lineEnd = new Map<number, number>();
  for (const p of pending) {
    if (p.major.start === undefined || p.minor.start !== undefined) continue;
    let minor = dense ? firstMinor : (lineEnd.get(p.major.start) ?? firstMinor);
    while (!cells.fits(p.major.start, p.major.span, minor, p.minor.span)) minor++;
    put(p, p.major.start, minor);
    lineEnd.set(p.major.start, minor + p.minor.span);
  }
  // Items locked to a line can reach past the edge the others wrap at.
  let edge = endMinor;
  for (const p of pending) {
    const at = starts.get(p.node);
    if (at) edge = Math.max(edge, at.minor + p.minor.span);
  }
  let major = firstMajor;
  let minor = firstMinor;
  for (const p of pending) {
    if (p.major.start !== undefined) continue;
    if (dense) {
      major = firstMajor;
      minor = firstMinor;
    }
    const fixed = p.minor.start;
    if (fixed !== undefined) {
      if (!dense && fixed < minor) major++;
      minor = fixed;
      while (!cells.fits(major, p.major.span, minor, p.minor.span)) major++;
    } else {
      while (minor + p.minor.span > edge || !cells.fits(major, p.major.span, minor, p.minor.span)) {
        minor++;
        if (minor + p.minor.span > edge) {
          minor = firstMinor;
          major++;
        }
      }
    }
    put(p, major, minor);
  }

  const areas = pending.map((p): Area => {
    const at = starts.get(p.node) as { major: number; minor: number };
    const start = { major: at.major - firstMajor, minor: at.minor - firstMinor };
    return {
      node: p.node,
      column: byColumn ? start.major : start.minor,
      columnSpan: (byColumn ? p.major : p.minor).span,
      row: byColumn ? start.minor : start.major,
      rowSpan: (byColumn ? p.minor : p.major).span,
    };
  });
  const firstColumn = byColumn ? firstMajor : firstMinor;
  const firstRow = byColumn ? firstMinor : firstMajor;
  return {
    areas,
    columns: withImplicit(
      explicitColumns,
      autoColumns,
      -firstColumn,
      Math.max(0, ...areas.map((a) => a.column + a.columnSpan)),
    ),
    rows: withImplicit(
      explicitRows,
      autoRows,
      -firstRow,
      Math.max(0, ...areas.map((a) => a.row + a.rowSpan)),
    ),
  };
}

function withImplicit(
  explicit: readonly TrackSize[],
  auto: readonly TrackSize[],
  before: number,
  needed: number,
): TrackSize[] {
  const pattern = (i: number) =>
    auto[((i % auto.length) + auto.length) % auto.length] ?? AUTO_TRACK;
  const out: TrackSize[] = [];
  for (let i = -before; i < 0; i++) out.push(pattern(i));
  out.push(...explicit);
  for (let i = 0; out.length < needed; i++) out.push(pattern(i));
  return out;
}
