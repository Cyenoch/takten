export interface LogicalRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Physical-pixel-aligned viewport rectangle and its matching logical-pixel frame coordinates. */
export interface AlignedViewport {
  readonly pxX: number;
  readonly pxY: number;
  readonly pxWidth: number;
  readonly pxHeight: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function clampInt(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function assertFinite(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new Error(`[render-pixi] viewport ${name} must be finite, got ${String(value)}`);
  }
}

function alignNormalizedEdges(
  normStartX: number,
  normEndX: number,
  normStartY: number,
  normEndY: number,
  targetW: number,
  targetH: number,
  pixelRatio: number,
): AlignedViewport {
  assertFinite("targetW", targetW);
  assertFinite("targetH", targetH);
  assertFinite("pixelRatio", pixelRatio);
  if (!Number.isInteger(targetW) || !Number.isInteger(targetH) || targetW < 0 || targetH < 0) {
    throw new Error(
      `[render-pixi] viewport target dimensions must be non-negative integers, got ${targetW}x${targetH}`,
    );
  }
  if (!(pixelRatio > 0)) {
    throw new Error(`[render-pixi] viewport pixelRatio must be > 0, got ${pixelRatio}`);
  }

  const x0 = clampInt(Math.round(normStartX * targetW), 0, targetW) || 0;
  const x1 = clampInt(Math.round(normEndX * targetW), 0, targetW) || 0;
  const y0 = clampInt(Math.round(normStartY * targetH), 0, targetH) || 0;
  const y1 = clampInt(Math.round(normEndY * targetH), 0, targetH) || 0;
  const pxWidth = Math.max(0, x1 - x0) || 0;
  const pxHeight = Math.max(0, y1 - y0) || 0;

  return {
    pxX: x0,
    pxY: y0,
    pxWidth,
    pxHeight,
    x: x0 / pixelRatio || 0,
    y: y0 / pixelRatio || 0,
    width: pxWidth / pixelRatio || 0,
    height: pxHeight / pixelRatio || 0,
  };
}

/**
 * Aligns a normalized `[0, 1]` viewport rectangle onto integer physical pixel boundaries
 * of a `targetW x targetH` render surface so adjacent split viewports share exact edges.
 */
export function alignNormalizedViewport(
  normX: number,
  normY: number,
  normW: number,
  normH: number,
  targetW: number,
  targetH: number,
  pixelRatio = 1,
): AlignedViewport {
  assertFinite("normX", normX);
  assertFinite("normY", normY);
  assertFinite("normW", normW);
  assertFinite("normH", normH);
  return alignNormalizedEdges(
    normX,
    normX + normW,
    normY,
    normY + normH,
    targetW,
    targetH,
    pixelRatio,
  );
}

/**
 * Aligns a logical-pixel `View.viewport` onto integer physical pixel boundaries
 * of a `targetW x targetH` render surface.
 */
export function alignLogicalViewport(
  viewport: LogicalRect,
  canvasWidth: number,
  canvasHeight: number,
  targetW: number,
  targetH: number,
  pixelRatio: number,
): AlignedViewport {
  assertFinite("viewport.x", viewport.x);
  assertFinite("viewport.y", viewport.y);
  assertFinite("viewport.width", viewport.width);
  assertFinite("viewport.height", viewport.height);
  assertFinite("canvasWidth", canvasWidth);
  assertFinite("canvasHeight", canvasHeight);
  if (!(canvasWidth > 0) || !(canvasHeight > 0)) {
    throw new Error(
      `[render-pixi] viewport canvas dimensions must be > 0, got ${canvasWidth}x${canvasHeight}`,
    );
  }
  return alignNormalizedEdges(
    viewport.x / canvasWidth,
    (viewport.x + viewport.width) / canvasWidth,
    viewport.y / canvasHeight,
    (viewport.y + viewport.height) / canvasHeight,
    targetW,
    targetH,
    pixelRatio,
  );
}
