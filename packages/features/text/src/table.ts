export interface ColumnSize {
  /** Narrowest width that splits no word. */
  readonly min: number;
  readonly natural: number;
  /** Share of the room that is left over; 0 keeps the natural width. */
  readonly expand: number;
}

/** Columns as in an HTML table: natural widths if they fit, else between `min` and `natural`, else squeezed below `min`. */
export function columnWidths(columns: readonly ColumnSize[], available: number): number[] {
  const sum = (of: (column: ColumnSize) => number) => columns.reduce((s, c) => s + of(c), 0);
  const natural = sum((c) => c.natural);
  if (natural <= available) {
    const shares = sum((c) => c.expand);
    const spare = Number.isFinite(available) && shares > 0 ? (available - natural) / shares : 0;
    return columns.map((c) => c.natural + c.expand * spare);
  }
  const min = sum((c) => c.min);
  if (min >= available) return columns.map((c) => (c.min / min) * available);
  const part = (available - min) / (natural - min);
  return columns.map((c) => c.min + (c.natural - c.min) * part);
}
