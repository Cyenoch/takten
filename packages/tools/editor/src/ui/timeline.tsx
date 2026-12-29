import * as stylex from "@stylexjs/stylex";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { Button } from "./button";
import { useHeldKey } from "./held";
import { ContextMenu } from "./menu";
import type { Drag } from "./numberField";
import { shared } from "./shared";
import {
  clean,
  drawRows,
  drawRuler,
  KEY_RADIUS,
  TIMELINE_COLORS,
  type PlacedRow,
  type TimelinePalette,
  type TimelineRow,
} from "./timelineDraw";
import { fitting, secondsAt, xOf, zoomed, type TimeView } from "./timelineScale";
import { wheelZoomFactor } from "./zoom";
import { color, radius, size, space } from "./tokens.stylex";

export type { TimelineRow } from "./timelineDraw";

/** Pixels the pointer has to move before a press becomes a drag. */
const DRAG_START = 3;
/** Pixels around the middle of a key that belong to it. */
const REACH = KEY_RADIUS + 3;
/** Rows of height that the values of a curve get. */
const CURVE_ROWS = 3;
/** Pixels of height. */
const RULER = 32;

const styles = stylex.create({
  box: {
    position: "relative",
    display: "grid",
    gridTemplateColumns: "var(--heads) minmax(0, 1fr)",
    gridTemplateRows: "auto auto minmax(0, 1fr)",
    minWidth: 0,
    minHeight: 0,
    outline: "none",
  },
  toolbar: {
    gridColumn: "1 / -1",
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    minHeight: 30,
    overflowX: "auto",
    paddingInline: space.m,
    paddingBlock: space.xs,
    backgroundColor: color.rail,
    boxShadow: `inset 0 -1px 0 ${color.line}`,
  },
  heads: (width: number) => ({ "--heads": `${width}px` }),
  corner: {
    display: "flex",
    alignItems: "center",
    minWidth: 0,
    paddingInline: space.s,
    boxShadow: `inset 0 -1px 0 ${color.line}`,
  },
  ruler: {
    position: "relative",
    height: RULER,
    overflow: "hidden",
    touchAction: "none",
    cursor: "ew-resize",
    boxShadow: `inset 1px -1px 0 ${color.line}`,
  },
  canvas: { position: "absolute", top: 0, left: 0 },
  scroller: { gridColumn: "1 / -1", position: "relative", overflow: "auto", overflowX: "hidden" },
  // The scroll bar covers some of the rows, and must not make them narrower than the ruler.
  sized: (width: number, height: number) => ({ width, height }),
  tall: (height: number) => ({ height }),
  content: {
    display: "grid",
    gridTemplateColumns: "var(--heads) minmax(0, 1fr)",
    minHeight: "100%",
  },
  list: { position: "relative", minWidth: 0 },
  head: {
    position: "absolute",
    insetInline: 0,
    display: "flex",
    alignItems: "center",
    minWidth: 0,
    paddingInline: space.s,
    boxShadow: `inset 0 -1px 0 ${color.line}`,
    userSelect: "none",
  },
  stickyCategoryHead: {
    zIndex: 2,
    backgroundColor: color.rail,
  },
  high: { alignItems: "flex-start" },
  at: (top: number, height: number) => ({ top, height }),
  active: { backgroundColor: color.field },
  foot: { position: "absolute", insetInline: 0, padding: space.s },
  grid: {
    position: "sticky",
    top: 0,
    overflow: "hidden",
    touchAction: "none",
    cursor: "default",
    boxShadow: `inset 1px 0 0 ${color.line}`,
  },
  playhead: {
    position: "absolute",
    insetBlock: 0,
    left: 0,
    width: 1,
    marginInlineStart: -0.5,
    backgroundColor: color.accent,
    pointerEvents: "none",
  },
  grip: {
    position: "absolute",
    bottom: 0,
    left: -5,
    width: 11,
    height: 12,
    backgroundColor: color.accent,
    clipPath: "polygon(0 0, 100% 0, 100% 55%, 50% 100%, 0 55%)",
  },
  x: (x: number) => ({ transform: `translateX(${x}px)` }),
  picked: {
    position: "absolute",
    borderRadius: 2,
    backgroundColor: color.hover,
    boxShadow: `inset 0 0 0 1px ${color.accent}`,
    pointerEvents: "none",
  },
  place: (left: number, top: number, width: number, height: number) => ({
    left,
    top,
    width,
    height,
  }),
  end: {
    position: "absolute",
    insetBlock: 0,
    left: -4,
    width: 9,
    cursor: "ew-resize",
    touchAction: "none",
    "::after": {
      content: '""',
      position: "absolute",
      insetBlock: 4,
      left: 3,
      width: 3,
      borderRadius: 2,
      backgroundColor: { default: color.muted, ":hover": color.ink },
    },
  },
  span: {
    position: "absolute",
    left: 0,
    bottom: 0,
    height: 4,
    backgroundColor: color.accent,
    opacity: 0.5,
    pointerEvents: "none",
  },
  wide: (width: number) => ({ width }),
  side: {
    position: "absolute",
    bottom: 0,
    left: -5,
    width: 10,
    height: 10,
    cursor: "col-resize",
    touchAction: "none",
    borderRadius: 2,
    backgroundColor: color.accent,
    boxShadow: `0 0 0 1px ${color.panel}`,
  },
  tag: {
    position: "absolute",
    top: 1,
    left: 0,
    paddingInline: space.m,
    borderRadius: radius.control,
    fontSize: size.small,
    lineHeight: "18px",
    whiteSpace: "nowrap",
    color: color.onAccent,
    backgroundColor: color.accent,
    pointerEvents: "none",
  },
  over: { outline: `2px solid ${color.accent}`, outlineOffset: -2 },
  probe: {
    position: "absolute",
    width: 0,
    height: 0,
    overflow: "hidden",
    visibility: "hidden",
    fontSize: size.small,
  },
  swatch: (value: string) => ({ color: value }),
  line: { width: 1, height: size.row },
});

