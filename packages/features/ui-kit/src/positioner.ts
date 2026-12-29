import { logger } from "@takten/log";
import type { Rect } from "@takten/math";
import {
  Box,
  createContext,
  onCleanup,
  Provide,
  read,
  setConcealed,
  signal,
  tryUseContext,
  useUi,
  type BoxProps,
  type FocusChannel,
  type PlayerSlot,
  type Reactive,
  type ReadSignal,
  type Ui,
  type UiChild,
  type UiNode,
} from "@takten/ui";
import {
  clipRectOf,
  isInside,
  onLayout,
  pointerRegionOf,
  screenRectOf,
  seatsOf,
  type MutableRect,
} from "@takten/ui/compose";

import {
  place,
  roomBeside,
  type Align,
  type PlaceRequest,
  type Placement,
  type Side,
} from "./place";

export type { Align, Side };

const log = logger("ui-kit");

/** Between a popup and the edge of the safe area, in UI units. */
const EDGE = 8;
/** A tip is not wrapped narrower than this to fit beside its anchor, in UI units. */
const MIN_TIP_WIDTH = 80;
/** A tip narrowed to the room beside its anchor takes the widest of these steps below its full width that fits. */
const NARROW_STEP = 8;
/** Sizes kept per tip, and numbers per size. */
const SLOTS = 12;
const SLOT = 7;
const UNKNOWN = 0;
const MEASURED = 1;
const ESTIMATED = 2;
const HORIZONTAL: readonly Side[] = ["left", "right"];
/** An obstacle for the popups of every seat. */
const ANY_SEAT = -1;
/** Slot of popups whose anchor belongs to no seat. */
const NO_SEAT = 4;

export interface PositionerProps extends Omit<
  BoxProps,
  "position" | "left" | "top" | "right" | "bottom" | "x" | "y" | "opacity" | "hit" | "children"
> {
  /** The node it belongs to. */
  readonly anchor: UiNode;
  /** Default "bottom". */
  readonly side?: Side;
  /** Along the edge of the anchor. Default "start". */
  readonly align?: Align;
  /** Gap to the anchor in UI units. Default 6. */
  readonly offset?: number;
  /**
   * Default true: it takes input, so it is placed before tips, never hides, and shrinks to the room there is. False
   * for tips: one per seat, docked in a corner or hidden when there is no room.
   */
  readonly interactive?: boolean;
  /** Only the requested side and its opposite. Default: all four sides for tips, the axis for interactive popups. */
  readonly sides?: "all" | "axis";
  /** At least as wide as the anchor. */
  readonly matchWidth?: boolean;
  /** The anchor is gone or scrolled out of view. Interactive popups should close here. */
  readonly onLost?: () => void;
  /**
   * The least room an interactive popup needs along the side it shrinks on, such as one row of a menu. With less it
   * does not open: it takes no input and calls `onNoRoom` (else `onLost`). Default 1.
   */
  readonly minRoom?: Reactive<number>;
  readonly onNoRoom?: () => void;
  /**
   * For tips: how many ways it can lay out what it shows, most wanted first (e.g. two cards one below the other,
   * side by side, or one card and a summary of the other); `state.arrangement` says which to show. It takes the first
   * that fits beside its anchor at the width of its area, else the first that fits narrowed to the room beside it,
   * else the first that fits in a corner. Default 1.
   */
  readonly arrangements?: Reactive<number>;
}

/** What a popup can be styled by. */
export interface PositionerState {
  readonly side: ReadSignal<Side>;
  /** In a corner of the seat's area instead of next to the anchor. */
  readonly docked: ReadSignal<boolean>;
  /** No room anywhere (tips only), or its anchor is out of view: drawn as nothing and takes no input. */
  readonly hidden: ReadSignal<boolean>;
  /** The most it may take: the width of its area, and the height left on its side when it had to shrink. */
  readonly maxWidth: ReadSignal<number | undefined>;
  readonly maxHeight: ReadSignal<number | undefined>;
  /** Smaller than its content wanted: a tip narrowed beside its anchor, a popup shrunk to the room it has. */
  readonly narrowed: ReadSignal<boolean>;
  /** Which of `arrangements` it is placed for; 0 without them. */
  readonly arrangement: ReadSignal<number>;
  /** Anchor center along the shared edge, in UI units relative to the popup box origin. */
  readonly anchorOffset: ReadSignal<number>;
}

const PositionerContext = createContext<PositionerState | undefined>("ui-kit.positioner");

