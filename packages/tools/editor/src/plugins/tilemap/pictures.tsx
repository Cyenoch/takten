import {
  EMPTY,
  FLIP_X,
  FLIP_Y,
  packCell,
  TRANSPOSE,
  type Pattern,
  type TileSet,
} from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";
import type { CSSProperties } from "react";

import { useEditor } from "../../client/api";
import { color } from "../../ui/tokens.stylex";

const styles = stylex.create({
  box: { position: "relative", flexShrink: 0, display: "inline-block", overflow: "hidden" },
  layer: { position: "absolute", top: 0, left: 0, transformOrigin: "0 0" },
  tile: { position: "absolute", imageRendering: "pixelated" },
  marker: {
    display: "grid",
    placeItems: "center",
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: color.muted,
  },
});

/** CSS for the flips and turns of a cell. */
function matrixOf(transform: number): string {
  const x = transform & FLIP_X ? -1 : 1;
  const y = transform & FLIP_Y ? -1 : 1;
  return transform & TRANSPOSE ? `matrix(0,${y},${x},0,0,0)` : `matrix(${x},0,0,${y},0,0)`;
}

const colorOf = (tint: number) => `#${(tint >>> 8).toString(16).padStart(6, "0")}`;

/** One tile with the middle of its cell at (x, y). Tiles without an image show what they are called. */
function TilePicture({
  tileset,
  cell,
  x,
  y,
  scale,
}: {
  readonly tileset: TileSet;
  readonly cell: number;
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}) {
  const editor = useEditor();
  const tile = tileset.tile(cell);
  const { frame, source, offsetX, offsetY } = tile;
  const style: CSSProperties = {
    left: x + offsetX - frame.width / 2,
    top: y + offsetY - frame.height / 2,
    width: frame.width,
    height: frame.height,
    transform: matrixOf(tileset.transformOf(cell)),
    opacity: (tile.tint & 0xff) / 255,
  };
  if (source.texture === "") {
    const { x: column, y: row } = { x: frame.x, y: frame.y };
    return (
      <span {...stylex.props(styles.tile, styles.marker)} style={{ ...style, fontSize: 9 / scale }}>
        {Math.round(column / frame.width)},{Math.round(row / frame.height)}
      </span>
    );
  }
  const image = `url("${editor.assetUrl(source.texture)}")`;
  const at = `${-frame.x}px ${-frame.y}px`;
  const white = tile.tint >>> 8 === 0xffffff;
  return (
    <span
      {...stylex.props(styles.tile)}
      style={{
        ...style,
        backgroundImage: image,
        backgroundPosition: at,
        // Multiplied with the tint, and only where the picture is.
        ...(!white && {
          backgroundColor: colorOf(tile.tint),
          backgroundBlendMode: "multiply",
          maskImage: image,
          maskPosition: at,
        }),
      }}
    />
  );
}

/** Tiles next to each other as they would be on the map, as large as fits into `size` pixels. */
export function TilesPicture({
  tileset,
  pattern: { width, height, cells },
  size,
}: {
  readonly tileset: TileSet;
  readonly pattern: Pattern;
  readonly size: number;
}) {
  const { grid } = tileset;
  const box = grid.boundsOf(0, 0, width, height);
  const scale = Math.min(size / box.width, size / box.height, 4);
  return (
    <span
      {...stylex.props(styles.box)}
      style={{ width: box.width * scale, height: box.height * scale }}
      aria-hidden
    >
      <span
        {...stylex.props(styles.layer)}
        style={{ transform: `scale(${scale}) translate(${-box.x}px,${-box.y}px)` }}
      >
        {Array.from(cells, (cell, i) => {
          if (cell === EMPTY || !tileset.has(cell)) return null;
          const at = grid.cellToLocal({ x: 0, y: 0 }, i % width, Math.floor(i / width));
          return (
            <TilePicture key={i} tileset={tileset} cell={cell} x={at.x} y={at.y} scale={scale} />
          );
        })}
      </span>
    </span>
  );
}

export interface AtlasPlace {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Where things are in the image of an atlas, in its pixels. */
export interface AtlasGeometry {
  readonly width: number;
  readonly height: number;
  readonly columns: number;
  readonly rows: number;
  placeOf(column: number, row: number): AtlasPlace;
  /** The closest tile. */
  tileAt(x: number, y: number): { readonly column: number; readonly row: number };
}

export function atlasGeometry(tileset: TileSet, id: number): AtlasGeometry {
  const {
    columns,
    rows,
    tileSize,
    margin = [0, 0],
    spacing = [0, 0],
    tiles = {},
  } = tileset.def.sources[id] as NonNullable<TileSet["def"]["sources"][number]>;
  const [width, height] = tileSize ?? [tileset.grid.width, tileset.grid.height];
  const [stepX, stepY] = [width + spacing[0], height + spacing[1]];
  const clamp = (v: number, count: number) => Math.min(count - 1, Math.max(0, Math.floor(v)));
  return {
    width: margin[0] + columns * stepX - spacing[0],
    height: margin[1] + rows * stepY - spacing[1],
    columns,
    rows,
    placeOf(column, row) {
      const [across, down] = tiles[`${column},${row}`]?.size ?? [1, 1];
      return {
        x: margin[0] + column * stepX,
        y: margin[1] + row * stepY,
        width: across * stepX - spacing[0],
        height: down * stepY - spacing[1],
      };
    },
    tileAt(x, y) {
      const column = clamp((x - margin[0]) / stepX, columns);
      const row = clamp((y - margin[1]) / stepY, rows);
      // A large tile is one wherever it is touched.
      for (const [key, { size = [1, 1] }] of Object.entries(tiles)) {
        const [c, r] = key.split(",").map(Number) as [number, number];
        if (column >= c && column < c + size[0] && row >= r && row < r + size[1]) {
          return { column: c, row: r };
        }
      }
      return { column, row };
    },
  };
}

export const oneTile = (source: number, column: number, row: number, alternative = 0): Pattern => ({
  width: 1,
  height: 1,
  cells: [packCell({ source, column, row, alternative })],
});
