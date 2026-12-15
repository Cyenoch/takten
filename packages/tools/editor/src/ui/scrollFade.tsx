import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import {
  useCallback,
  useRef,
  type ComponentPropsWithoutRef,
  type ElementType,
  type Ref,
  type RefCallback,
} from "react";

export type ScrollAxis = "both" | "y" | "x";

export interface ScrollMetrics {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly scrollLeft: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
}

export interface ScrollEdges {
  readonly top: boolean;
  readonly bottom: boolean;
  readonly left: boolean;
  readonly right: boolean;
}

/** Subpixel tolerance so edges reached with fractional scaling do not keep a fade. */
const EDGE_THRESHOLD = 1;

/** Computes which edges have content beyond the visible scroll box. */
export function scrollEdgesOf(
  metrics: ScrollMetrics,
  canScroll: { readonly x: boolean; readonly y: boolean },
): ScrollEdges {
  const top = canScroll.y && metrics.scrollTop > EDGE_THRESHOLD;
  const bottom =
    canScroll.y && metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop > EDGE_THRESHOLD;
  const left = canScroll.x && metrics.scrollLeft > EDGE_THRESHOLD;
  const right =
    canScroll.x && metrics.scrollWidth - metrics.clientWidth - metrics.scrollLeft > EDGE_THRESHOLD;
  return { top, bottom, left, right };
}

const isScrollableOverflow = (value: string) => value === "auto" || value === "scroll";

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (typeof ref === "function") ref(value);
  else if (ref !== undefined && ref !== null) ref.current = value;
}

/**
 * Watches one scrollable element and toggles `data-fade-{top,bottom,left,right}` only when an edge
 * changes between reached and overflowing. Uses the element's own window so popped-out panels work.
 */
export function attachScrollFade(node: HTMLElement, axis: ScrollAxis = "both"): () => void {
  if (!node.hasAttribute("data-scroll-fade")) node.setAttribute("data-scroll-fade", "");
  const win = node.ownerDocument.defaultView ?? window;
  let canScroll = { x: axis !== "y", y: axis !== "x" };
  let last: ScrollEdges = { top: false, bottom: false, left: false, right: false };

  const readAxes = () => {
    if (axis === "y") canScroll = { x: false, y: true };
    else if (axis === "x") canScroll = { x: true, y: false };
    else {
      const style = win.getComputedStyle(node);
      canScroll = {
        x: isScrollableOverflow(style.overflowX),
        y: isScrollableOverflow(style.overflowY),
      };
    }
  };

  const sync = () => {
    const next = scrollEdgesOf(node, canScroll);
    if (next.top !== last.top) node.toggleAttribute("data-fade-top", next.top);
    if (next.bottom !== last.bottom) node.toggleAttribute("data-fade-bottom", next.bottom);
    if (next.left !== last.left) node.toggleAttribute("data-fade-left", next.left);
    if (next.right !== last.right) node.toggleAttribute("data-fade-right", next.right);
    last = next;
  };

  const refresh = () => {
    readAxes();
    sync();
  };

  let frame = 0;
  const schedule = () => {
    if (frame !== 0) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      refresh();
    });
  };

  // Observe only the scroll container with ResizeObserver (not its children): virtualized lists
  // measure deeper row elements inside ResizeObserver and resize their spacer child synchronously,
  // which would trigger a ResizeObserver loop error if a shallower child were also observed.
  const resize = new win.ResizeObserver(refresh);
  resize.observe(node);

  const mutations = new win.MutationObserver(schedule);
  mutations.observe(node, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["style", "open", "hidden"],
  });

  node.addEventListener("scroll", sync, { passive: true });
  node.addEventListener("load", schedule, { capture: true, passive: true });
  refresh();
  schedule();

  return () => {
    if (frame !== 0) win.cancelAnimationFrame(frame);
    node.removeEventListener("scroll", sync);
    node.removeEventListener("load", schedule, { capture: true });
    resize.disconnect();
    mutations.disconnect();
  };
}

/**
 * Returns a ref callback that attaches smooth edge fades to a native scroll container and forwards
 * the element to `ref` if given.
 */
export function useScrollFade<T extends HTMLElement = HTMLDivElement>(
  ref?: Ref<T>,
  axis: ScrollAxis = "both",
): RefCallback<T> {
  const refLatest = useRef(ref);
  refLatest.current = ref;
  const detach = useRef<(() => void) | null>(null);
  return useCallback(
    (node: T | null) => {
      detach.current?.();
      detach.current = null;
      assignRef(refLatest.current, node);
      if (node !== null) detach.current = attachScrollFade(node, axis);
    },
    [axis],
  );
}

type ScrollFadeTag = "div" | "ul" | "ol" | "aside" | "section";

export type ScrollFadeProps<T extends ScrollFadeTag = "div"> = {
  readonly as?: T;
  readonly axis?: ScrollAxis;
  readonly inset?: boolean;
  readonly style?: StyleXStyles;
  readonly ref?: Ref<HTMLElementTagNameMap[T]>;
} & Omit<ComponentPropsWithoutRef<T>, "className" | "style">;

/** A native scroll container whose content fades out at edges where more content lies beyond. */
export function ScrollFade<T extends ScrollFadeTag = "div">({
  as,
  axis = "both",
  inset = false,
  style,
  ref,
  ...props
}: ScrollFadeProps<T>) {
  const Tag = (as ?? "div") as ElementType;
  const fadeRef = useScrollFade<HTMLElementTagNameMap[T]>(ref, axis);
  return (
    <Tag
      ref={fadeRef}
      data-scroll-fade={inset ? "inset" : ""}
      {...stylex.props(style)}
      {...props}
    />
  );
}
