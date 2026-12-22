import type { EntityId, World } from "@takten/ecs";

import { Camera2D, SpatialCameras } from "./components";

/** Normalized `[x, y, width, height]` rectangle in `[0, 1]` canvas fractions. */
export type NormalizedRect = readonly [x: number, y: number, width: number, height: number];

/** Normalized divider line segment in `[0, 1]` canvas fractions. */
export interface SplitDivider {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

export interface SplitScreenOptions {
  /** Aspect ratio threshold at or above which 2P splits side-by-side instead of stacked. Default: `1.25`. */
  readonly horizontalThreshold?: number;
  /** Aspect ratio threshold at or above which 3P splits into 3 columns instead of 2+1 quadrants. Default: `2.2`. */
  readonly ultrawideThreshold?: number;
}

export interface SplitScreenLayout {
  readonly playerCount: 1 | 2 | 3 | 4;
  readonly aspect: number;
  readonly viewports: readonly NormalizedRect[];
  readonly infoPanel: NormalizedRect | undefined;
  readonly dividers: readonly SplitDivider[];
}

const DEFAULT_HORIZONTAL_THRESHOLD = 1.25;
const DEFAULT_ULTRAWIDE_THRESHOLD = 2.2;

const QUAD_DIVIDERS: readonly SplitDivider[] = [
  { x1: 0.5, y1: 0, x2: 0.5, y2: 1 },
  { x1: 0, y1: 0.5, x2: 1, y2: 0.5 },
];

const QUADRANTS: readonly NormalizedRect[] = [
  [0, 0, 0.5, 0.5],
  [0.5, 0, 0.5, 0.5],
  [0, 0.5, 0.5, 0.5],
  [0.5, 0.5, 0.5, 0.5],
];

/** Computes normalized split-screen viewport rectangles, optional tactical info panel, and dividers. */
export function computeSplitScreenLayout(
  playerCount: 1 | 2 | 3 | 4,
  canvasWidth: number,
  canvasHeight: number,
  options: SplitScreenOptions = {},
): SplitScreenLayout {
  if (!Number.isInteger(playerCount) || playerCount < 1 || playerCount > 4) {
    throw new Error(`[camera] playerCount must be 1, 2, 3, or 4, got ${playerCount}`);
  }
  if (!Number.isFinite(canvasWidth) || !(canvasWidth > 0)) {
    throw new Error(`[camera] canvasWidth must be > 0, got ${canvasWidth}`);
  }
  if (!Number.isFinite(canvasHeight) || !(canvasHeight > 0)) {
    throw new Error(`[camera] canvasHeight must be > 0, got ${canvasHeight}`);
  }
  const horizontalThreshold = options.horizontalThreshold ?? DEFAULT_HORIZONTAL_THRESHOLD;
  const ultrawideThreshold = options.ultrawideThreshold ?? DEFAULT_ULTRAWIDE_THRESHOLD;
  if (!Number.isFinite(horizontalThreshold) || !(horizontalThreshold > 0)) {
    throw new Error(`[camera] horizontalThreshold must be > 0, got ${horizontalThreshold}`);
  }
  if (!Number.isFinite(ultrawideThreshold) || !(ultrawideThreshold >= horizontalThreshold)) {
    throw new Error(
      `[camera] ultrawideThreshold (${ultrawideThreshold}) must be >= horizontalThreshold (${horizontalThreshold})`,
    );
  }

  const aspect = canvasWidth / canvasHeight;

  if (playerCount === 1) {
    return {
      playerCount,
      aspect,
      viewports: [[0, 0, 1, 1]],
      infoPanel: undefined,
      dividers: [],
    };
  }

  if (playerCount === 2) {
    if (aspect >= horizontalThreshold) {
      return {
        playerCount,
        aspect,
        viewports: [
          [0, 0, 0.5, 1],
          [0.5, 0, 0.5, 1],
        ],
        infoPanel: undefined,
        dividers: [{ x1: 0.5, y1: 0, x2: 0.5, y2: 1 }],
      };
    }
    return {
      playerCount,
      aspect,
      viewports: [
        [0, 0, 1, 0.5],
        [0, 0.5, 1, 0.5],
      ],
      infoPanel: undefined,
      dividers: [{ x1: 0, y1: 0.5, x2: 1, y2: 0.5 }],
    };
  }

  if (playerCount === 3) {
    if (aspect >= ultrawideThreshold) {
      const third = 1 / 3;
      return {
        playerCount,
        aspect,
        viewports: [
          [0, 0, third, 1],
          [third, 0, third, 1],
          [2 / 3, 0, third, 1],
        ],
        infoPanel: undefined,
        dividers: [
          { x1: third, y1: 0, x2: third, y2: 1 },
          { x1: 2 / 3, y1: 0, x2: 2 / 3, y2: 1 },
        ],
      };
    }
    return {
      playerCount,
      aspect,
      viewports: QUADRANTS.slice(0, 3),
      infoPanel: QUADRANTS[3],
      dividers: QUAD_DIVIDERS,
    };
  }

  return {
    playerCount,
    aspect,
    viewports: QUADRANTS,
    infoPanel: undefined,
    dividers: QUAD_DIVIDERS,
  };
}

/** Writes normalized viewport rectangles from a `SplitScreenLayout` or rect list onto 2D and 3D cameras. */
export function applySplitScreenLayout(
  world: World,
  cameras: readonly EntityId[],
  layout: SplitScreenLayout | readonly NormalizedRect[],
): void {
  const viewports = Array.isArray(layout) ? layout : (layout as SplitScreenLayout).viewports;
  if (cameras.length !== viewports.length) {
    throw new Error(
      `[camera] applySplitScreenLayout expected ${viewports.length} cameras, got ${cameras.length}`,
    );
  }
  const spatial = world.hasResource(SpatialCameras) ? world.getResource(SpatialCameras) : undefined;
  const components = cameras.map((camera) => {
    if (world.has(camera, Camera2D)) return Camera2D;
    if (spatial && world.has(camera, spatial.component)) return spatial.component;
    throw new Error(`[camera] entity ${camera} has no Camera2D or spatial camera`);
  });
  for (let i = 0; i < cameras.length; i++) {
    const [viewportX, viewportY, viewportWidth, viewportHeight] = viewports[i]!;
    if (!Number.isFinite(viewportX) || !Number.isFinite(viewportY)) {
      throw new Error(`[camera] viewport ${i} position must be finite`);
    }
    if (
      !Number.isFinite(viewportWidth) ||
      !Number.isFinite(viewportHeight) ||
      !(viewportWidth > 0 && viewportHeight > 0)
    ) {
      throw new Error(`[camera] viewport ${i} must have finite width > 0 and height > 0`);
    }
  }
  for (let i = 0; i < cameras.length; i++) {
    const [viewportX, viewportY, viewportWidth, viewportHeight] = viewports[i]!;
    const component = components[i]!;
    const viewport = { viewportX, viewportY, viewportWidth, viewportHeight };
    world.set<typeof component.schema>(cameras[i]!, component, viewport);
  }
}