export interface TimelineKey {
  readonly row: string;
  readonly time: number;
}

/** A change of the times of every selected key that is one step in the history. */
export interface TimelineDrag {
  /** Seconds from where they were. */
  move(seconds: number): void;
  scale(pivot: number, factor: number): void;
  commit(): void;
  bail(): void;
}

/** Seconds that can change on every frame without rendering the whole time line. */
export interface LiveTime {
  get(): number;
  subscribe(listener: () => void): () => void;
}

const NO_SUBSCRIBE = () => () => {};
const readTime = (time: number | LiveTime): number =>
  typeof time === "number" ? time : time.get();

function Playhead({
  time,
  view,
  width,
  grip = false,
}: {
  readonly time: number | LiveTime;
  readonly view: TimeView;
  readonly width: number;
  readonly grip?: boolean;
}) {
  const seconds = useSyncExternalStore(
    typeof time === "number" ? NO_SUBSCRIBE : time.subscribe,
    () => readTime(time),
  );
  const x = xOf(view, seconds);
  if (x < 0 || x > width) return null;
  return (
    <span {...(grip && { "data-playhead": "" })} {...stylex.props(styles.playhead, styles.x(x))}>
      {grip && <span {...stylex.props(styles.grip)} />}
    </span>
  );
}

export interface TimelineProps {
  readonly label: string;
  readonly rows: readonly TimelineRow[];
  /** By row. */
  readonly selected: ReadonlyMap<string, ReadonlySet<number>>;
  /** Id of the row that the keyboard is on. */
  readonly active: string | null;
  /** Seconds, all of them, or a live source so scrubbing moves only the playhead. */
  readonly time: number | LiveTime;
  readonly length: number;
  readonly stepDt: number;
  readonly words: {
    seconds(value: string): string;
    steps(value: string): string;
    /** Beside what is dragged. */
    at(seconds: number, row: TimelineRow | null): string;
    controls?: string;
    snap?: string;
    snapTitle?(enabled: boolean): string;
    fit?: string;
    fitTitle?: string;
  };
  readonly headWidth: number;
  readonly corner: ReactNode;
  /** Controls rendered directly in the timeline toolbar (e.g. Loop toggle). */
  readonly toolbar?: ReactNode;
  readonly snap?: boolean | "frames";
  onSnapChange?(snap: boolean): void;
  readonly foot?: ReactNode;
  /** Entries of the menu for what is selected. */
  readonly menu: ReactNode;
  /** Something that it takes is over it. */
  readonly isOver?: boolean;
  head(row: TimelineRow, focus: () => void): ReactNode;
  onSeek(seconds: number, exact: boolean): void;
  onActivate(row: string): void;
  onSelect(keys: readonly TimelineKey[], how: "replace" | "add" | "toggle"): void;
  onAdd(row: string, seconds: number): void;
  /** Null if what is selected cannot be moved or cloned. */
  onDragKeys(options?: { readonly clone?: boolean }): TimelineDrag | null;
  /** Null if the length cannot be changed. */
  onDragLength?(): Drag<number> | null;
  /** Keys that this does not know. */
  onKeyDown(event: KeyboardEvent): void;
}

