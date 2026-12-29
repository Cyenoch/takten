import type { ModelPart3D } from "./model3d";

export function outfitFlags3D(parts: readonly ModelPart3D[] | undefined): number {
  let flags = 0;
  if (parts) for (const part of parts) flags |= (part.requires ?? 0) | (part.coveredBy ?? 0);
  return flags >>> 0;
}

/** Partition compatible parts at import so a batch owns at most eight index sets. */
export function fitsOutfitBatch3D(flags: number): boolean {
  let bits = 0;
  for (let remaining = flags; remaining; remaining &= remaining - 1) bits++;
  return bits <= 3;
}

type Indices = Uint8Array | Uint16Array | Uint32Array;

function hiddenBy(part: ModelPart3D, outfit: number) {
  return Boolean((part.requires ?? 0) & ~outfit || (part.coveredBy ?? 0) & outfit);
}

/** Keep unnamed triangles, remove covered ranges and move the remaining part labels with them. */
export function selectOutfit3D<I extends Indices>(
  parts: readonly ModelPart3D[],
  indices: I,
  outfit: number,
) {
  const visible: ModelPart3D[] = [];
  const hidden: ModelPart3D[] = [];
  let removed = 0;
  for (const part of parts) {
    if (hiddenBy(part, outfit)) {
      hidden.push(part);
      removed += part.count;
    } else {
      visible.push({ part: part.part, start: part.start - removed, count: part.count });
    }
  }
  if (!removed) return { indices, visible };
  const length = indices.length - removed;
  const selected = (
    indices instanceof Uint32Array
      ? new Uint32Array(length)
      : indices instanceof Uint16Array
        ? new Uint16Array(length)
        : new Uint8Array(length)
  ) as I;
  let start = 0;
  let offset = 0;
  for (const part of hidden) {
    if (part.start > start) selected.set(indices.subarray(start, part.start), offset);
    offset += part.start - start;
    start = part.start + part.count;
  }
  selected.set(indices.subarray(start), offset);
  return { indices: selected, visible };
}

/** Precompute only the switches affecting this batch. Instances select an immutable view. */
export function prepareOutfit3D<I extends Indices, T>(
  parts: readonly ModelPart3D[],
  indices: I,
  create: (indices: I, visible: readonly ModelPart3D[]) => T,
) {
  const flags = outfitFlags3D(parts);
  if (!flags) return;
  if (!fitsOutfitBatch3D(flags)) throw new Error("Split the outfit into smaller batches");
  const views = new Map<number, T>();
  const distinct = new Map<string, T>();
  let mask = 0;
  do {
    // A fitted piece may require two items. All masks hiding the same ranges reuse one view.
    const key = parts.map((part) => (hiddenBy(part, mask) ? "0" : "1")).join("");
    if (!distinct.has(key)) {
      const selection = selectOutfit3D(parts, indices, mask);
      distinct.set(key, create(selection.indices, selection.visible));
    }
    views.set(mask, distinct.get(key)!);
    // Enumerate the subsets of the local flags, including non-consecutive high bits.
    mask = (mask - flags) & flags;
  } while (mask);
  return { flags, select: (outfit: number) => views.get(outfit & flags)! };
}