/** Returns the enclosing `PositionerState` when rendered inside `Positioner`, `Popover`, or `Tooltip`. */
export function usePositionerState(): PositionerState | undefined {
  return tryUseContext(PositionerContext);
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const newRect = (): MutableRect => ({ x: 0, y: 0, width: 0, height: 0 });

interface Entry {
  readonly node: UiNode;
  readonly arrangements: Reactive<number> | undefined;
  readonly arrangement: ReturnType<typeof signal<number>>;
  /**
   * Tips: sizes measured as laid out, `SLOT` numbers each (arrangement, width limit, width and height as drawn,
   * overflow left and top, box width), `SLOTS` of them; arrangement -1 is a free slot.
   */
  readonly sizes: number[];
  /** Where the next measurement goes when no slot is free. */
  sizeNext: number;
  /**
   * This frame: the arrangement and width limit it was shown with when the frame began (arrangement -1: hidden),
   * to go back to when a size taken from a wider layout turns out not to fit; and the full width of its area.
   */
  shownK: number;
  shownLimit: number;
  full: number;
  readonly anchor: UiNode;
  readonly side: Side;
  readonly align: Align;
  readonly offset: number;
  readonly interactive: boolean;
  readonly sides: "all" | "axis";
  readonly order: number;
  readonly onLost: (() => void) | undefined;
  readonly minRoom: Reactive<number>;
  readonly onNoRoom: (() => void) | undefined;
  readonly x: ReturnType<typeof signal<number>>;
  readonly y: ReturnType<typeof signal<number>>;
  readonly placedSide: ReturnType<typeof signal<Side>>;
  readonly docked: ReturnType<typeof signal<boolean>>;
  readonly hidden: ReturnType<typeof signal<boolean>>;
  readonly maxWidth: ReturnType<typeof signal<number | undefined>>;
  readonly maxHeight: ReturnType<typeof signal<number | undefined>>;
  readonly narrowed: ReturnType<typeof signal<boolean>>;
  readonly minWidth: ReturnType<typeof signal<number | undefined>> | undefined;
  readonly anchorOffset: ReturnType<typeof signal<number>>;
  previous: Side | undefined;
  /** Interactive popups: shrunk to the room there is along one axis; `natural` is its size before. */
  shrunk: { readonly vertical: boolean; readonly natural: number; room: number } | undefined;
  /** The anchor on the screen this frame, if any of it is in view. */
  readonly anchorRect: MutableRect;
  anchorShown: boolean;
  /** The popup its anchor is in, such as the menu of a row with a tip. */
  host: Entry | undefined;
  /** Where it was drawn after this frame's placement, and how far that moved it. */
  readonly placed: MutableRect;
  /** The anchor and the area it was placed against this frame, and the obstacle slot of its own rect. */
  readonly usedAnchor: MutableRect;
  readonly usedArea: MutableRect;
  ownSlot: number;
  shown: boolean;
  movedX: number;
  movedY: number;
  slot: number;
  lostReported: boolean;
  /** Its "no room" warning was given since it was last shown. */
  warned: boolean;
}

const isVertical = (side: Side): boolean => side === "top" || side === "bottom";

const byPriority = (a: Entry, b: Entry): number =>
  Number(b.interactive) - Number(a.interactive) || a.slot - b.slot || a.order - b.order;

/** Place the open popups together against the settled content so that they stay clear of each other. */
class Registry {
  private readonly exiting = new Map<UiNode, UiNode>();
  private readonly entries: Entry[] = [];
  /** What popups must not cover, and the popup each of them is in (it does not count for that popup). */
  private readonly obstacles: MutableRect[] = [];
  private readonly owners: (UiNode | undefined)[] = [];
  /** The seat an obstacle is for, or `ANY_SEAT`. */
  private readonly seatOf: number[] = [];
  /** The node kept clear an obstacle comes from, if any. */
  private readonly clearOf: (UiNode | undefined)[] = [];
  private readonly clears: { readonly node: UiNode; readonly seat: number }[] = [];
  private obstacleCount = 0;
  /** The first obstacles, what the host draws, count as part of the bounds. */
  private boundaryCount = 0;
  /** The obstacles of the popup being placed. */
  private readonly own: MutableRect[] = [];
  private nextOrder = 0;
  /** Popups that grew this frame with content outside their box, and the callback that moves them after layout. */
  private readonly growing: Entry[] = [];
  private stopFix: (() => void) | undefined;
  private stop: (() => void) | undefined;
  private readonly seats: FocusChannel[] = [];
  private readonly safe: MutableRect = newRect();
  private readonly bounds: MutableRect = newRect();
  private readonly area: MutableRect = newRect();
  private readonly anchorBox: MutableRect = newRect();
  private readonly drawn: MutableRect = newRect();
  private readonly latestTip: number[] = [-1, -1, -1, -1, -1];
  private readonly out: Placement = { x: 0, y: 0, side: "bottom", docked: false, room: Infinity };
  /** A size a tip is tried at, from `sizeOf`. */
  private readonly cand: Size = { width: 0, height: 0, left: 0, top: 0 };
  private readonly probe: Placement = { x: 0, y: 0, side: "bottom", docked: false, room: Infinity };
  private readonly request: Mutable<PlaceRequest>;

  constructor(private readonly ui: Ui) {
    this.request = {
      anchor: this.anchorBox,
      width: 0,
      height: 0,
      side: "bottom",
      align: "start",
      offset: 0,
      bounds: this.bounds,
      obstacles: this.own,
      obstacleCount: 0,
      boundaryCount: 0,
      sides: "all",
      previous: undefined,
      dock: false,
    };
  }

  add(entry: Omit<Entry, "order">): () => void {
    const full: Entry = { ...entry, order: this.nextOrder++ };
    this.entries.push(full);
    this.stop ??= onLayout(this.ui, this.placeAll, "overlay");
    // A portal has its own input path. A lost anchor must disable it before focus dispatch.
    const stopInput = full.interactive
      ? onLayout(this.ui, () => {
          if (!full.lostReported) full.hidden.set(!anchorInView(full.anchor, full.anchorRect));
        })
      : undefined;
    return () => {
      stopInput?.();
      // A portaled exit can outlive its anchor, even with motion paused.
      if (full.node.styled && !this.ui.disposing) {
        if (!anchorInView(full.anchor, full.anchorRect)) setConcealed(full.node, true);
        else this.exiting.set(full.node, full.anchor);
      }
      const at = this.entries.indexOf(full);
      if (at >= 0) this.entries.splice(at, 1);
      this.stopIfIdle();
    };
  }

  private stopIfIdle(): void {
    if (this.entries.length > 0 || this.exiting.size > 0) return;
    this.stop?.();
    this.stop = undefined;
  }

  /** The next free obstacle slot, to be filled by the caller and kept with `keep`. */
  private slot(): MutableRect {
    let o = this.obstacles[this.obstacleCount];
    if (!o) {
      o = newRect();
      this.obstacles.push(o);
    }
    return o;
  }

  private keep(owner: UiNode | undefined, seat = ANY_SEAT, clear?: UiNode): void {
    this.seatOf[this.obstacleCount] = seat;
    this.clearOf[this.obstacleCount] = clear;
    this.owners[this.obstacleCount++] = owner;
  }

  /** What popups keep off besides anchors, focus and each other, until the returned function is called. */
  avoid(node: UiNode, seat: number): () => void {
    const clear = { node, seat };
    this.clears.push(clear);
    return () => {
      const at = this.clears.indexOf(clear);
      if (at >= 0) this.clears.splice(at, 1);
    };
  }

  /** Fills `own` with the obstacles of `entry`, without what is inside it, another seat's, or the slot `skip`. */
  private collectOwn(entry: Entry, skip: number): number {
    let count = 0;
    for (let i = 0; i < this.obstacleCount; i++) {
      if (i === skip || this.owners[i] === entry.node) continue;
      const seat = this.seatOf[i]!;
      // Kept clear for one seat: the popups of other seats may cover it, those of no seat may not.
      if (seat !== ANY_SEAT && entry.slot !== NO_SEAT && seat !== entry.slot) continue;
      // A node kept clear does not keep off the popups of what is in it, such as the tip of one of its rows.
      const clear = this.clearOf[i];
      if (clear && isInside(entry.anchor, clear)) continue;
      this.own[count++] = this.obstacles[i]!;
    }
    return count;
  }

  private copy(r: Rect, owner: UiNode | undefined): void {
    const o = this.slot();
    o.x = r.x;
    o.y = r.y;
    o.width = r.width;
    o.height = r.height;
    this.keep(owner);
  }

  private popupOf(node: UiNode): Entry | undefined {
    for (const entry of this.entries) if (isInside(node, entry.node)) return entry;
    return undefined;
  }

  private focusedRow(focus: {
    readonly focused: UiNode | undefined;
    readonly visible: boolean;
  }): void {
    const { focused } = focus;
    if (!focus.visible || !focused || focused.disposed) return;
    const host = this.popupOf(focused);
    // A focused item of a menu is part of the menu; it only matters to the popups of its row.
    if (host && host.interactive) return;
    if (visualRectOf(focused, this.slot())) this.keep(host?.node);
  }

  private readonly placeAll = (): void => {
    const { ui, entries, safe } = this;
    for (const [node, anchor] of this.exiting) {
      if (isInside(node, ui.root)) {
        if (anchorInView(anchor, this.anchorBox)) continue;
        setConcealed(node, true);
      }
      this.exiting.delete(node);
    }
    if (entries.length === 0) return this.stopIfIdle();
    const vp = ui.viewport.peek();
    const sa = vp.safeArea;
    safe.x = sa.left + EDGE;
    safe.y = sa.top + EDGE;
    safe.width = vp.width - sa.left - sa.right - 2 * EDGE;
    safe.height = vp.height - sa.top - sa.bottom - 2 * EDGE;

    // Everything that must stay visible, collected before anything is placed.
    this.obstacleCount = 0;
    for (const r of vp.occluded) this.copy(r, undefined);
    this.boundaryCount = this.obstacleCount;
    for (const clear of this.clears) {
      // Inside a popup it is part of that popup: no obstacle for it, and it moves with it.
      if (isDrawn(clear.node) && visualRectOf(clear.node, this.slot())) {
        this.keep(this.popupOf(clear.node)?.node, clear.seat, clear.node);
      }
    }
    for (const entry of entries) {
      entry.anchorShown = anchorInView(entry.anchor, entry.anchorRect);
      entry.host = this.popupOf(entry.anchor);
      entry.shown = false;
      if (entry.anchorShown) this.copy(entry.anchorRect, entry.host?.node);
      entry.slot = ui.focusChannelFor(entry.anchor)?.playerSlot ?? NO_SEAT;
    }
    const seats = seatsOf(ui, this.seats);
    for (const seat of seats) this.focusedRow(seat.focus);
    this.focusedRow(ui.focus);

    entries.sort(byPriority);
    const latest = this.latestTip;
    latest.fill(-1);
    for (const entry of entries) {
      if (!entry.interactive && entry.anchorShown) {
        latest[entry.slot] = Math.max(latest[entry.slot]!, entry.order);
      }
    }
    for (const entry of entries) this.placeOne(entry, seats);
  };

  private hide(entry: Entry): void {
    entry.hidden.set(true);
    entry.previous = undefined;
  }

  /** Closes an interactive popup that has nowhere to go, once; a tip only hides. */
  private lose(entry: Entry): void {
    this.hide(entry);
    if (entry.lostReported) return;
    entry.lostReported = true;
    entry.onLost?.();
  }

  /**
   * Runs once after the layout that gave the popups that changed size this frame their new size. One that still fits
   * the place it was given is moved so that what it draws keeps the edge that faces its anchor there; one that does
   * not (narrower text is taller) is placed again at its new size against this frame's anchors and popups, and only if
   * that fails is it hidden for the frame.
   */
  private readonly fixGrown = (): void => {
    this.stopFix?.();
    this.stopFix = undefined;
    for (const entry of this.growing) {
      const { node, placed } = entry;
      if (node.disposed) continue;
      measure(node);
      const w = extentRight - extentLeft;
      const h = extentBottom - extentTop;
      const box = screenRectOf(node, this.drawn);
      if (w <= placed.width + 0.5 && h <= placed.height + 0.5) {
        const side = entry.placedSide.peek();
        const drawnLeft = side === "left" ? placed.x + placed.width - w : placed.x;
        const drawnTop = side === "top" ? placed.y + placed.height - h : placed.y;
        const nx = Math.round(drawnLeft - extentLeft);
        const ny = Math.round(drawnTop - extentTop);
        entry.x.set(entry.x.peek() + nx - box.x);
        entry.y.set(entry.y.peek() + ny - box.y);
        syncAnchorOffset(entry, side, nx, ny);
        continue;
      }
      const { request: req, out } = this;
      copyRect(entry.usedAnchor, this.anchorBox);
      copyRect(entry.usedArea, this.bounds);
      const count = this.collectOwn(entry, entry.ownSlot);
      req.width = w;
      req.height = h;
      req.side = entry.side;
      req.align = entry.align;
      req.offset = entry.offset;
      req.obstacleCount = count;
      req.boundaryCount = this.boundaryCount;
      req.sides = entry.sides;
      req.previous = entry.placedSide.peek();
      req.dock = !entry.interactive;
      const own = this.obstacles[entry.ownSlot];
      if (!place(req, out)) {
        if (this.revert(entry, w, h, box)) {
          if (own) copyRect(placed, own);
          continue;
        }
        entry.hidden.set(true);
        entry.shown = false;
        if (own) own.width = own.height = 0;
        continue;
      }
      entry.placedSide.set(out.side);
      entry.docked.set(out.docked);
      const x = Math.round(out.x - extentLeft);
      const y = Math.round(out.y - extentTop);
      entry.x.set(entry.x.peek() + x - box.x);
      entry.y.set(entry.y.peek() + y - box.y);
      syncAnchorOffset(entry, out.side, x, y);
      placed.x = x + extentLeft;
      placed.y = y + extentTop;
      placed.width = w;
      placed.height = h;
      if (own) copyRect(placed, own);
    }
    this.growing.length = 0;
  };

  /**
   * Picks the first of `entry`'s arrangements that fits beside its anchor (the current one measured, the others by
   * the size they give), else the last. When that is another one than now, the request takes its size and true is
   * returned.
   */
  /**
   * How wide a tip can be beside its anchor, left or right, measured across the anchor's own height so that it is the
   * same for every arrangement of the content.
   */
  private sideRoom(): number {
    const req = this.request;
    const height = req.height;
    req.height = this.anchorBox.height;
    let room = 0;
    for (const side of HORIZONTAL) room = Math.max(room, roomBeside(req, side));
    req.height = height;
    return room;
  }

  /**
   * A tip whose size taken from a wider layout did not fit once laid out goes back, in the same frame, to what it
   * was shown as when the frame began, if that still fits; what it measured is kept, so it is not tried again.
   */
  private revert(entry: Entry, width: number, height: number, box: Rect): boolean {
    if (entry.interactive || entry.shownK < 0) return false;
    const k = entry.arrangement.peek();
    const limit = entry.maxWidth.peek();
    if (limit === undefined || (k === entry.shownK && Math.abs(limit - entry.shownLimit) < 0.5)) {
      return false;
    }
    remember(
      entry,
      k,
      limit,
      width,
      height,
      extentLeft,
      extentTop,
      entry.node.box.width,
      entry.full,
    );
    const { request: req, out, cand } = this;
    if (sizeOf(entry, entry.shownK, entry.shownLimit, cand) !== MEASURED) return false;
    req.width = cand.width;
    req.height = cand.height;
    if (!place(req, out)) return false;
    entry.arrangement.set(entry.shownK);
    entry.maxWidth.set(entry.shownLimit);
    entry.narrowed.set(entry.shownLimit < entry.full - 0.5);
    entry.placedSide.set(out.side);
    entry.docked.set(out.docked);
    const x = Math.round(out.x - cand.left);
    const y = Math.round(out.y - cand.top);
    entry.x.set(entry.x.peek() + x - box.x);
    entry.y.set(entry.y.peek() + y - box.y);
    syncAnchorOffset(entry, out.side, x, y);
    const placed = entry.placed;
    placed.x = x + cand.left;
    placed.y = y + cand.top;
    placed.width = cand.width;
    placed.height = cand.height;
    return true;
  }

  /** Places the request at `size` along one axis instead; on failure it keeps the place it had and its size. */
  private placeAt(vertical: boolean, size: number, width: number, height: number): boolean {
    const req = this.request;
    if (vertical) req.height = size;
    else req.width = size;
    if (place(req, this.probe)) {
      copyPlacement(this.probe, this.out);
      return true;
    }
    req.width = width;
    req.height = height;
    return false;
  }

  /** Closes an interactive popup with too little room to show what it must, once, with one warning. */
  private noRoom(entry: Entry): void {
    this.hide(entry);
    if (entry.lostReported) return;
    entry.lostReported = true;
    if (log.isEnabledFor("warning")) {
      log.warn("no room for a popup next to {anchor}; it does not open", {
        anchor: nameOf(entry.anchor),
      });
    }
    (entry.onNoRoom ?? entry.onLost)?.();
  }

  private placeOne(entry: Entry, seats: readonly FocusChannel[]): void {
    const { request: req, out, bounds, safe, anchorBox } = this;
    if (!entry.anchorShown) return this.lose(entry);
    if (!entry.interactive && this.latestTip[entry.slot] !== entry.order) return this.hide(entry);

    // Its anchor moved with the popup it is in; next to a row of a menu means next to the menu.
    const host = entry.host;
    const a = entry.anchorRect;
    anchorBox.x = a.x;
    anchorBox.y = a.y;
    anchorBox.width = a.width;
    anchorBox.height = a.height;
    if (host?.shown) {
      anchorBox.y += host.movedY;
      anchorBox.x = host.placed.x;
      anchorBox.width = host.placed.width;
    }

    bounds.x = safe.x;
    bounds.y = safe.y;
    bounds.width = safe.width;
    bounds.height = safe.height;
    if (seats.length > 1 && entry.slot !== NO_SEAT) {
      for (const seat of seats) {
        if (seat.playerSlot !== entry.slot) continue;
        const region = pointerRegionOf(seat);
        const area = region ?? (clipRectOf(seat.scope, this.area) ? this.area : undefined);
        if (!area) break;
        const x = Math.max(bounds.x, area.x);
        const y = Math.max(bounds.y, area.y);
        bounds.width = Math.max(0, Math.min(bounds.x + bounds.width, area.x + area.width) - x);
        bounds.height = Math.max(0, Math.min(bounds.y + bounds.height, area.y + area.height) - y);
        bounds.x = x;
        bounds.y = y;
      }
    }
    entry.minWidth?.set(a.width);
    copyRect(anchorBox, entry.usedAnchor);
    copyRect(bounds, entry.usedArea);

    // Its own obstacles: all but what is inside it and what only another seat keeps clear.
    const count = this.collectOwn(entry, -1);

    const { node } = entry;
    let shrunk = entry.shrunk;
    // Placed by everything it draws: content can stick out of its box on any side.
    measure(node);
    const width = extentRight - extentLeft;
    const height = extentBottom - extentTop;
    const left = extentLeft;
    const top = extentTop;
    req.width = width;
    req.height = height;
    req.side = entry.side;
    req.align = entry.align;
    req.offset = entry.offset;
    req.obstacleCount = count;
    req.boundaryCount = this.boundaryCount;
    req.sides = entry.sides;
    req.previous = entry.previous;
    req.dock = false;
    if (!entry.interactive) return this.placeTip(entry, width, height, left, top);
    let fits = place(req, out);
    let resized = false;
    if (fits && shrunk) {
      // Grows back as the room comes back, to its whole size once that fits. It is placed this frame at the size the
      // new limit lets it be drawn at, which the layout after this pass gives it before drawing.
      const room = roomBeside(req, out.side);
      const grown =
        isVertical(out.side) === shrunk.vertical && room > shrunk.room + 0.5
          ? Math.min(room, shrunk.natural)
          : undefined;
      if (this.placeAt(shrunk.vertical, shrunk.natural, width, height)) {
        entry.shrunk = undefined;
        resized = true;
      } else if (grown !== undefined && this.placeAt(shrunk.vertical, grown, width, height)) {
        shrunk.room = grown;
        resized = true;
      }
    }
    if (!fits) {
      // An interactive popup never covers anything: it takes the room there is, and what is in it scrolls. With no
      // room at all it closes rather than take input while it cannot be seen.
      if (out.room < read(entry.minRoom)) return this.noRoom(entry);
      const vertical = isVertical(out.side);
      if (!shrunk || shrunk.vertical !== vertical) {
        entry.shrunk = {
          vertical,
          natural: vertical ? height : width,
          room: out.room,
        };
      } else shrunk.room = out.room;
    }
    // The limits are for its box; what is placed absolutely outside the box (an arrow, a badge) takes the rest.
    entry.maxWidth.set(
      Math.max(
        0,
        (entry.shrunk && !entry.shrunk.vertical
          ? Math.min(entry.shrunk.room, bounds.width)
          : bounds.width) - outsideX,
      ),
    );
    entry.maxHeight.set(
      entry.shrunk?.vertical ? Math.max(0, entry.shrunk.room - outsideY) : undefined,
    );
    entry.narrowed.set(entry.shrunk !== undefined);
    this.showAt(entry, left, top, req.width, req.height, resized && (left < 0 || top < 0));
  }

  /**
   * Places a tip. Every frame it tries, in order, each arrangement at the full width of its area, then each narrowed
   * to the room beside the anchor, beside the anchor; then the same in a corner. A size comes from what was measured
   * for that arrangement and width; without that, from the same arrangement laid out wider (it is then at least as
   * tall, so a candidate rejected by it would not fit either), checked once laid out. An arrangement never measured
   * is laid out to be measured, hidden for that frame. What nothing fits shows nothing and keeps one layout.
   */
  private placeTip(entry: Entry, width: number, height: number, left: number, top: number): void {
    const { request: req, out, bounds, cand } = this;
    const count = Math.max(
      1,
      Math.floor(entry.arrangements === undefined ? 1 : read(entry.arrangements)),
    );
    // An arrangement the count no longer has (e.g. its content dropped a way of laying out) is not one of the ways to
    // remember a size for.
    const current = entry.arrangement.peek();
    const valid = current < count;
    const shown = Math.min(current, count - 1);
    const full = Math.max(0, bounds.width - outsideX);
    const limit = entry.maxWidth.peek();
    if (limit !== undefined && valid)
      remember(entry, shown, limit, width, height, left, top, entry.node.box.width, full);
    entry.full = full;
    entry.shownK = limit !== undefined && valid && !entry.hidden.peek() ? shown : -1;
    entry.shownLimit = limit ?? 0;
    // Narrowed to the room beside the anchor, in steps, so that an anchor that moves keeps finding what it measured.
    let narrow = -1;
    if (!(entry.sides === "axis" && isVertical(entry.side))) {
      const room = this.sideRoom() - outsideX;
      if (room < full - 0.5) {
        const stepped = full - NARROW_STEP * Math.ceil((full - room) / NARROW_STEP);
        if (stepped >= MIN_TIP_WIDTH) narrow = stepped;
      }
    }
    const candidates = narrow < 0 ? count : 2 * count;
    for (let dock = 0; dock < 2; dock++) {
      req.dock = dock === 1;
      for (let c = 0; c < candidates; c++) {
        const k = c % count;
        const w = c < count ? full : narrow;
        const known = sizeOf(entry, k, w, cand);
        if (known === UNKNOWN) {
          // Laid out this way to be measured; it shows the next frame.
          entry.arrangement.set(k);
          entry.maxWidth.set(w);
          entry.hidden.set(true);
          return;
        }
        req.width = cand.width;
        req.height = cand.height;
        if (!place(req, out)) continue;
        const same = k === shown && limit !== undefined && Math.abs(limit - w) < 0.5;
        entry.arrangement.set(k);
        entry.maxWidth.set(w);
        entry.maxHeight.set(undefined);
        entry.narrowed.set(w < full - 0.5);
        this.showAt(entry, cand.left, cand.top, cand.width, cand.height, !same);
        return;
      }
    }
    // Nothing fits: it shows nothing, and keeps one layout while that stays so.
    entry.arrangement.set(0);
    entry.maxWidth.set(full);
    entry.narrowed.set(false);
    if (!entry.warned && log.isEnabledFor("warning")) {
      entry.warned = true;
      log.warn("no room for a tip next to {anchor} or in a corner of its area; it is hidden", {
        anchor: nameOf(entry.anchor),
      });
    }
    this.hide(entry);
  }

  /**
   * Shows `entry` where `out` says, `width` by `height` as drawn, `left` and `top` how far what it draws reaches past
   * its box; with `verify`, it is checked again once its new layout is known.
   */
  private showAt(
    entry: Entry,
    left: number,
    top: number,
    width: number,
    height: number,
    verify: boolean,
  ): void {
    const out = this.out;
    const node = entry.node;
    entry.lostReported = false;
    entry.warned = false;
    entry.hidden.set(false);
    entry.previous = out.docked ? entry.previous : out.side;
    entry.placedSide.set(out.side);
    entry.docked.set(out.docked);
    // Where the node is drawn without the offset it has now; `out` is where what it draws begins.
    const drawn = screenRectOf(node, this.drawn);
    const x = Math.round(out.x - left);
    const y = Math.round(out.y - top);
    entry.movedX = x - drawn.x;
    entry.movedY = y - drawn.y;
    entry.x.set(entry.x.peek() + entry.movedX);
    entry.y.set(entry.y.peek() + entry.movedY);
    syncAnchorOffset(entry, out.side, x, y);
    const placed = entry.placed;
    placed.x = x + left;
    placed.y = y + top;
    placed.width = width;
    placed.height = height;
    entry.shown = true;
    if (verify) {
      // Its new size, or what sticks out of its box at that size, is only known after layout: it is fixed then.
      this.growing.push(entry);
      this.stopFix ??= onLayout(this.ui, this.fixGrown);
    }
    // What is inside it moved with it.
    for (let i = 0; i < this.obstacleCount; i++) {
      if (this.owners[i] !== node) continue;
      this.obstacles[i]!.x += entry.movedX;
      this.obstacles[i]!.y += entry.movedY;
    }
    entry.ownSlot = this.obstacleCount;
    this.copy(placed, undefined);
  }
}

interface Size {
  width: number;
  height: number;
  left: number;
  top: number;
}

/**
 * Keeps what was measured for `entry` laid out as arrangement `k` under width limit `limit`. A different size for the
 * same arrangement and limit means the content changed: everything measured before is forgotten. When no slot is
 * free, one of a narrowed width goes first, as the full widths of the area are tried first every frame.
 */
function remember(
  entry: Entry,
  k: number,
  limit: number,
  width: number,
  height: number,
  left: number,
  top: number,
  box: number,
  full: number,
): void {
  const sizes = entry.sizes;
  let at = -1;
  for (let i = 0; i < SLOTS; i++) {
    const o = i * SLOT;
    if (sizes[o] !== k || Math.abs(sizes[o + 1]! - limit) >= 0.5) continue;
    if (Math.abs(sizes[o + 2]! - width) >= 0.5 || Math.abs(sizes[o + 3]! - height) >= 0.5) {
      for (let j = 0; j < SLOTS; j++) sizes[j * SLOT] = -1;
    }
    at = i;
    break;
  }
  for (let i = 0; at < 0 && i < SLOTS; i++) if (sizes[i * SLOT] === -1) at = i;
  for (let n = 0; at < 0 && n < SLOTS; n++) {
    const i = (entry.sizeNext + n) % SLOTS;
    if (Math.abs(sizes[i * SLOT + 1]! - full) >= 0.5) at = i;
  }
  if (at < 0) at = entry.sizeNext % SLOTS;
  entry.sizeNext = (at + 1) % SLOTS;
  const o = at * SLOT;
  sizes[o] = k;
  sizes[o + 1] = limit;
  sizes[o + 2] = width;
  sizes[o + 3] = height;
  sizes[o + 4] = left;
  sizes[o + 5] = top;
  sizes[o + 6] = box;
}

/**
 * The size of arrangement `k` under width limit `limit`, into `out`: as measured, else from the same arrangement
 * measured under the narrowest wider limit (as wide at most as the new limit lets it be, and as tall: narrower it is
 * at least as tall), else unknown.
 */
function sizeOf(entry: Entry, k: number, limit: number, out: Size): number {
  const sizes = entry.sizes;
  let best = -1;
  for (let i = 0; i < SLOTS; i++) {
    const o = i * SLOT;
    if (sizes[o] !== k) continue;
    const at = sizes[o + 1]!;
    if (Math.abs(at - limit) < 0.5) {
      out.width = sizes[o + 2]!;
      out.height = sizes[o + 3]!;
      out.left = sizes[o + 4]!;
      out.top = sizes[o + 5]!;
      return MEASURED;
    }
    if (at > limit && (best < 0 || at < sizes[best * SLOT + 1]!)) best = i;
  }
  if (best < 0) return UNKNOWN;
  const o = best * SLOT;
  const overflow = sizes[o + 2]! - sizes[o + 6]!;
  out.width = Math.min(sizes[o + 2]!, limit + overflow);
  out.height = sizes[o + 3]!;
  out.left = sizes[o + 4]!;
  out.top = sizes[o + 5]!;
  return ESTIMATED;
}

const copyRect = (from: Rect, to: MutableRect): void => {
  to.x = from.x;
  to.y = from.y;
  to.width = from.width;
  to.height = from.height;
};

const childRectScratch: MutableRect = newRect();

function unionRect(out: MutableRect, has: boolean, r: Rect): boolean {
  if (!has) {
    copyRect(r, out);
    return true;
  }
  const x = Math.min(out.x, r.x);
  const y = Math.min(out.y, r.y);
  out.width = Math.max(out.x + out.width, r.x + r.width) - x;
  out.height = Math.max(out.y + out.height, r.y + r.height) - y;
  out.x = x;
  out.y = y;
  return true;
}

function expandVisualChildren(node: UiNode, out: MutableRect, has: boolean): boolean {
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i]!;
    if (child.disposed || child.layout.display === "none" || child.concealed) continue;
    if (clipRectOf(child, childRectScratch)) {
      has = unionRect(out, has, childRectScratch);
    }
    if (!child.clip && child.children.length > 0) {
      has = expandVisualChildren(child, out, has);
    }
  }
  return has;
}

