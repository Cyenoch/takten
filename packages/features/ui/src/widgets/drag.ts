import { Box, type BoxProps } from "../box";
import { portal, Provide, Show } from "../control";
import { useUi } from "../create";
import type { Content, UiChild } from "../element";
import { hitTest } from "../geometry";
import { isInside, type UiNode, type UiPointerEvent } from "../node";
import { DRAG_SLOP } from "../pointer";
import {
  createContext,
  onCleanup,
  read,
  signal,
  untrack,
  useContext,
  watch,
  type ReadSignal,
  type Signal,
} from "@takten/signals";
import { FOCUS_RING, NO_RING, type Style } from "../style";

interface Dragged {
  readonly data: unknown;
  readonly source: UiNode;
  readonly preview: ((data: unknown) => UiChild) | undefined;
  /** By keyboard or gamepad: the focus carries it. */
  readonly focused: boolean;
}

interface DragState {
  readonly current: Signal<Dragged | undefined>;
  readonly position: Signal<{ readonly x: number; readonly y: number }>;
  readonly over: Signal<UiNode | undefined>;
}

const DragContext = createContext<DragState>("DragArea");

export interface DragAreaProps {
  readonly children: Content | UiChild;
}

/** Things can be dragged between the `DropTarget`s made inside `content`. */
export function DragArea(props: DragAreaProps): UiChild;
export function DragArea(content: Content): UiChild;
export function DragArea(contentOrProps: Content | DragAreaProps): UiChild {
  const content = typeof contentOrProps === "function" ? contentOrProps : contentOrProps.children;
  const ui = useUi();
  const state: DragState = {
    current: signal<Dragged | undefined>(undefined),
    position: signal({ x: 0, y: 0 }),
    over: signal<UiNode | undefined>(undefined),
  };
  onCleanup(
    ui.onFrame(() => {
      const dragged = state.current.peek();
      if (!dragged) return;
      // The player went on with the mouse or a finger.
      const left = dragged.focused && !ui.focusVisible;
      if (left || !isInside(dragged.source, ui.root)) finish(state, undefined);
    }),
  );
  return Provide(DragContext, state, () => {
    portal(
      ui.overlays,
      Show(state.current, (dragged) => {
        const { preview, source, data } = dragged();
        return Box(
          {
            position: "absolute",
            hit: "ignoreAll",
            left: () => state.position().x - source.box.width / 2,
            top: () => state.position().y - source.box.height / 2,
            width: source.box.width,
            height: source.box.height,
            opacity: 0.9,
            enter: { scale: 0.9, opacity: 0.4 },
            transition: "fast",
            scale: 1.05,
          },
          preview?.(data),
        );
      }),
    );
    return typeof content === "function" ? content() : content;
  });
}

function finish(state: DragState, target: UiNode | undefined): void {
  const dragged = state.current.peek();
  state.over.peek()?.drop?.over(false);
  state.over.set(undefined);
  state.current.set(undefined);
  if (!dragged || !target || target.disposed || target.disabled) return;
  if (target.drop?.accepts(dragged.data)) target.drop.drop(dragged.data);
}

const dropTargetOf = (node: UiNode | undefined): UiNode | undefined => {
  for (let n: UiNode | null = node ?? null; n; n = n.parent) if (n.drop) return n;
  return undefined;
};

/** What is being carried in the `DragArea` around it, for showing what is missing meanwhile. */
export function useDragged(): ReadSignal<unknown> {
  const { current } = useContext(DragContext);
  return () => current()?.data;
}

export interface DraggableProps extends Omit<BoxProps, "opacity" | "onLongPress"> {
  /** What the target gets. */
  readonly data: unknown;
  /** The same when it is picked up with a long press, such as half of a stack. Not together with `hold`. */
  readonly longPressData?: unknown;
  /** What follows the pointer. */
  readonly preview?: (data: unknown) => UiChild;
  /** Start after holding still instead of at once, so a list it is in can still be scrolled. Default false. */
  readonly hold?: boolean;
}

/**
 * Pick it up with a finger or the mouse. With keyboard or gamepad: confirm picks it up, the arrows choose a
 * target, confirm drops it, back puts it back.
 */
