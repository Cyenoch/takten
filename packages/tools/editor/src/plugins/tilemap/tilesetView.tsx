import { packCell, type TileRef, type TileSet } from "@takten/tilemap";
import { MAX_SOURCES, nextSourceOf, tileDefOf, withSources } from "@takten/tilemap/editing";
import * as stylex from "@stylexjs/stylex";
import { useRef, useState } from "react";

import { t, useEditor, useSession } from "../../client/api";
import { IconButton, ScrollFade, Tabs } from "../../ui";
import { color, space } from "../../ui/tokens.stylex";
import { Atlas, drawn, zoomFor, ZoomSelect, type AtlasPoint } from "./atlas";
import { sourceLabel, tilesetCommand, tilesetOf, tilesetProblem } from "./model";
import type { AtlasGeometry } from "./pictures";
import { ModeFields, ModeList, SourceFields, TileFields } from "./tilesetPanels";
import {
  tilePainter,
  tilesetEditing,
  zonesOf,
  zoneTerrain,
  type AtlasHit,
  type TilesetEditing,
  type TilesetMode,
} from "./tilesetModel";

const words = t.tilemap;

const styles = stylex.create({
  view: { display: "grid", gridTemplateColumns: "210px minmax(0, 1fr) 280px", height: "100%" },
  side: { minHeight: 0, paddingBlock: space.m, overflow: "auto" },
  problem: { padding: space.xl, color: color.error },
  given: {
    fill: color.accent,
    fillOpacity: 0.4,
    stroke: color.accent,
    vectorEffect: "non-scaling-stroke",
  },
  zone: { fillOpacity: 0.7, stroke: color.panel, vectorEffect: "non-scaling-stroke" },
  label: { fill: color.panel, fillOpacity: 0.6 },
  sameLabel: { fill: color.accentSoft, fillOpacity: 0.85 },
  labelText: { fill: color.ink, textAnchor: "middle", dominantBaseline: "central" },
});

/** Everything about the tiles of one file: their pictures, shapes, ground, terrains and data. */
export function TilesetView({ file }: { readonly file: string }) {
  const editor = useEditor();
  useSession((s) => s.data.get(file));
  const tileset = tilesetOf(editor, file);
  if (!tileset) return <p {...stylex.props(styles.problem)}>{tilesetProblem(editor, file)}</p>;
  return <Tileset key={file} editing={tilesetEditing(editor, file, tileset)} />;
}

function Tileset({ editing }: { readonly editing: TilesetEditing }) {
  const { def, tileset, write } = editing;
  const sources = [...tileset.sources.values()];
  const [wanted, setSource] = useState(sources[0]?.id ?? 1);
  const [zoom, setZoom] = useState(() => zoomFor(tileset, 96));
  const [chosenMode, setMode] = useState<TilesetMode>({ kind: "select" });
  const [tiles, setTiles] = useState<readonly TileRef[]>([]);
  const source = tileset.sources.has(wanted) ? wanted : (sources[0]?.id ?? 1);
  // What undoing or another program removed cannot be given any more.
  const mode = exists(tileset, chosenMode) ? chosenMode : ({ kind: "select" } as const);
  const present = tiles.filter((ref) => ref.source === source && tileset.has(packCell(ref)));
  const next = nextSourceOf(def);
  const addSource = () => {
    void write(withSources(def, { ...def.sources, [next]: { columns: 1, rows: 1 } })).then(
      (done) => done && setSource(next),
    );
  };
  return (
    <div {...stylex.props(styles.view)}>
      <ScrollFade as="aside" style={styles.side}>
        <ModeList editing={editing} mode={mode} onMode={setMode} />
      </ScrollFade>
      <Tabs
        onPanel
        label={words.atlas}
        tabs={sources.map((src) => ({ id: String(src.id), title: sourceLabel(src) }))}
        shown={String(source)}
        end={
          <>
            <IconButton
              icon="plus"
              label={words.addAtlas}
              disabled={next > MAX_SOURCES}
              onClick={addSource}
            />
            <ZoomSelect label={words.zoom} zoom={zoom} onZoom={setZoom} />
          </>
        }
        onShow={(id) => {
          setSource(Number(id));
          setMode({ kind: "select" });
          setTiles([]);
        }}
      >
        <TilesetAtlas
          editing={editing}
          source={source}
          zoom={zoom}
          onZoom={setZoom}
          mode={mode}
          tiles={present}
          onTiles={setTiles}
        />
      </Tabs>
      <ScrollFade as="aside" style={styles.side}>
        {mode.kind !== "select" ? (
          <ModeFields editing={editing} mode={mode} onMode={setMode} />
        ) : present.length > 0 ? (
          <TileFields editing={editing} tiles={present} onTiles={setTiles} />
        ) : (
          <SourceFields editing={editing} source={source} onRemoved={() => setTiles([])} />
        )}
      </ScrollFade>
    </div>
  );
}