/**
 * Effective post-scale visual bounds of `node` on screen, in UI units, clipped by any clipping ancestors.
 * When `node` does not clip its subtree, includes drawn descendants that scale or extend past `node`'s box.
 */
function visualRectOf(node: UiNode, out: MutableRect): boolean {
  let has = clipRectOf(node, out);
  if (!node.clip && node.children.length > 0) {
    has = expandVisualChildren(node, out, has);
  }
  return has;
}

let extentLeft = 0;
let extentTop = 0;
let extentRight = 0;
let extentBottom = 0;
/**
 * What absolutely placed content adds to its box at a distance from the box's edge that does not depend on the box's
 * size: past the start edge for content placed by `left`/`top` (or by nothing), past the end edge for content placed
 * by `right`/`bottom`. How far it reaches past the other edge changes as the box is limited, so it is not counted.
 */
let fixedLeft = 0;
let fixedTop = 0;
let fixedRight = 0;
let fixedBottom = 0;
/** How much a popup's absolutely placed content adds to its box on each axis. */
let outsideX = 0;
let outsideY = 0;

type Dim = UiNode["layout"]["inset"]["left"];

/**
 * How an absolutely placed node holds on along one axis: 1 by its start offset, 2 by its end offset, 3 by both (a
 * frame around the box), 0 by neither at a fixed distance.
 */
