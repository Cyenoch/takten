import type { ScrollMetrics } from "./scrollFade";

/** Subpixel tolerance matching `scrollFade` edge threshold. */
const OVERFLOW_THRESHOLD = 1;

export function hasHorizontalOverflow(
  metrics: Pick<ScrollMetrics, "scrollWidth" | "clientWidth">,
): boolean {
  return metrics.scrollWidth - metrics.clientWidth > OVERFLOW_THRESHOLD;
}

export function scrollActiveTabIntoView(list: HTMLElement | null): void {
  if (!list) return;
  const active =
    list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
    list.querySelector<HTMLElement>("[data-active]");
  active?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

export function consumeTabListWheel(
  list: Pick<HTMLElement, "scrollLeft" | "scrollWidth" | "clientWidth"> | null,
  event: { readonly deltaX: number; readonly deltaY: number; preventDefault(): void },
): boolean {
  if (!list || !hasHorizontalOverflow(list)) return false;
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || event.deltaY === 0) return false;
  event.preventDefault();
  list.scrollLeft += event.deltaY;
  return true;
}

export function attachTabListWheel(list: HTMLElement | null): () => void {
  if (!list) return () => {};
  const onWheel = (event: WheelEvent) => {
    consumeTabListWheel(list, event);
  };
  list.addEventListener("wheel", onWheel, { passive: false });
  return () => list.removeEventListener("wheel", onWheel);
}