function exists({ def }: TileSet, mode: TilesetMode): boolean {
  if (mode.kind === "select") return true;
  if (mode.kind === "terrain")
    return def.terrains?.[mode.set]?.terrains[mode.terrain] !== undefined;
  return (mode.kind === "areas" && mode.name === "blocked") || mode.name in (def[mode.kind] ?? {});
}

type AtlasTile = Pick<TileRef, "column" | "row">;

const sameTile = (a: AtlasTile, b: AtlasTile) => a.column === b.column && a.row === b.row;

function TilesetAtlas({
  editing,
  source,
  zoom,
  onZoom,
  mode,
  tiles,
  onTiles,
}: {
  readonly editing: TilesetEditing;
  readonly source: number;
  readonly zoom: number;
  onZoom(zoom: number): void;
  readonly mode: TilesetMode;
  readonly tiles: readonly TileRef[];
  onTiles(tiles: readonly TileRef[]): void;
}) {
  const editor = useEditor();
  const { tileset, file } = editing;
  const geometry = useRef<AtlasGeometry | null>(null);
  const stroke = useRef<{
    readonly drag: ReturnType<typeof editor.connection.drag>;
    readonly painter: ReturnType<typeof tilePainter>;
  } | null>(null);
  const start = useRef<{ readonly at: AtlasPoint; readonly others: readonly TileRef[] } | null>(
    null,
  );

  const hitAt = ({ column, row, x, y }: AtlasPoint): AtlasHit => {
    const {
      x: left,
      y: top,
      width,
      height,
    } = (geometry.current as AtlasGeometry).placeOf(column, row);
    const [offsetX, offsetY] = tileDefOf(tileset.def, { source, column, row }).offset ?? [0, 0];
    // The cell is drawn where the picture's offset leaves it.
    return {
      ref: { source, column, row },
      x: x - left - width / 2 + offsetX,
      y: y - top - height / 2 + offsetY,
    };
  };
  const choose = (to: AtlasPoint) => {
    const [from, atlas] = [start.current, geometry.current];
    if (!from || !atlas) return;
    const found: TileRef[] = [];
    for (let row = Math.min(from.at.row, to.row); row <= Math.max(from.at.row, to.row); row++) {
      for (
        let c = Math.min(from.at.column, to.column);
        c <= Math.max(from.at.column, to.column);
        c++
      ) {
        const place = atlas.placeOf(c, row);
        if (sameTile(atlas.tileAt(place.x + 0.5, place.y + 0.5), { column: c, row }))
          found.push({ source, column: c, row });
      }
    }
    onTiles([...from.others.filter((ref) => !found.some((f) => sameTile(f, ref))), ...found]);
  };
  const send = () => {
    const now = stroke.current;
    now?.drag.update([tilesetCommand(file, now.painter.def)]);
  };
  const isSelecting = mode.kind === "select";
  return (
    <Atlas
      tileset={tileset}
      source={source}
      zoom={zoom}
      onZoom={onZoom}
      pointer={{
        press(at) {
          if (isSelecting) {
            start.current = { at, others: at.event.shiftKey ? tiles : [] };
            choose(at);
            return;
          }
          stroke.current = {
            drag: editor.connection.drag("tilemap.tileset"),
            painter: tilePainter(editing, mode, hitAt(at)),
          };
          send();
        },
        drag(at) {
          if (isSelecting) {
            choose(at);
            return;
          }
          const now = stroke.current;
          const before = now?.painter.def;
          now?.painter.to(hitAt(at));
          if (now && now.painter.def !== before) send();
        },
        release() {
          start.current = null;
          const now = stroke.current;
          stroke.current = null;
          if (now) void editor.commit(now.drag);
        },
        cancel() {
          start.current = null;
          const now = stroke.current;
          stroke.current = null;
          if (now) void editor.attempt(now.drag.bail());
        },
      }}
    >
      {(atlas) => {
        geometry.current = atlas;
        return (
          <>
            <Given tileset={tileset} source={source} atlas={atlas} mode={mode} />
            {isSelecting &&
              tiles.map(({ column, row }) => (
                <rect
                  key={`${column},${row}`}
                  {...stylex.props(drawn.chosen)}
                  {...atlas.placeOf(column, row)}
                />
              ))}
          </>
        );
      }}
    </Atlas>
  );
}