function holdBy(start: Dim, end: Dim): number {
  const byStart = typeof start === "number" || (start === undefined && end === undefined);
  const byEnd = typeof end === "number";
  return (byStart ? 1 : 0) | (byEnd ? 2 : 0);
}

/**
 * How far `node`'s subtree is drawn past its own box, without looking into what clips its content. `h` and `v` say
 * how the absolutely placed node it is in holds on (see `holdBy`); -1 outside of one.
 */
function reach(node: UiNode, x: number, y: number, h: number, v: number): void {
  const right = x + node.box.width;
  const bottom = y + node.box.height;
  extentLeft = Math.min(extentLeft, x);
  extentTop = Math.min(extentTop, y);
  extentRight = Math.max(extentRight, right);
  extentBottom = Math.max(extentBottom, bottom);
  if (h > 0 && h & 1) fixedLeft = Math.min(fixedLeft, x);
  if (h > 0 && h & 2) fixedRight = Math.max(fixedRight, right);
  if (v > 0 && v & 1) fixedTop = Math.min(fixedTop, y);
  if (v > 0 && v & 2) fixedBottom = Math.max(fixedBottom, bottom);
  if (node.clip) return;
  for (const child of node.children) {
    const { absolute, inset } = child.layout;
    // Inside a held node, a child is at a fixed distance from an edge only if it is itself placed absolutely by that
    // edge and the node holds that edge too; content in the flow can move with the node's size, so it does not count.
    const placedH =
      h < 0
        ? absolute
          ? holdBy(inset.left, inset.right)
          : -1
        : absolute
          ? h & holdBy(inset.left, inset.right)
          : 0;
    const placedV =
      v < 0
        ? absolute
          ? holdBy(inset.top, inset.bottom)
          : -1
        : absolute
          ? v & holdBy(inset.top, inset.bottom)
          : 0;
    reach(child, x + child.box.x, y + child.box.y, placedH, placedV);
  }
}

