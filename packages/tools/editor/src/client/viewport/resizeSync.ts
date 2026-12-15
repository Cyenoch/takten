import type { PlatformApi } from "@takten/platform";
import type { RenderSize } from "@takten/render";

export function sameRenderSize(a: RenderSize, b: RenderSize): boolean {
  return a.width === b.width && a.height === b.height && a.pixelRatio === b.pixelRatio;
}

/**
 * Subscribes to `platform.onResize` and runs `onRedraw` synchronously only when
 * `getSize()` has positive, changed backing buffer dimensions—preventing no-op resize
 * churn and ensuring the buffer is repainted in the same `ResizeObserver` tick before paint.
 */
export function bindViewportResizeRedraw(options: {
  readonly onResize: PlatformApi["onResize"];
  readonly getSize: () => RenderSize;
  readonly getLastSize: () => RenderSize;
  readonly onRedraw: (next: RenderSize) => void;
}): () => void {
  const { onResize, getSize, getLastSize, onRedraw } = options;
  let redrawing = false;
  return onResize(() => {
    if (redrawing) return;
    const next = getSize();
    if (next.width <= 0 || next.height <= 0) return;
    if (sameRenderSize(next, getLastSize())) return;
    redrawing = true;
    try {
      onRedraw(next);
    } finally {
      redrawing = false;
    }
  });
}