interface Point {
  /** Pixels from the left edge of the times, and from the first row. */
  readonly x: number;
  readonly y: number;
}

/** What a press does once the pointer moves, and when it is let go without that. */
interface Press {
  readonly pointer: number;
  readonly from: Point;
  readonly listening: AbortController;
  isDrag: boolean;
  /** Returns false if there is nothing to drag. */
  begin(): boolean;
  move(to: Point, event: PointerEvent): void;
  end(how: "commit" | "bail"): void;
  click?(): void;
}

/** Colours as the canvas needs them, read again when the look of the page changes. */
function usePalette(probe: { readonly current: HTMLElement | null }): {
  readonly palette: TimelinePalette | null;
  readonly line: number;
} {
  const [look, setLook] = useState<{ palette: TimelinePalette | null; line: number }>({
    palette: null,
    line: 24,
  });
  useLayoutEffect(() => {
    const element = probe.current;
    const view = element?.ownerDocument.defaultView;
    if (!element || !view) return;
    const read = () => {
      const [line, ...swatches] = element.children;
      const colors = swatches.map((swatch) => view.getComputedStyle(swatch).color);
      const { fontSize, fontFamily } = view.getComputedStyle(element);
      setLook({
        palette: {
          ...(Object.fromEntries(
            TIMELINE_COLORS.map((name, i) => [name, colors[i]]),
          ) as unknown as TimelinePalette),
          font: `${fontSize} ${fontFamily}`,
        },
        line: (line as HTMLElement).offsetHeight,
      });
    };
    read();
    const scheme = view.matchMedia("(prefers-color-scheme: dark)");
    const observer = new MutationObserver(read);
    const { documentElement, body } = element.ownerDocument;
    for (const of of [documentElement, body]) {
      observer.observe(of, { attributeFilter: ["style", "class"] });
    }
    scheme.addEventListener("change", read);
    return () => {
      observer.disconnect();
      scheme.removeEventListener("change", read);
    };
  }, [probe]);
  return look;
}

