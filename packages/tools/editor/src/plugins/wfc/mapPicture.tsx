import type { Rect } from "@takten/math";
import type { LayerSeam } from "@takten/procgen/tilemap";
import { EMPTY, FLIP_X, FLIP_Y, TRANSPOSE, type TileSet } from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useRef, useState } from "react";

import { canvasColor, useEditor, type EditorService } from "../../client/api";
import { isIn } from "./cells";

const styles = stylex.create({ canvas: { display: "block", maxWidth: "100%", height: "auto" } });

const pictures = new Map<string, Promise<HTMLImageElement | null>>();

function loadPicture(url: string): Promise<HTMLImageElement | null> {
  const known = pictures.get(url);
  if (known) return known;
  const image = new Image();
  const loading = new Promise<HTMLImageElement | null>((done) => {
    image.onload = () => done(image);
    image.onerror = () => done(null);
  });
  image.src = url;
  pictures.set(url, loading);
  return loading;
}

export type Pictures = ReadonlyMap<string, HTMLImageElement>;

/** The images of a tile set, without those that are missing. */
export async function picturesOf(editor: EditorService, tileset: TileSet): Promise<Pictures> {
  const textures = [...tileset.sources.values()].map(({ texture }) => texture).filter(Boolean);
  const found = await Promise.all(
    textures.map(async (path) => [path, await loadPicture(editor.assetUrl(path))] as const),
  );
  return new Map(found.flatMap(([path, image]) => (image ? [[path, image] as const] : [])));
}

/** Draws one tile with the middle of its cell at (x, y). */
export function drawTile(
  context: CanvasRenderingContext2D,
  tileset: TileSet,
  images: Pictures,
  cell: number,
  x: number,
  y: number,
  scale: number,
): void {
  const { frame, source, offsetX, offsetY } = tileset.tile(cell);
  const image = images.get(source.texture);
  if (!image) return;
  const transform = tileset.transformOf(cell);
  const right = transform & FLIP_X ? -scale : scale;
  const down = transform & FLIP_Y ? -scale : scale;
  const [cx, cy] = [(x + offsetX) * scale, (y + offsetY) * scale];
  if (transform & TRANSPOSE) context.setTransform(0, down, right, 0, cx, cy);
  else context.setTransform(right, 0, 0, down, cx, cy);
  const { width, height } = frame;
  context.drawImage(image, frame.x, frame.y, width, height, -width / 2, -height / 2, width, height);
}

/** Where the two ends of a side are, from the corner of the cell. */
const ENDS = {
  right: [1, 0, 1, 1],
  below: [0, 1, 1, 1],
  left: [0, 0, 0, 1],
  above: [0, 0, 1, 0],
} as const;
/** Of what is only there to show how the map goes on. */
const AROUND_ALPHA = 0.4;
/** Width of the line of a seam in pixels on the page. */
const SEAM = 3;

const cssColor = (value: number) => `#${value.toString(16).padStart(6, "0")}`;

/** A part of a map in one canvas: a span per tile is too much for large ones. */
export function MapPicture({
  tileset,
  box,
  cellAt,
  width,
  height,
  inner = box,
  seams = [],
}: {
  readonly tileset: TileSet;
  readonly box: Rect;
  /** The cells that it is about. The others are paler. */
  readonly inner?: Rect;
  readonly seams?: readonly LayerSeam[];
  /** Another function draws it again. */
  readonly cellAt: (x: number, y: number) => number;
  /** At most so many pixels, and no wider than its place. */
  readonly width: number;
  readonly height: number;
}) {
  const editor = useEditor();
  const ref = useRef<HTMLCanvasElement>(null);
  const [images, setImages] = useState<Pictures | null>(null);
  const { grid } = tileset;
  const bounds = grid.boundsOf(box.x, box.y, box.width, box.height);
  const scale = Math.min(width / bounds.width, height / bounds.height);
  useEffect(() => {
    let isShown = true;
    void picturesOf(editor, tileset).then((found) => isShown && setImages(found));
    return () => {
      isShown = false;
    };
  }, [editor, tileset]);
  useEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context || !images) return;
    const pixels = canvas.ownerDocument.defaultView?.devicePixelRatio ?? 1;
    // Whole pixels per cell, so that there are no seams; the page makes it a little smaller.
    const drawn = Math.ceil(grid.width * scale * pixels) / grid.width;
    canvas.width = Math.ceil(bounds.width * drawn);
    canvas.height = Math.ceil(bounds.height * drawn);
    for (let y = box.y; y < box.y + box.height; y++) {
      for (let x = box.x; x < box.x + box.width; x++) {
        const cell = cellAt(x, y);
        if (cell === EMPTY || !tileset.has(cell)) continue;
        const at = grid.cellToLocal({ x: 0, y: 0 }, x, y);
        const [px, py] = [at.x - bounds.x, at.y - bounds.y];
        context.globalAlpha = isIn(inner, { x, y }) ? 1 : AROUND_ALPHA;
        drawTile(context, tileset, images, cell, px, py, drawn);
      }
    }
    context.setTransform(drawn, 0, 0, drawn, 0, 0);
    context.globalAlpha = 1;
    context.strokeStyle = cssColor(canvasColor.danger);
    context.lineWidth = SEAM / scale;
    context.beginPath();
    for (const { cell, side } of seams) {
      const { x, y } = grid.boundsOf(cell.x, cell.y, 1, 1);
      const [ax, ay, bx, by] = ENDS[side];
      const [left, top] = [x - bounds.x, y - bounds.y];
      context.moveTo(left + ax * grid.width, top + ay * grid.height);
      context.lineTo(left + bx * grid.width, top + by * grid.height);
    }
    context.stroke();
  });
  return (
    <canvas
      ref={ref}
      {...stylex.props(styles.canvas)}
      style={{ width: bounds.width * scale, aspectRatio: `${bounds.width} / ${bounds.height}` }}
      aria-hidden
    />
  );
}
