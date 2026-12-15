import { EPSILON } from "./sizing";
import type { TrackMax, TrackSize } from "./types";

/** A pixel size, or sizing for the content alone: as small or as large as it goes. */
export type Available = number | "min-content" | "max-content";

export interface TrackItem {
  readonly start: number;
  readonly span: number;
  /** The least it accepts, its size when wrapping everywhere, and when not wrapping at all; with margins. */
  readonly minimum: () => number;
  readonly minContent: () => number;
  readonly maxContent: () => number;
}

interface Track {
  readonly min: number | "auto" | "min-content" | "max-content";
  readonly max: number | "auto" | "min-content" | "max-content" | "flex";
  readonly fr: number;
  base: number;
  limit: number;
}

const isFr = (v: TrackMax): v is { readonly fr: number } => typeof v === "object" && "fr" in v;

function makeTrack(size: TrackSize, available: Available): Track {
  const plain = (v: TrackSize["min"]) => {
    if (typeof v !== "object") return v;
    return typeof available === "number" ? v.fraction * available : "auto";
  };
  const min = plain(size.min);
  const max = isFr(size.max) ? "flex" : plain(size.max);
  const base = typeof min === "number" ? min : 0;
  return {
    min,
    max,
    fr: isFr(size.max) ? size.max.fr : 0,
    base,
    limit: typeof max === "number" ? Math.max(base, max) : Infinity,
  };
}

type Increase = Map<Track, number>;

/** Shares `space` equally, stopping each track at its limit; the rest goes to `beyond`. */
function share(tracks: readonly Track[], beyond: readonly Track[], space: number): Increase {
  const out: Increase = new Map(tracks.map((t) => [t, 0]));
  const room = (t: Track) => t.limit - t.base - (out.get(t) as number);
  let left = space;
  let open = tracks.filter((t) => room(t) > 0);
  while (left > EPSILON && open.length > 0) {
    const each = left / open.length;
    for (const t of open) {
      const add = Math.min(each, room(t));
      out.set(t, (out.get(t) as number) + add);
      left -= add;
    }
    open = open.filter((t) => room(t) > EPSILON);
  }
  if (left > EPSILON) {
    for (const t of beyond) out.set(t, (out.get(t) as number) + left / beyond.length);
  }
  return out;
}

const intrinsicMax = (t: Track) =>
  t.max === "auto" || t.max === "min-content" || t.max === "max-content";
const sum = (tracks: readonly Track[], of: (t: Track) => number) =>
  tracks.reduce((total, t) => total + of(t), 0);

/**
 * Makes room for items that span several tracks, all of the same span together: each track grows by the most
 * that one of them asks for, so their order does not matter.
 */
function fitSpanning(tracks: readonly Track[], items: readonly TrackItem[], gap: number): void {
  const spanned = (i: TrackItem) => tracks.slice(i.start, i.start + i.span);
  const flexible = (i: TrackItem) => spanned(i).filter((t) => t.max === "flex");
  const step = (
    affects: (t: Track) => boolean,
    increase: (item: TrackItem, affected: readonly Track[]) => Increase,
    apply: (t: Track, by: number) => void,
  ) => {
    const planned: Increase = new Map();
    for (const item of items) {
      const own = flexible(item);
      const affected = (own.length > 0 ? own : spanned(item)).filter(affects);
      if (affected.length === 0) continue;
      for (const [t, by] of increase(item, affected)) {
        planned.set(t, Math.max(planned.get(t) ?? 0, by));
      }
    }
    for (const [t, by] of planned) apply(t, by);
  };
  const missing = (item: TrackItem, size: number, of: (t: Track) => number) =>
    Math.max(0, size - gap * (item.span - 1) - sum(spanned(item), of));

  const raiseBase = (affects: (t: Track) => boolean, size: (i: TrackItem) => number) =>
    step(
      affects,
      (item, affected) => {
        const space = missing(item, size(item), (t) => t.base);
        if (affected[0]?.max === "flex") {
          const weights = sum(affected, (t) => t.fr);
          return new Map(
            affected.map((t) => [
              t,
              weights > 0 ? (space * t.fr) / weights : space / affected.length,
            ]),
          );
        }
        const growing = affected.filter(intrinsicMax);
        return share(affected, growing.length > 0 ? growing : affected, space);
      },
      (t, by) => {
        t.base += by;
        t.limit = Math.max(t.limit, t.base);
      },
    );
  raiseBase(
    (t) => typeof t.min !== "number",
    (i) => i.minimum(),
  );
  raiseBase(
    (t) => t.min === "min-content" || t.min === "max-content",
    (i) => i.minContent(),
  );
  raiseBase(
    (t) => t.min === "max-content",
    (i) => i.maxContent(),
  );

  /** Tracks whose limit was only just set; more content may still raise it. */
  const fresh = new Set<Track>();
  const reached = (t: Track) => (t.limit === Infinity ? t.base : t.limit);
  const raiseLimit = (affects: (t: Track) => boolean, size: (i: TrackItem) => number) =>
    step(
      affects,
      (item, affected) => {
        const open = affected.filter((t) => t.limit === Infinity || fresh.has(t));
        const growing = open.length > 0 ? open : affected;
        const by = missing(item, size(item), reached) / growing.length;
        return new Map(growing.map((t) => [t, by]));
      },
      (t, by) => {
        if (t.limit === Infinity) fresh.add(t);
        t.limit = reached(t) + by;
      },
    );
  raiseLimit(intrinsicMax, (i) => i.minContent());
  raiseLimit(
    (t) => t.max === "auto" || t.max === "max-content",
    (i) => i.maxContent(),
  );
}

