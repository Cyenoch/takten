import type { TileSet } from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";
import { useRef, useState, type PointerEvent } from "react";

import { t } from "../../client/api";
import type { Drag } from "../../ui";
import { color, radius } from "../../ui/tokens.stylex";
import { drawn } from "./atlas";
import { TilesPicture } from "./pictures";

const words = t.tilemap;
const SIZE = 224;

type Polygon = readonly number[];
interface Shape {
  readonly polygon: Polygon;
}

const styles = stylex.create({
  box: {
    position: "relative",
    overflow: "hidden",
    borderRadius: radius.control,
    backgroundColor: color.field,
  },
  tile: { position: "absolute", top: "50%", left: "50%", display: "grid" },
  drawing: { position: "absolute", inset: 0, touchAction: "none" },
  shape: {
    fill: color.accent,
    fillOpacity: 0.2,
    stroke: color.accent,
    vectorEffect: "non-scaling-stroke",
    cursor: "pointer",
  },
  active: { fillOpacity: 0.4, strokeWidth: 2, cursor: "copy" },
  corner: {
    fill: color.panel,
    stroke: color.accent,
    strokeWidth: 2,
    vectorEffect: "non-scaling-stroke",
    cursor: "move",
  },
});

const toPath = (polygon: Polygon) =>
  `M${Array.from({ length: polygon.length / 2 }, (_, i) => `${polygon[i * 2]} ${polygon[i * 2 + 1]}`).join("L")}z`;

/** The side that a point is closest to, by the index of its end. */
function nearestSide(polygon: Polygon, x: number, y: number): number {
  const n = polygon.length / 2;
  let best = 0;
  let least = Infinity;
  for (let i = 0; i < n; i++) {
    const j = (i + n - 1) % n;
    const [ax, ay] = [polygon[j * 2] as number, polygon[j * 2 + 1] as number];
    const [bx, by] = [polygon[i * 2] as number, polygon[i * 2 + 1] as number];
    const [dx, dy] = [bx - ax, by - ay];
    const along = Math.min(
      1,
      Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)),
    );
    const distance = Math.hypot(ax + along * dx - x, ay + along * dy - y);
    if (distance < least) [best, least] = [i, distance];
  }
  return best;
}

const withPoint = (
  shapes: readonly Shape[],
  shape: number,
  at: number,
  remove: number,
  ...point: number[]
) =>
  shapes.map((s, i) =>
    i === shape ? { ...s, polygon: s.polygon.toSpliced(at * 2, remove * 2, ...point) } : s,
  );

/** Corners can be dragged; a press on a side adds one, and a double click removes one. */
export function ShapeEditor<S extends Shape>({
  tileset,
  cell,
  shapes,
  active,
  onActive,
  drag: startDrag,
}: {
  readonly tileset: TileSet;
  readonly cell: number;
  readonly shapes: readonly S[];
  readonly active: number;
  onActive(shape: number): void;
  drag(): Drag<readonly Shape[]>;
}) {
  const { grid } = tileset;
  const svg = useRef<SVGSVGElement>(null);
  const live = useRef<{
    /** Begins with the first real change, so that the presses of a double click are none. */
    drag: Drag<readonly Shape[]> | undefined;
    shape: number;
    point: number;
    shapes: readonly Shape[];
  } | null>(null);
  /** The corner that was pressed last. The capture sends the double click to the whole drawing. */
  const pressed = useRef<{ shape: number; point: number } | null>(null);
  /** While dragging; the file follows a little later. */
  const [moving, setMoving] = useState<readonly Shape[] | null>(null);
  const reach = Math.max(grid.width, grid.height) * 0.75;
  const scale = SIZE / (2 * reach);
  const shown = moving ?? shapes;
  const at = (event: PointerEvent): [number, number] => {
    const box = (svg.current as SVGSVGElement).getBoundingClientRect();
    const snap = (v: number) => Math.round((v / scale - reach) * 2) / 2;
    return [snap(event.clientX - box.left), snap(event.clientY - box.top)];
  };
  const change = (next: readonly Shape[]) => {
    const now = live.current;
    if (!now) return;
    now.shapes = next;
    now.drag ??= startDrag();
    now.drag.update(next);
    setMoving(next);
  };
  const begin = (event: PointerEvent, shape: number, point: number, from: readonly Shape[]) => {
    event.stopPropagation();
    (svg.current as SVGSVGElement).setPointerCapture(event.pointerId);
    onActive(shape);
    live.current = { drag: undefined, shape, point, shapes: shown };
    pressed.current = from === shown ? { shape, point } : null;
    if (from !== shown) change(from);
  };
  const finish = (how: "commit" | "bail") => {
    live.current?.drag?.[how]();
    live.current = null;
    setMoving(null);
  };
  return (
    <div {...stylex.props(styles.box)} style={{ width: SIZE, height: SIZE }}>
      <span
        {...stylex.props(styles.tile)}
        style={{ transform: `translate(-50%,-50%) scale(${scale})` }}
      >
        <TilesPicture
          tileset={tileset}
          pattern={{ width: 1, height: 1, cells: [cell] }}
          size={Math.max(grid.width, grid.height)}
        />
      </span>
      <svg
        ref={svg}
        width={SIZE}
        height={SIZE}
        viewBox={`${-reach} ${-reach} ${2 * reach} ${2 * reach}`}
        aria-label={words.shape}
        {...stylex.props(styles.drawing)}
        onPointerMove={(event) => {
          const now = live.current;
          if (!now) return;
          const [x, y] = at(event);
          const { polygon } = now.shapes[now.shape] as Shape;
          if (polygon[now.point * 2] === x && polygon[now.point * 2 + 1] === y) return;
          change(withPoint(now.shapes, now.shape, now.point, 1, x, y));
        }}
        onPointerUp={() => live.current && finish("commit")}
        onPointerCancel={() => live.current && finish("bail")}
        onDoubleClick={() => {
          const corner = pressed.current;
          if (!corner || (shapes[corner.shape]?.polygon.length ?? 0) <= 6) return;
          const drag = startDrag();
          drag.update(withPoint(shapes, corner.shape, corner.point, 1));
          drag.commit();
          pressed.current = null;
        }}
      >
        <path {...stylex.props(drawn.grid)} d={toPath(grid.outline)} />
        {shown.map(({ polygon }, shape) => (
          <g key={shape}>
            <path
              {...stylex.props(styles.shape, shape === active && styles.active)}
              d={toPath(polygon)}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                if (shape !== active) {
                  onActive(shape);
                  return;
                }
                const [x, y] = at(event);
                const side = nearestSide(polygon, x, y);
                begin(event, shape, side, withPoint(shown, shape, side, 0, x, y));
              }}
            />
            {shape === active &&
              Array.from({ length: polygon.length / 2 }, (_, point) => (
                <circle
                  key={point}
                  {...stylex.props(styles.corner)}
                  cx={polygon[point * 2]}
                  cy={polygon[point * 2 + 1]}
                  r={5 / scale}
                  onPointerDown={(event) => event.button === 0 && begin(event, shape, point, shown)}
                />
              ))}
          </g>
        ))}
      </svg>
    </div>
  );
}