export function Draggable(props: DraggableProps, children?: UiChild): UiNode {
  const { data, longPressData, preview, hold = false, ...rest } = props;
  if (hold && longPressData !== undefined) {
    throw new Error("[ui] Draggable: a long press cannot be both `hold` and `longPressData`");
  }
  const ui = useUi();
  const state = useContext(DragContext);
  let dragging = false;
  let ready = !hold;
  let finger: number | undefined;
  const mine = (e: UiPointerEvent) => (finger ??= e.id) === e.id;
  const begin = (carried: unknown) =>
    state.current.set({ data: carried, source: node, preview, focused: !dragging });
  const track = (e: UiPointerEvent) => {
    e.capture();
    state.position.set({ x: e.x, y: e.y });
    const found = dropTargetOf(
      hitTest(ui.root, e.x, e.y, (n) => n.hit === "block" || (n.drop !== undefined && !n.disabled)),
    );
    const takes = !found?.disabled && found?.drop?.accepts(state.current.peek()?.data);
    const over = takes ? found : undefined;
    const before = state.over.peek();
    if (over === before) return;
    before?.drop?.over(false);
    over?.drop?.over(true);
    state.over.set(over);
  };
  // `opacity` is bound while the node is still being made.
  const isCarried = () => {
    const dragged = state.current();
    return dragged !== undefined && dragged.source === node && dragged.data === data;
  };
  /** A key can have put it back meanwhile. */
  const carrying = () => dragging && state.current.peek()?.source === node;
  const stop = (target: UiNode | undefined) => {
    ready = !hold;
    const carried = carrying();
    dragging = false;
    if (carried) finish(state, target);
  };
  const node: UiNode = Box(
    {
      ...rest,
      focusStyle: rest.focusStyle ?? FOCUS_RING,
      opacity: () => (isCarried() ? 0.4 : 1),
      transition: rest.transition ?? "fast",
      style: [NO_RING, rest.style].flat(),
      ...(hold && { onLongPress: () => void (ready = true) }),
      ...(longPressData !== undefined && {
        onLongPress(x: number, y: number) {
          if (state.current.peek()) return;
          state.position.set({ x, y });
          dragging = !ui.focusVisible;
          begin(longPressData);
        },
      }),
      onPointerDown(e) {
        mine(e);
        rest.onPointerDown?.(e);
      },
      onPointerMove(e) {
        rest.onPointerMove?.(e);
        if (!mine(e)) return;
        if (!dragging) {
          const far = Math.max(Math.abs(e.x - e.startX), Math.abs(e.y - e.startY)) > DRAG_SLOP;
          // Something else may be carried already, by another finger.
          if (!ready || !far || state.current.peek()) return;
          dragging = true;
          begin(data);
        }
        if (carrying()) track(e);
      },
      onPointerUp(e) {
        rest.onPointerUp?.(e);
        if (!mine(e)) return;
        finger = undefined;
        // What it was over can be gone.
        if (carrying()) track(e);
        stop(state.over.peek());
      },
      onPointerCancel(e) {
        rest.onPointerCancel?.(e);
        if (!mine(e)) return;
        finger = undefined;
        stop(undefined);
      },
      onPress() {
        const carried = state.current.peek();
        if (!ui.focusVisible) rest.onPress?.();
        else if (carried && carried.source !== node) finish(state, dropTargetOf(node));
        else if (carried) finish(state, undefined);
        else {
          const { x, y, width, height } = ui.rectOf(node);
          state.position.set({ x: x + width / 2, y: y + height / 2 });
          begin(data);
        }
      },
      onFocusChange(focused) {
        if (focused) carryTo(ui.rectOf(node));
        rest.onFocusChange?.(focused);
      },
      onBack() {
        if (!state.current.peek()) return rest.onBack?.() ?? false;
        finish(state, undefined);
        return true;
      },
    },
    children,
  );
  const carryTo = (r: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }) => {
    if (state.current.peek()) state.position.set({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
  };
  const giveUp = () => {
    dragging = false;
    if (state.current.peek()?.source === node) finish(state, undefined);
  };
  watch(() => {
    if (read(rest.disabled)) untrack(giveUp);
  });
  onCleanup(giveUp);
  return node;
}

export interface DropTargetProps extends Omit<BoxProps, "focusable"> {
  readonly accepts?: (data: unknown) => boolean;
  readonly onDrop: (data: unknown) => void;
  /** While something it accepts is over it. */
  readonly overStyle?: Style;
}

export function DropTarget(props: DropTargetProps, children?: UiChild): UiNode {
  const { accepts = () => true, onDrop, overStyle = FOCUS_RING, ...rest } = props;
  const ui = useUi();
  const state = useContext(DragContext);
  const over = signal(false);
  const wanted = () => {
    const dragged = state.current();
    return dragged !== undefined && accepts(dragged.data);
  };
  const node: UiNode = Box(
    {
      transition: "fast",
      ...rest,
      style: [NO_RING, rest.style, () => (over() ? overStyle : {})].flat(),
      // Only a target for the arrow keys while something is being carried.
      focusable: wanted,
      onPress() {
        if (ui.focusVisible && state.current.peek()) finish(state, node);
        else rest.onPress?.();
      },
      onFocusChange(focused) {
        rest.onFocusChange?.(focused);
        over.set(focused && state.current.peek() !== undefined);
        if (!focused || !state.current.peek()) return;
        const r = ui.rectOf(node);
        state.position.set({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
      },
      onBack() {
        if (!state.current.peek()) return rest.onBack?.() ?? false;
        finish(state, undefined);
        return true;
      },
    },
    children,
  );
  node.drop = { accepts, drop: onDrop, over: (on) => over.set(on) };
  return node;
}