const toPath = (points: readonly number[], dx: number, dy: number) =>
  `M${Array.from({ length: points.length / 2 }, (_, i) => `${(points[i * 2] as number) + dx} ${(points[i * 2 + 1] as number) + dy}`).join("L")}z`;

/** What the tiles have of the chosen kind, drawn over them. */
function Given({
  tileset,
  source,
  atlas,
  mode,
}: {
  readonly tileset: TileSet;
  readonly source: number;
  readonly atlas: AtlasGeometry;
  readonly mode: TilesetMode;
}) {
  const { def } = tileset;
  if (mode.kind === "select") return null;
  const zones = mode.kind === "terrain" ? zonesOf(tileset, mode.set) : [];
  const colors = mode.kind === "terrain" ? def.terrains?.[mode.set]?.terrains : undefined;
  return Object.keys(def.sources[source]?.tiles ?? {}).map((key) => {
    const [column, row] = key.split(",").map(Number) as [number, number];
    const ref = { source, column, row };
    const tile = tileDefOf(def, ref);
    const { x, y, width, height } = atlas.placeOf(column, row);
    const [offsetX, offsetY] = tile.offset ?? [0, 0];
    const [cx, cy] = [x + width / 2 - offsetX, y + height / 2 - offsetY];
    if (mode.kind === "terrain") {
      return zones.map(({ zone, polygon }) => {
        const terrain = zoneTerrain(def, ref, mode.set, zone);
        if (terrain === undefined) return null;
        const color = colors?.[terrain]?.color ?? "#7f849c";
        return (
          <path
            key={key + JSON.stringify(zone)}
            {...stylex.props(styles.zone)}
            fill={color}
            d={toPath(polygon, cx, cy)}
          />
        );
      });
    }
    if (mode.kind === "collision" || mode.kind === "occlusion") {
      const value = tile[mode.kind]?.[mode.name];
      if (value === undefined) return null;
      const shapes =
        value === true
          ? [tileset.grid.outline]
          : value.map((s) => ("polygon" in s ? s.polygon : s));
      return (
        <path
          key={key}
          {...stylex.props(styles.given)}
          d={shapes.map((s) => toPath(s, cx, cy)).join("")}
        />
      );
    }
    const text = mode.kind === "areas" ? tile.area : tile.data?.[mode.name];
    if (text === undefined) return null;
    const isSame = text === (mode.kind === "data" ? mode.value : mode.name);
    return (
      <g key={key}>
        <rect
          {...stylex.props(styles.label, isSame && styles.sameLabel)}
          x={x}
          y={y}
          width={width}
          height={height}
        />
        <text
          {...stylex.props(styles.labelText)}
          x={x + width / 2}
          y={y + height / 2}
          fontSize={Math.min(width, height) / 3}
        >
          {String(text)}
        </text>
      </g>
    );
  });
}
