import type { Rect } from "@takten/math";
import type { MeshData } from "@takten/render";
import {
  DEFAULT_ICON_CHORD_ERROR,
  fitIconPath,
  parseAndFlattenSvgPath,
  tessellateFilledPath,
  tessellateStrokedPath,
  type CompiledVectorPath,
  type IconPathOptions,
  type IconShape,
  type ParseSvgPathOptions,
  type TessellateBudget,
  type VectorFillRule,
} from "@takten/ui";
import { GraphicsPath } from "pixi.js";

export interface PixiPathVerification {
  /** Number of public `GraphicsPath` instructions emitted by PixiJS 8.23.0 for this path. */
  readonly pixiInstructionCount: number;
  /** Whether Pixi emitted one move per numeric contour. */
  readonly pixiMatchedSubpathCount: boolean;
  /** Every absolute endpoint, control point, arc flag and contour closure agreed. */
  readonly pixiMatchedGeometry: boolean;
  /** Verified contour count from the bounded numeric parser. */
  readonly contourCount: number;
  /** Winding rule applied when tessellating filled paths. */
  readonly fillRule: VectorFillRule;
}

export interface ToolCompiledVectorPath extends CompiledVectorPath {
  readonly fillRule: VectorFillRule;
  readonly chunks: readonly MeshData[];
  readonly verification: PixiPathVerification;
}

export interface CompileVectorPathOptions extends ParseSvgPathOptions {
  readonly fillRule?: VectorFillRule;
  readonly strokeWidth?: number;
  readonly dash?: readonly [number, number];
  readonly dashOffset?: number;
  readonly chunkBudget?: TessellateBudget;
}

const actions = ["moveTo", "lineTo", "quadraticCurveTo", "bezierCurveTo", "arcToSvg", "closePath"];

function verifyPath(
  d: string,
  compiled: CompiledVectorPath,
  fillRule: VectorFillRule,
): PixiPathVerification {
  const { instructions } = new GraphicsPath(d, true);
  const contourCount = compiled.subpaths.length;
  const pixiMatchedGeometry =
    instructions.length === compiled.commands.length &&
    compiled.commands.every((command, index) => {
      const { action, data } = instructions[index]!;
      return (
        action === actions[command[0]] && command.slice(1).every((value, i) => value === data[i])
      );
    });
  return {
    pixiInstructionCount: instructions.length,
    pixiMatchedSubpathCount:
      instructions.filter((i) => i.action === "moveTo").length === contourCount,
    pixiMatchedGeometry,
    contourCount,
    fillRule,
  };
}

/** Pixi parses the source independently. The bounded numeric contours preserve SVG semantics even where Pixi differs. */
export function compileVectorPath(
  d: string,
  options: CompileVectorPathOptions = {},
): ToolCompiledVectorPath {
  const fillRule = options.fillRule ?? "nonzero";
  const compiled = parseAndFlattenSvgPath(d, options);

  const budget = { source: options.source, ...options.chunkBudget };
  const chunks =
    (options.strokeWidth !== undefined && options.strokeWidth > 0) || options.dash !== undefined
      ? tessellateStrokedPath(
          compiled.subpaths,
          options.strokeWidth && options.strokeWidth > 0 ? options.strokeWidth : 1,
          options.dash,
          options.dashOffset ?? 0,
          budget,
        )
      : tessellateFilledPath(compiled.subpaths, fillRule, budget);

  return {
    ...compiled,
    fillRule,
    chunks,
    verification: verifyPath(d, compiled, fillRule),
  };
}

export interface ToolCompiledIconPath {
  readonly icon: IconShape;
  readonly verification: PixiPathVerification;
}

/**
 * Tool-side literal stroke icon compiler using public PixiJS `GraphicsPath` input verification
 * and uniform fitting into a 24 × 24 stroke `IconShape` within 0.125 UI unit chord error.
 */
export function compileIconPath(
  d: string,
  viewBox: Rect,
  options: IconPathOptions = {},
): ToolCompiledIconPath {
  const icon = fitIconPath(d, viewBox, {
    ...options,
    chordError: options.chordError ?? DEFAULT_ICON_CHORD_ERROR,
  });
  const scale = Math.min(24 / viewBox.width, 24 / viewBox.height);
  const parsed = parseAndFlattenSvgPath(d, {
    ...options,
    chordError: (options.chordError ?? DEFAULT_ICON_CHORD_ERROR) / scale,
  });
  return { icon, verification: verifyPath(d, parsed, "nonzero") };
}