export function useSize(of: { readonly current: HTMLElement | null }) {
  const [now, setNow] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = of.current;
    if (!element) return;
    const measure = () => setNow({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [of]);
  return now;
}

export interface StickyCategorySlot {
  readonly placed: PlacedRow;
  readonly contentTop: number;
  readonly viewportTop: number;
}

/** Finds the scrolled-past expanded summary row (`summary: true`) to pin at the timeline top edge. */
export function stickyCategoryAt(
  placed: readonly PlacedRow[],
  scroll: number,
  total: number,
): StickyCategorySlot | null {
  if (scroll <= 0) return null;
  let activeGroupIdx = -1;
  for (let i = 0; i < placed.length; i += 1) {
    const item = placed[i]!;
    if (!item.row.summary) continue;
    if (item.top < scroll) activeGroupIdx = i;
    else break;
  }
  if (activeGroupIdx < 0) return null;
  const group = placed[activeGroupIdx]!;
  let nextGroupTop = total;
  for (let i = activeGroupIdx + 1; i < placed.length; i += 1) {
    if (placed[i]!.row.summary) {
      nextGroupTop = placed[i]!.top;
      break;
    }
  }
  if (nextGroupTop <= group.top + group.height) return null;
  const contentTop = Math.min(scroll, nextGroupTop - group.height);
  const viewportTop = contentTop - scroll;
  if (viewportTop <= -group.height) return null;
  return { placed: group, contentTop, viewportTop };
}

/** Rows with keys over time, and a playhead. Keys are chosen with a press or a box, and dragged in time. */
export function Timeline(props: TimelineProps) {
  const { rows, selected, active, time, length, stepDt, words } = props;
  const probe = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const focus = () => box.current?.focus({ preventScroll: true });
  const scroller = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const [rulerCanvas, rowsCanvas] = [
    useRef<HTMLCanvasElement>(null),
    useRef<HTMLCanvasElement>(null),
  ];
  const { palette, line } = usePalette(probe);
  const { width } = useSize(ruler);
  const { height } = useSize(scroller);
  const [scroll, setScroll] = useState(0);
  /** Null fits the clip. */
  const [zoom, setZoom] = useState<TimeView | null>(null);
  const [ownSnap, setOwnSnap] = useState(true);
  const framesOnly = props.snap === "frames";
  const snap = framesOnly || (props.snap ?? ownSnap);
  const toggleSnap = () => {
    const next = !snap;
    if (props.snap === undefined) setOwnSnap(next);
    props.onSnapChange?.(next);
  };
  const [rect, setRect] = useState<readonly [Point, Point] | null>(null);
  const [tag, setTag] = useState<{ readonly time: number; readonly row: string | null } | null>(
    null,
  );
  const press = useRef<Press | null>(null);
  useEffect(() => () => press.current?.listening.abort(), []);
  /** While something is dragged, what is below the pointer must not move away. */
  const [held, setHeld] = useState<TimeView | null>(null);
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const view = useMemo(() => held ?? zoom ?? fitting(length, width), [held, zoom, length, width]);

  const placed = useMemo(() => {
    let top = 0;
    return rows.map((row): PlacedRow => {
      const at = { row, top, height: row.curve ? CURVE_ROWS * line : line };
      top += at.height;
      return at;
    });
  }, [rows, line]);
  const placedTotal = placed.at(-1) ? placed.at(-1)!.top + placed.at(-1)!.height : 0;
  const stickyCategory = useMemo(
    () => stickyCategoryAt(placed, scroll, placedTotal),
    [placed, scroll, placedTotal],
  );
  const stickyGroupIndex = useMemo(
    () => (stickyCategory ? placed.indexOf(stickyCategory.placed) : -1),
    [placed, stickyCategory],
  );
  const focusedRowIndex = useMemo(
    () => (focusedRowId ? rows.findIndex((row) => row.id === focusedRowId) : -1),
    [rows, focusedRowId],
  );
  const rangeExtractor = useCallback(
    (range: Range) => {
      const base = defaultRangeExtractor(range);
      const extras = [stickyGroupIndex, focusedRowIndex].filter((index) => index >= 0);
      if (extras.length === 0) return base;
      const next = new Set(base);
      for (const index of extras) next.add(index);
      if (next.size === base.length) return base;
      return Array.from(next).sort((a, b) => a - b);
    },
    [stickyGroupIndex, focusedRowIndex],
  );

  const hasGroups = useMemo(() => rows.some((row) => row.summary), [rows]);
  const activeIsGroup =
    active !== null && (rows.find((row) => row.id === active)?.summary ?? false);
  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: (index) => (rows[index]?.curve ? CURVE_ROWS * line : line),
    getItemKey: (index) => rows[index]?.id ?? index,
    rangeExtractor,
    scrollPaddingStart: hasGroups && !activeIsGroup ? line : 0,
    overscan: 4,
  });
  useLayoutEffect(() => {
    rowVirtualizer.measure();
  }, [rowVirtualizer, line, rows]);

  const total = rowVirtualizer.getTotalSize();
  const shown = rowVirtualizer.getVirtualItems().flatMap((item): PlacedRow[] => {
    const row = rows[item.index];
    return row ? [{ row, top: item.start, height: item.size }] : [];
  });

  useLayoutEffect(() => {
    if (!palette || !rulerCanvas.current || width === 0) return;
    const g = clean(rulerCanvas.current, width, RULER);
    if (g) drawRuler(g, palette, view, { width, height: RULER }, stepDt, words);
  }, [palette, view, width, stepDt, words]);
  useLayoutEffect(() => {
    if (!palette || !rowsCanvas.current || width === 0 || height === 0) return;
    const g = clean(rowsCanvas.current, width, height);
    const now = { scroll, length, active, selected };
    if (g) drawRows(g, palette, view, { width, height }, shown, now);
  }, [palette, view, width, height, shown, scroll, length, active, selected]);

  const activeIndex = rows.findIndex((row) => row.id === active);
  const isActiveThere = activeIndex >= 0;
  useLayoutEffect(() => {
    if (!isActiveThere) return;
    rowVirtualizer.scrollToIndex(activeIndex, { align: "auto" });
    // Not when rows above it change.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [active, isActiveThere]);

  const latest = useRef({ view, width });
  useEffect(() => void (latest.current = { view, width }));
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    // React's own wheel listeners cannot keep the page from zooming.
    const wheel = (event: WheelEvent) => {
      const { view: now } = latest.current;
      const left = ruler.current?.getBoundingClientRect().left ?? 0;
      if (event.clientX < left) return;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        setZoom(zoomed(now, wheelZoomFactor(event), event.clientX - left));
        return;
      }
      const across = event.shiftKey && event.deltaX === 0 ? event.deltaY : event.deltaX;
      if (Math.abs(across) <= Math.abs(event.shiftKey ? 0 : event.deltaY)) return;
      event.preventDefault();
      setZoom({ ...now, start: Math.max(0, now.start + across / now.scale) });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);

  // ---- The pointer ----

  const pointOf = ({ clientX, clientY }: { clientX: number; clientY: number }): Point => {
    const { left, top } = (grid.current as HTMLElement).getBoundingClientRect();
    return { x: clientX - left, y: clientY - top + (scroller.current?.scrollTop ?? 0) };
  };
  /** Without a modifier on a step when snapping is enabled, otherwise on a thousandth of a second. */
  const timeAt = (x: number, exact: boolean) => {
    const seconds = Math.max(0, secondsAt(view, x));
    const unit = !framesOnly && (!snap || exact) ? 0.001 : stepDt;
    return Math.round(seconds / unit) * unit;
  };
  const isExact = (event: { metaKey: boolean; ctrlKey: boolean }) => event.metaKey || event.ctrlKey;
  const rowAt = (y: number) => placed.find((at) => y >= at.top && y < at.top + at.height);
  const keyAt = ({ x, y }: Point): TimelineKey | null => {
    const at = rowAt(y);
    if (!at) return null;
    const span = at.row.spans?.find(
      ({ start, end }) => x >= xOf(view, start) && x < xOf(view, end),
    );
    if (span) return { row: at.row.id, time: span.start };
    const distance = (seconds: number) => Math.abs(xOf(view, seconds) - x);
    const [closest] = at.row.times
      .filter((seconds) => distance(seconds) <= REACH)
      .sort((a, b) => distance(a) - distance(b));
    return closest === undefined ? null : { row: at.row.id, time: closest };
  };
  const isSelected = ({ row, time: at }: TimelineKey) => selected.get(row)?.has(at) ?? false;

  const end = (how: "commit" | "bail") => {
    const now = press.current;
    if (!now) return;
    press.current = null;
    now.listening.abort();
    setHeld(null);
    setTag(null);
    setRect(null);
    if (now.isDrag) now.end(how);
    else if (how === "commit") now.click?.();
  };
  const start = (
    event: PointerEvent<HTMLElement>,
    what: Omit<Press, "pointer" | "from" | "listening" | "isDrag">,
    isDrag = false,
  ) => {
    // One finger at a time.
    if (press.current) return;
    const { pointerId: pointer, currentTarget: element } = event;
    element.setPointerCapture(pointer);
    const listening = new AbortController();
    element.ownerDocument.addEventListener(
      "keydown",
      (key) => {
        key.preventDefault();
        key.stopPropagation();
        if (key.key === "Escape") end("bail");
      },
      { capture: true, signal: listening.signal },
    );
    press.current = { ...what, pointer, from: pointOf(event), listening, isDrag: false };
    focus();
    if (isDrag) {
      press.current.isDrag = what.begin();
      setHeld(view);
      what.move(pointOf(event), event);
    }
  };
  const handlers = {
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const now = press.current;
      if (now?.pointer !== event.pointerId) return;
      const to = pointOf(event);
      if (!now.isDrag) {
        if (Math.hypot(to.x - now.from.x, to.y - now.from.y) < DRAG_START) return;
        if (!now.begin()) return;
        now.isDrag = true;
        setHeld(view);
      }
      now.move(to, event);
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      if (press.current?.pointer === event.pointerId) end("commit");
    },
    onPointerCancel(event: PointerEvent<HTMLElement>) {
      if (press.current?.pointer === event.pointerId) end("bail");
    },
    onLostPointerCapture(event: PointerEvent<HTMLElement>) {
      if (press.current?.pointer === event.pointerId) end("bail");
    },
  };

  const pressRuler = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const before = readTime(time);
    start(
      event,
      {
        begin: () => true,
        move: (to, now) => props.onSeek(timeAt(to.x, isExact(now)), isExact(now)),
        end: (how) => how === "bail" && props.onSeek(before, true),
      },
      true,
    );
  };
  const pressEnd = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    let drag: Drag<number> | null = null;
    start(event, {
      begin: () => (drag = props.onDragLength?.() ?? null) !== null,
      move(to, now) {
        const seconds = timeAt(to.x, isExact(now));
        drag?.update(seconds);
        setTag({ time: seconds, row: null });
      },
      end: (how) => drag?.[how](),
    });
  };
  const pressSide = (side: 0 | 1) => (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !span) return;
    event.stopPropagation();
    const [pivot, from] = side === 0 ? [span[1], span[0]] : [span[0], span[1]];
    let drag: TimelineDrag | null = null;
    start(event, {
      begin: () => (drag = props.onDragKeys()) !== null,
      move(to, now) {
        const seconds = timeAt(to.x, isExact(now));
        drag?.scale(pivot, (seconds - pivot) / (from - pivot));
        setTag({ time: seconds, row: null });
      },
      end: (how) => drag?.[how](),
    });
  };
  const pressGrid = (event: PointerEvent<HTMLElement>) => {
    const from = pointOf(event);
    const key = keyAt(from);
    const at = rowAt(from.y);
    if (at) props.onActivate(at.row.id);
    if (event.button !== 0) {
      if (key && !isSelected(key)) props.onSelect([key], "replace");
      return;
    }
    if (!key) {
      let corner = from;
      start(event, {
        begin: () => true,
        move(to) {
          corner = to;
          setRect([from, to]);
        },
        end(how) {
          if (how === "bail") return;
          props.onSelect(keysIn(from, corner), event.shiftKey ? "add" : "replace");
        },
        click: () => !event.shiftKey && props.onSelect([], "replace"),
      });
      return;
    }
    const wasSelected = isSelected(key);
    if (event.shiftKey) return props.onSelect([key], "toggle");
    if (!wasSelected) props.onSelect([key], "replace");
    let drag: TimelineDrag | null = null;
    const clone = event.altKey;
    start(event, {
      begin: () => (drag = props.onDragKeys({ clone })) !== null,
      move(to, now) {
        const there = xOf(view, key.time) + to.x - from.x;
        const seconds = timeAt(there, isExact(now));
        drag?.move(seconds - key.time);
        setTag({ time: seconds, row: key.row });
      },
      end: (how) => drag?.[how](),
      click: () => wasSelected && props.onSelect([key], "replace"),
    });
  };
  const keysIn = (a: Point, b: Point): TimelineKey[] => {
    const [left, right] = [
      secondsAt(view, Math.min(a.x, b.x)),
      secondsAt(view, Math.max(a.x, b.x)),
    ];
    const [top, bottom] = [Math.min(a.y, b.y), Math.max(a.y, b.y)];
    return placed
      .filter((at) => at.top < bottom && at.top + at.height > top)
      .flatMap(({ row }) =>
        row.times
          .filter((seconds) => seconds >= left && seconds <= right)
          .map((seconds) => ({ row: row.id, time: seconds })),
      );
  };

  // ---- The keyboard ----

  const times = [...selected.values()].flatMap((of) => [...of]);
  const span =
    times.length > 1 && Math.max(...times) > Math.min(...times)
      ? ([Math.min(...times), Math.max(...times)] as const)
      : null;
  const heldKeys = useHeldKey<number>(() => {
    const drag = props.onDragKeys();
    const from = Math.min(...times);
    return {
      update: (steps) => {
        const to = from / stepDt + steps;
        // From between two steps, the first press goes to the one beside it.
        const step = steps > 0 ? Math.floor(to + 0.001) : Math.ceil(to - 0.001);
        drag?.move(step * stepDt - from);
      },
      commit: () => drag?.commit(),
      bail: () => drag?.bail(),
    };
  });
  const keyDown = (event: KeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    const used = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    if (press.current) return used();
    const { key } = event;
    const across = key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : 0;
    if (key === "Escape" && heldKeys.end("bail")) return used();
    if (across !== 0 && event.altKey && !event.metaKey && !event.ctrlKey) {
      used();
      if (times.length > 0)
        heldKeys.press(key, 0, 0, (n) => n + across * (event.shiftKey ? 10 : 1));
      return;
    }
    if (heldKeys.active) return used();
    const isPlain = !event.metaKey && !event.ctrlKey && !event.altKey;
    const factor = key === "+" || key === "=" ? 1.5 : key === "-" ? 1 / 1.5 : null;
    if (isPlain && factor !== null) {
      used();
      const x = Math.min(width, Math.max(0, xOf(view, readTime(time))));
      return setZoom(zoomed(view, factor, x));
    }
    if (isPlain && key === "0") {
      used();
      return setZoom(null);
    }
    props.onKeyDown(event);
  };

  const tagRow = tag && placed.find(({ row }) => row.id === tag.row)?.row;
  return (
    <div
      ref={box}
      role="application"
      aria-label={props.label}
      tabIndex={0}
      // For scripts that use it with the pointer.
      data-start={view.start}
      data-scale={view.scale}
      {...stylex.props(
        styles.box,
        shared.focus,
        styles.heads(props.headWidth),
        props.isOver && styles.over,
      )}
      onKeyDown={keyDown}
      onKeyUp={heldKeys.release}
      onBlur={() => void heldKeys.end("commit")}
    >
      <div ref={probe} aria-hidden {...stylex.props(styles.probe)}>
        <div {...stylex.props(styles.line)} />
        {TIMELINE_COLORS.map((name) => (
          <span key={name} {...stylex.props(styles.swatch(color[name]))} />
        ))}
      </div>
      <div
        role="toolbar"
        aria-label={words.controls ?? "Timeline controls"}
        {...stylex.props(styles.toolbar)}
      >
        {props.toolbar}
        {!framesOnly && (
          <Button
            look="quiet"
            icon="snap"
            pressed={snap}
            title={words.snapTitle?.(snap) ?? (snap ? "Snap to step (on)" : "Snap to step (off)")}
            onClick={toggleSnap}
          >
            {words.snap ?? "Snap"}
          </Button>
        )}
        <Button
          look="quiet"
          icon="frame"
          title={words.fitTitle ?? "Fit clip to view (0)"}
          onClick={() => setZoom(null)}
        >
          {words.fit ?? "Fit"}
        </Button>
      </div>
      <div {...stylex.props(styles.corner)}>{props.corner}</div>
      <div
        ref={ruler}
        data-ruler
        {...stylex.props(styles.ruler)}
        onPointerDown={pressRuler}
        {...handlers}
      >
        <canvas ref={rulerCanvas} {...stylex.props(styles.canvas, styles.sized(width, RULER))} />
        {props.onDragLength && (
          <span
            data-end
            {...stylex.props(styles.end, styles.x(xOf(view, length)))}
            onPointerDown={pressEnd}
            {...handlers}
          />
        )}
        {span && (
          <>
            <span
              {...stylex.props(
                styles.span,
                styles.wide((span[1] - span[0]) * view.scale),
                styles.x(xOf(view, span[0])),
              )}
            />
            {([0, 1] as const).map((side) => (
              <span
                key={side}
                data-side={side}
                {...stylex.props(styles.side, styles.x(xOf(view, span[side])))}
                onPointerDown={pressSide(side)}
                {...handlers}
              />
            ))}
          </>
        )}
        <Playhead time={time} view={view} width={width} grip />
        {tag && (
          <span
            {...stylex.props(
              styles.tag,
              shared.number,
              styles.x(Math.max(0, Math.min(width - 130, xOf(view, tag.time) + 8))),
            )}
          >
            {words.at(tag.time, tagRow ?? null)}
          </span>
        )}
      </div>
      <div
        ref={scroller}
        {...stylex.props(styles.scroller)}
        onScroll={(event) => setScroll(event.currentTarget.scrollTop)}
      >
        <div {...stylex.props(styles.content, styles.tall(total + (props.foot ? line + 8 : 0)))}>
          <div {...stylex.props(styles.list)}>
            {shown.map((at) => {
              const isSticky = stickyCategory?.placed.row.id === at.row.id;
              return (
                <div
                  key={at.row.id}
                  data-row={at.row.id}
                  data-sticky-category={isSticky ? "" : undefined}
                  onFocus={() => setFocusedRowId(at.row.id)}
                  onBlur={(event: FocusEvent<HTMLDivElement>) => {
                    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                    setFocusedRowId((prev) => (prev === at.row.id ? null : prev));
                  }}
                  {...stylex.props(
                    styles.head,
                    isSticky && styles.stickyCategoryHead,
                    styles.at(isSticky ? stickyCategory.contentTop : at.top, at.height),
                    at.row.curve !== undefined && styles.high,
                    at.row.id === active && styles.active,
                  )}
                >
                  {props.head(at.row, focus)}
                </div>
              );
            })}
            {props.foot && (
              <div {...stylex.props(styles.foot, styles.at(total, line + 8))}>{props.foot}</div>
            )}
          </div>
          <ContextMenu
            trigger={
              <div
                ref={grid}
                data-keys
                {...stylex.props(styles.grid, styles.tall(height))}
                onPointerDown={pressGrid}
                {...handlers}
                onDoubleClick={(event) => {
                  const point = pointOf(event);
                  const at = rowAt(point.y);
                  if (!at || keyAt(point)) return;
                  props.onAdd(at.row.id, timeAt(point.x, isExact(event)));
                }}
              >
                <canvas
                  ref={rowsCanvas}
                  {...stylex.props(styles.canvas, styles.sized(width, height))}
                />
                <Playhead time={time} view={view} width={width} />
                {rect && (
                  <span
                    {...stylex.props(
                      styles.picked,
                      styles.place(
                        Math.min(rect[0].x, rect[1].x),
                        Math.min(rect[0].y, rect[1].y) - scroll,
                        Math.abs(rect[0].x - rect[1].x),
                        Math.abs(rect[0].y - rect[1].y),
                      ),
                    )}
                  />
                )}
              </div>
            }
          >
            {props.menu}
          </ContextMenu>
        </div>
      </div>
    </div>
  );
}
