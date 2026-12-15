/** Unit used to interpret split-screen divider thickness. */
export type SplitDividerThicknessUnit = "logical" | "physical";

/**
 * Normalized divider segment in `[0, 1]` canvas fractions.
 * Accepts either `{ x1, y1, x2, y2 }` (compatible with `SplitScreenLayout.dividers`)
 * or `{ orientation, position, start, end }`.
 */
export type SplitDividerSegment =
  | {
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
    }
  | {
      readonly orientation: "vertical" | "horizontal";
      readonly position: number;
      readonly start?: number;
      readonly end?: number;
    };

/** Screen-space split-screen divider overlay configuration. */
export interface SplitDividerConfig {
  readonly segments: readonly SplitDividerSegment[];
  /** Line thickness in `unit` pixels. Default: `2`. */
  readonly thickness?: number;
  /** Whether `thickness` is in `"logical"` (CSS) or `"physical"` (device) pixels. Default: `"logical"`. */
  readonly unit?: SplitDividerThicknessUnit;
  /** 0xRRGGBB color. Default: `0x000000`. */
  readonly color?: number;
  /** Opacity in `[0, 1]`. Default: `1`. */
  readonly alpha?: number;
}

/** Validates a `SplitDividerConfig` at the API boundary, throwing contextual errors on invalid fields. */
export function validateSplitDividerConfig(config: SplitDividerConfig): void {
  if (!config || typeof config !== "object") {
    throw new Error("[render] splitDividers config must be an object");
  }
  if (!Array.isArray(config.segments)) {
    throw new Error("[render] splitDividers.segments must be an array");
  }
  if (
    config.thickness !== undefined &&
    (!Number.isFinite(config.thickness) || config.thickness < 0)
  ) {
    throw new Error(
      `[render] splitDividers.thickness must be finite and >= 0, got ${String(config.thickness)}`,
    );
  }
  if (config.unit !== undefined && config.unit !== "logical" && config.unit !== "physical") {
    throw new Error(
      `[render] splitDividers.unit must be "logical" or "physical", got ${String(config.unit)}`,
    );
  }
  if (
    config.color !== undefined &&
    (!Number.isFinite(config.color) ||
      !Number.isInteger(config.color) ||
      config.color < 0 ||
      config.color > 0xffffff)
  ) {
    throw new Error(
      `[render] splitDividers.color must be an integer in [0, 0xffffff], got ${String(config.color)}`,
    );
  }
  if (
    config.alpha !== undefined &&
    (!Number.isFinite(config.alpha) || config.alpha < 0 || config.alpha > 1)
  ) {
    throw new Error(
      `[render] splitDividers.alpha must be finite in [0, 1], got ${String(config.alpha)}`,
    );
  }
  for (let i = 0; i < config.segments.length; i++) {
    const seg = config.segments[i];
    if (!seg || typeof seg !== "object") {
      throw new Error(`[render] splitDividers.segments[${i}] must be an object`);
    }
    if ("orientation" in seg) {
      if (seg.orientation !== "vertical" && seg.orientation !== "horizontal") {
        throw new Error(
          `[render] splitDividers.segments[${i}].orientation must be "vertical" or "horizontal", got ${String(seg.orientation)}`,
        );
      }
      if (!Number.isFinite(seg.position)) {
        throw new Error(
          `[render] splitDividers.segments[${i}].position must be finite, got ${String(seg.position)}`,
        );
      }
      if (seg.start !== undefined && !Number.isFinite(seg.start)) {
        throw new Error(
          `[render] splitDividers.segments[${i}].start must be finite, got ${String(seg.start)}`,
        );
      }
      if (seg.end !== undefined && !Number.isFinite(seg.end)) {
        throw new Error(
          `[render] splitDividers.segments[${i}].end must be finite, got ${String(seg.end)}`,
        );
      }
    } else {
      if (
        !Number.isFinite(seg.x1) ||
        !Number.isFinite(seg.y1) ||
        !Number.isFinite(seg.x2) ||
        !Number.isFinite(seg.y2)
      ) {
        throw new Error(
          `[render] splitDividers.segments[${i}] coordinates (x1, y1, x2, y2) must be finite`,
        );
      }
    }
  }
}