/**
 * The size of a popup as drawn: its content may be larger than the box the popup's limits leave it, such as a card
 * with a minimum width, however deep it sits.
 */
function measure(node: UiNode): void {
  extentLeft = 0;
  extentTop = 0;
  extentRight = 0;
  extentBottom = 0;
  fixedLeft = 0;
  fixedTop = 0;
  fixedRight = node.box.width;
  fixedBottom = node.box.height;
  reach(node, 0, 0, -1, -1);
  outsideX = fixedRight - fixedLeft - node.box.width;
  outsideY = fixedBottom - fixedTop - node.box.height;
}

const copyPlacement = (from: Placement, to: Placement): void => {
  to.x = from.x;
  to.y = from.y;
  to.side = from.side;
  to.docked = from.docked;
  to.room = from.room;
};

const nameOf = (node: UiNode): string => node.label ?? node.focusId ?? node.name;

const registries = new WeakMap<Ui, Registry>();

function registryOf(ui: Ui): Registry {
  let registry = registries.get(ui);
  if (!registry) {
    registry = new Registry(ui);
    registries.set(ui, registry);
  }
  return registry;
}

/**
 * No popup or tip covers `node` while it is drawn (as far as what it is in shows it), until the returned function is
 * called or the component that called it goes: a column of offers, a button the player has to reach. With `seat`,
 * that seat's popups and those of no seat keep off it. Call it while building the interface. Popups anchored inside
 * `node` may still sit next to their anchor in it.
 */
