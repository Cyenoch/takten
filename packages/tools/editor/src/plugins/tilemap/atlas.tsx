import type { TileSet } from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";
import { useLayoutEffect, useMemo, useRef, type PointerEvent, type ReactNode } from "react";

import { useEditor } from "../../client/api";
import { Select, shared, useScrollFade } from "../../ui";
import { color, size } from "../../ui/tokens.stylex";
import { atlasGeometry, type AtlasGeometry } from "./pictures";

const ZOOMS = [0.25, 0.33, 0.5, 1, 2, 3, 4, 6, 8, 12, 16];
/** The largest zoom at which a tile is at most `size` pixels wide, or the smallest one. */
export const zoomFor = (tileset: TileSet, size: number): number =>
  ZOOMS.findLast((zoom) => tileset.grid.width * zoom <= size) ?? (ZOOMS[0] as number);
const ZOOM_ITEMS = ZOOMS.map((value) => ({ value, title: `${Math.round(value * 100)}%` }));

const styles = stylex.create({
  box: {
    height: "100%",
    padding: size.inset,
    overflow: "auto",
    scrollbarGutter: "stable",
  },
  atlas: { position: "relative" },
  image: {
    position: "absolute",
    top: 0,
    left: 0,
    maxWidth: "none",
    transformOrigin: "0 0",
    imageRendering: "pixelated",
  },
  drawing: {
    position: "absolute",
    inset: 0,
    touchAction: "none",
    cursor: "crosshair",
    overflow: "visible",
  },
  zoom: { width: 76 },
});

/** Lines that are equally thin at every zoom. */
export const drawn = stylex.create({
  grid: {
    fill: "none",
    stroke: color.muted,
    strokeOpacity: 0.45,
    vectorEffect: "non-scaling-stroke",
  },
  chosen: {
    fill: color.accent,
    fillOpacity: 0.18,
    stroke: color.accent,
    strokeWidth: 2,
    vectorEffect: "non-scaling-stroke",
  },
});

export interface AtlasPoint {
  readonly column: number;
  readonly row: number;
  /** In pixels of the image. */
  readonly x: number;
  readonly y: number;
  readonly event: PointerEvent<SVGSVGElement>;
}

export interface AtlasPointer {
  press(at: AtlasPoint): void;
  drag?(at: AtlasPoint): void;
  release?(): void;
  cancel?(): void;
  hover?(at: AtlasPoint | null): void;
}

/** The image of one atlas with a grid over its tiles. Children are drawn on top, in pixels of the image. */
export function Atlas({
  tileset,
  source,
  zoom,
  onZoom,
  onHeight,
  pointer,
  children,
}: {
  readonly tileset: TileSet;
  readonly source: number;
  readonly zoom: number;
  onZoom(zoom: number): void;
  /** The height it has when it comes. */
  onHeight?(height: number): void;
  readonly pointer: AtlasPointer;
  readonly children: (atlas: AtlasGeometry) => ReactNode;
}) {
  const editor = useEditor();
  const atlas = useMemo(() => atlasGeometry(tileset, source), [tileset, source]);
  const pressed = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  const boxRef = useScrollFade(box);
  useLayoutEffect(() => {
    if (box.current) onHeight?.(box.current.clientHeight);
    // Only when it comes: a zoom that somebody chose stays.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const { width, height, columns, rows } = atlas;
  const texture = tileset.sources.get(source)?.texture ?? "";
  const at = (event: PointerEvent<SVGSVGElement>): AtlasPoint => {
    const box = event.currentTarget.getBoundingClientRect();
    const [x, y] = [(event.clientX - box.left) / zoom, (event.clientY - box.top) / zoom];
    return { ...atlas.tileAt(x, y), x, y, event };
  };
  const end = (how: "release" | "cancel") => {
    if (!pressed.current) return;
    pressed.current = false;
    pointer[how]?.();
  };
  const grid = useMemo(() => {
    const lines: string[] = [];
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const { column: c, row: r } = atlas.tileAt(
          atlas.placeOf(column, row).x + 0.5,
          atlas.placeOf(column, row).y + 0.5,
        );
        if (c !== column || r !== row) continue;
        const p = atlas.placeOf(column, row);
        lines.push(`M${p.x} ${p.y}h${p.width}v${p.height}h${-p.width}z`);
      }
    }
    return lines.join("");
  }, [atlas, columns, rows]);
  return (
    <div
      ref={boxRef}
      {...stylex.props(styles.box)}
      onWheel={(event) => {
        if (!event.ctrlKey && !event.metaKey) return;
        const next = ZOOMS.filter((z) => (event.deltaY < 0 ? z > zoom : z < zoom));
        const step = event.deltaY < 0 ? next[0] : next.at(-1);
        if (step !== undefined) onZoom(step);
      }}
    >
      <div
        {...stylex.props(shared.checker, styles.atlas)}
        style={{ width: width * zoom, height: height * zoom }}
      >
        {texture !== "" && (
          <img
            src={editor.assetUrl(texture)}
            alt=""
            draggable={false}
            {...stylex.props(styles.image)}
            style={{ transform: `scale(${zoom})` }}
          />
        )}
        <svg
          width={width * zoom}
          height={height * zoom}
          viewBox={`0 0 ${width} ${height}`}
          {...stylex.props(styles.drawing)}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            pressed.current = true;
            pointer.press(at(event));
          }}
          onPointerMove={(event) => {
            const point = at(event);
            if (pressed.current) pointer.drag?.(point);
            pointer.hover?.(point);
          }}
          onPointerUp={() => end("release")}
          onPointerCancel={() => end("cancel")}
          onPointerLeave={() => pointer.hover?.(null)}
        >
          <path {...stylex.props(drawn.grid)} d={grid} />
          {children(atlas)}
        </svg>
      </div>
    </div>
  );
}

export function ZoomSelect({
  label,
  zoom,
  onZoom,
}: {
  readonly label: string;
  readonly zoom: number;
  onZoom(zoom: number): void;
}) {
  return (
    <Select
      label={label}
      value={zoom}
      items={ZOOM_ITEMS}
      style={[styles.zoom, shared.number]}
      onChange={onZoom}
    />
  );
}
