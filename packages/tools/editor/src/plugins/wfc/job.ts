import type { Rect } from "@takten/math";
import type { LayerBlock, LayerSeam, WfcDef } from "@takten/procgen/tilemap";
import type { CellChange, CellPosition, TileSetDef } from "@takten/tilemap";

/** A part of a layer to fill, as a worker gets it. All places are cells of the layer. */
export interface Job {
  readonly rules: WfcDef;
  /** Without masks, whose names only the project knows. */
  readonly tileset: TileSetDef;
  readonly area: Rect;
  /** Of `area`, row by row. */
  readonly cells: Uint32Array;
  readonly region: Rect;
  readonly keep: readonly CellPosition[];
}

export interface Question {
  readonly seed: number;
  /**
   * `fill` makes a result. `why` explains the tile of `cell` in the result with this seed. `block` says what to change
   * where there is none.
   */
  readonly kind: "fill" | "why" | "block";
  readonly cell?: CellPosition;
}

/** Why a cell has its tile, or why nothing was found. */
export interface Why {
  readonly cell: CellPosition | null;
  /** What led to it, as far as it has a place. */
  readonly causes: readonly CellPosition[];
  readonly lines: readonly string[];
}

/** What is in the way of a result. */
export type Block =
  | LayerBlock
  /** The rules don't have the tiles of these cells, which are to stay. */
  | { readonly kind: "unknown"; readonly cells: readonly CellPosition[] };

/** There is one for each question. */
export type Answer =
  | {
      readonly kind: "made";
      readonly changes: readonly CellChange[];
      readonly seams: readonly LayerSeam[];
    }
  /** `isCertain` if no other seed can find anything either. `cells` are where it got stuck. */
  | {
      readonly kind: "failed";
      readonly isCertain: boolean;
      readonly cells: readonly CellPosition[];
    }
  | { readonly kind: "why"; readonly why: Why }
  | { readonly kind: "block"; readonly block: Block; readonly why: Why }
  | { readonly kind: "error"; readonly message: string };