export function keepClearOfPopups(
  node: UiNode,
  options: { readonly seat?: PlayerSlot } = {},
): () => void {
  const stop = registryOf(node.ui).avoid(node, options.seat ?? ANY_SEAT);
  onCleanup(stop);
  return stop;
}

const syncAnchorOffset = (entry: Entry, side: Side, boxX: number, boxY: number): void => {
  const a = entry.usedAnchor;
  const vertical = side === "top" || side === "bottom";
  const center = vertical ? a.x + a.width * 0.5 : a.y + a.height * 0.5;
  entry.anchorOffset.set(center - (vertical ? boxX : boxY));
};

/** Whether `node` is drawn: attached to `ui.root`, not leaving, and not hidden/concealed. */
function isDrawn(node: UiNode): boolean {
  if (node.disposed) return false;
  let top: UiNode | null = null;
  for (let n: UiNode | null = node; n; n = n.parent) {
    if (n.layout.display === "none" || n.concealed || n.ui.leaving.has(n)) return false;
    top = n;
  }
  return top === node.ui.root;
}

function anchorInView(anchor: UiNode, out: MutableRect): boolean {
  return isDrawn(anchor) && visualRectOf(anchor, out);
}

/**
 * Keeps `content` next to `anchor` on the screen, also while things scroll, the window changes or the anchor moves,
 * without laying anything out. It never covers its anchor, a focused control of any seat, another popup or what the
 * host draws, and stays in the safe area (with several seats, in the area of its anchor's seat). Mount it in the
 * overlay layer, e.g. with `Overlay`.
 */
