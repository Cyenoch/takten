import { describe, expect, test } from "bun:test";
import type { Viewport } from "@takten/platform";
import type { RenderSize } from "@takten/render";

import { EditCamera } from "./camera";
import { bindViewportResizeRedraw } from "./resizeSync";

describe("viewport resize redraw continuity", () => {
  test("redraws synchronously in the same resize callback when buffer size changes and skips no-op/empty sizes", () => {
    const listeners = new Set<(viewport: Viewport) => void>();
    let renderSize: RenderSize = { width: 800, height: 600, pixelRatio: 2 };
    let lastSize: RenderSize = { ...renderSize };
    const events: string[] = [];

    const emitResize = (width: number, height: number, pixelRatio = 2) => {
      const vp: Viewport = {
        width,
        height,
        devicePixelRatio: pixelRatio,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        occluded: [],
      };
      for (const listener of listeners) listener(vp);
    };

    // Simulate Render's earlier registration on platform.onResize resizing the buffer first.
    listeners.add((vp) => {
      events.push(`bufferResize:${vp.width}x${vp.height}`);
      renderSize = { width: vp.width, height: vp.height, pixelRatio: vp.devicePixelRatio };
    });

    const stop = bindViewportResizeRedraw({
      onResize: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSize: () => renderSize,
      getLastSize: () => lastSize,
      onRedraw: (next) => {
        lastSize = { width: next.width, height: next.height, pixelRatio: next.pixelRatio };
        events.push(`syncDraw:${next.width}x${next.height}`);
      },
    });

    // No-op resize with identical dimensions must not redraw.
    emitResize(800, 600, 2);
    expect(events).toEqual(["bufferResize:800x600"]);

    // Zero-sized collapsed container must not draw.
    emitResize(0, 600, 2);
    expect(events).toEqual(["bufferResize:800x600", "bufferResize:0x600"]);

    // Panel show/hide/resize changing viewport width triggers synchronous draw right after buffer resize.
    emitResize(640, 600, 2);
    expect(events).toEqual([
      "bufferResize:800x600",
      "bufferResize:0x600",
      "bufferResize:640x600",
      "syncDraw:640x600",
    ]);

    // Subsequent identical emission is skipped.
    emitResize(640, 600, 2);
    expect(events.filter((e) => e.startsWith("syncDraw:"))).toHaveLength(1);

    stop();
    emitResize(1024, 768, 2);
    expect(events.filter((e) => e.startsWith("syncDraw:"))).toHaveLength(1);
  });

  test("ignores re-entrant resize emissions triggered synchronously inside onRedraw", () => {
    const listeners = new Set<(viewport: Viewport) => void>();
    let renderSize: RenderSize = { width: 800, height: 600, pixelRatio: 1 };
    let lastSize: RenderSize = { ...renderSize };
    let drawCalls = 0;

    const emit = (width: number, height: number) => {
      renderSize = { width, height, pixelRatio: 1 };
      for (const listener of listeners) {
        listener({
          width,
          height,
          devicePixelRatio: 1,
          safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
          occluded: [],
        });
      }
    };

    const stop = bindViewportResizeRedraw({
      onResize: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSize: () => renderSize,
      getLastSize: () => lastSize,
      onRedraw: (next) => {
        drawCalls += 1;
        lastSize = { width: next.width, height: next.height, pixelRatio: next.pixelRatio };
        // Synchronous re-entrant resize with different size must be ignored while redrawing.
        emit(900, 600);
      },
    });

    emit(700, 600);
    expect(drawCalls).toBe(1);
    stop();
  });

  test("EditCamera.centre avoids redundant store notifications when center is unchanged", () => {
    const storage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    } as Storage;
    const camera = new EditCamera(storage);
    let notifications = 0;
    camera.subscribe(() => {
      notifications += 1;
    });

    camera.centre({ x: 500, y: 400 });
    expect(notifications).toBe(0);

    camera.centre({ x: 500, y: 400 });
    expect(notifications).toBe(0);

    camera.centre({ x: 420, y: 400 });
    expect(notifications).toBe(1);
  });
});