/** Size of 1fr when the tracks share `space`; tracks that need more than their share count as fixed. */
function frSize(tracks: readonly Track[], space: number): number {
  const fixed = new Set<Track>();
  for (;;) {
    const flexible = tracks.filter((t) => t.max === "flex" && !fixed.has(t));
    const used = sum(
      tracks.filter((t) => t.max !== "flex" || fixed.has(t)),
      (t) => t.base,
    );
    const size =
      Math.max(0, space - used) /
      Math.max(
        1,
        sum(flexible, (t) => t.fr),
      );
    const tooSmall = flexible.filter((t) => t.fr * size < t.base - EPSILON);
    if (tooSmall.length === 0) return size;
    for (const t of tooSmall) fixed.add(t);
  }
}

/** CSS Grid section 12.4 to 12.8. `stretch`: auto tracks take what is left. */
export function sizeTracks(
  sizes: readonly TrackSize[],
  available: Available,
  gap: number,
  items: readonly TrackItem[],
  stretch: boolean,
): number[] {
  const tracks = sizes.map((s) => makeTrack(s, available));
  const sizedByContent = typeof available !== "number";

  for (const item of items) {
    if (item.span !== 1) continue;
    const t = tracks[item.start] as Track;
    if (t.min === "min-content") t.base = Math.max(t.base, item.minContent());
    else if (t.min === "max-content") t.base = Math.max(t.base, item.maxContent());
    else if (t.min === "auto") {
      const size =
        sizedByContent && t.max !== "flex"
          ? Math.max(item.minimum(), Math.min(item.minContent(), t.limit))
          : item.minimum();
      t.base = Math.max(t.base, size);
    }
    if (intrinsicMax(t)) {
      const size = t.max === "min-content" ? item.minContent() : item.maxContent();
      t.limit = Math.max(t.limit === Infinity ? 0 : t.limit, size);
    }
  }
  for (const t of tracks) t.limit = Math.max(t.limit, t.base);

  const crossesFlex = (i: TrackItem) =>
    tracks.slice(i.start, i.start + i.span).some((t) => t.max === "flex");
  const spanning = items.filter((i) => i.span > 1);
  const fixed = spanning.filter((i) => !crossesFlex(i));
  for (const span of [...new Set(fixed.map((i) => i.span))].sort((a, b) => a - b)) {
    fitSpanning(
      tracks,
      fixed.filter((i) => i.span === span),
      gap,
    );
  }
  fitSpanning(tracks, spanning.filter(crossesFlex), gap);
  for (const t of tracks) if (t.limit === Infinity) t.limit = t.base;

  const gaps = gap * Math.max(0, tracks.length - 1);
  if (available === "max-content") {
    for (const t of tracks) if (t.max !== "flex") t.base = t.limit;
  } else if (available !== "min-content") {
    const free = available - gaps - sum(tracks, (t) => t.base);
    const growable = tracks.filter((t) => t.max !== "flex" && t.limit > t.base);
    const room = sum(growable, (t) => t.limit - t.base);
    if (free > 0) {
      for (const [t, by] of share(growable, [], Math.min(free, room))) t.base += by;
    }
  }

  const flexible = tracks.filter((t) => t.max === "flex");
  if (flexible.length > 0 && available !== "min-content") {
    let fr: number;
    if (available === "max-content") {
      fr = Math.max(...flexible.map((t) => t.base / Math.max(1, t.fr)));
      for (const item of items) {
        if (!crossesFlex(item)) continue;
        const spanned = tracks.slice(item.start, item.start + item.span);
        fr = Math.max(fr, frSize(spanned, item.maxContent() - gap * (item.span - 1)));
      }
    } else {
      fr = frSize(tracks, available - gaps);
    }
    for (const t of flexible) t.base = Math.max(t.base, t.fr * fr);
  }

  if (stretch && typeof available === "number") {
    const autos = tracks.filter((t) => t.max === "auto");
    const free = available - gaps - sum(tracks, (t) => t.base);
    if (free > 0) for (const t of autos) t.base += free / autos.length;
  }
  return tracks.map((t) => t.base);
}
