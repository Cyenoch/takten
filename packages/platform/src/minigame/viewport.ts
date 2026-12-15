import type { SafeArea, Viewport } from "../types";
import type { HostRect, HostWindowInfo } from "./api";

function notchInsets(width: number, height: number, area: HostRect | undefined): SafeArea {
  if (!area) return { top: 0, right: 0, bottom: 0, left: 0 };
  if (width > height && area.bottom > height) {
    // Landscape game, but the rect describes the upright phone. It does not say which way the phone
    // was turned, so both sides get the larger inset.
    const side = Math.max(0, area.top, width - area.bottom);
    const edge = Math.max(0, area.left, height - area.right);
    return { top: edge, right: side, bottom: edge, left: side };
  }
  return {
    top: Math.max(0, area.top),
    right: Math.max(0, width - area.right),
    bottom: Math.max(0, height - area.bottom),
    left: Math.max(0, area.left),
  };
}

export function readViewport(info: HostWindowInfo, menuButton: HostRect): Viewport {
  const { windowWidth: width, windowHeight: height, pixelRatio } = info;
  const { left: x, top: y, width: w, height: h } = menuButton;
  return {
    width,
    height,
    devicePixelRatio: pixelRatio,
    safeArea: notchInsets(width, height, info.safeArea),
    // Some clients report an empty rect before the first frame.
    occluded: w > 0 && h > 0 ? [{ x, y, width: w, height: h }] : [],
  };
}