export function Positioner(
  props: PositionerProps,
  content: UiChild | ((state: PositionerState) => UiChild),
): UiNode {
  const {
    anchor,
    side = "bottom",
    align = "start",
    offset = 6,
    interactive = true,
    sides = interactive ? "axis" : "all",
    matchWidth = false,
    onLost,
    minRoom = 1,
    onNoRoom,
    arrangements,
    ...box
  } = props;
  const ui = useUi();
  const x = signal(0);
  const y = signal(0);
  const placedSide = signal<Side>(side);
  const docked = signal(false);
  const anchorRect = newRect();
  const hidden = signal(interactive && !anchorInView(anchor, anchorRect));
  // Laid out from the first frame under the width of the safe area, which is its limit without seats.
  const vp = ui.viewport.peek();
  const maxWidth = signal<number | undefined>(
    Math.max(0, vp.width - vp.safeArea.left - vp.safeArea.right - 2 * EDGE),
  );
  const maxHeight = signal<number | undefined>(undefined);
  const minWidth = matchWidth ? signal<number | undefined>(undefined) : undefined;
  const arrangement = signal(0);
  const narrowed = signal(false);
  const anchorOffset = signal(0);
  const state: PositionerState = {
    side: placedSide,
    docked,
    hidden,
    maxWidth,
    maxHeight,
    narrowed,
    arrangement,
    anchorOffset,
  };
  const node = Box(
    {
      ...box,
      position: "absolute",
      left: 0,
      top: 0,
      x,
      y,
      maxWidth,
      maxHeight,
      ...(minWidth && { minWidth }),
      opacity: () => (hidden() ? 0 : 1),
      hit: () => (hidden() ? "ignoreAll" : "ignoreSelf"),
    },
    Provide(PositionerContext, state, () =>
      typeof content === "function" ? content(state) : content,
    ),
  );
  onCleanup(
    registryOf(ui).add({
      node,
      anchor,
      side,
      align,
      offset,
      interactive,
      sides,
      onLost,
      minRoom,
      onNoRoom,
      arrangements,
      arrangement,
      sizes: Array.from({ length: SLOTS * SLOT }, () => -1),
      sizeNext: 0,
      shownK: -1,
      shownLimit: 0,
      full: 0,
      x,
      y,
      placedSide,
      docked,
      hidden,
      maxWidth,
      maxHeight,
      narrowed,
      minWidth,
      anchorOffset,
      previous: undefined,
      shrunk: undefined,
      anchorRect,
      anchorShown: false,
      host: undefined,
      placed: newRect(),
      usedAnchor: newRect(),
      usedArea: newRect(),
      ownSlot: -1,
      shown: false,
      movedX: 0,
      movedY: 0,
      slot: NO_SEAT,
      lostReported: false,
      warned: false,
    }),
  );
  return node;
}
