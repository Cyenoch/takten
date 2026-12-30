import {
  cellsIn,
  EMPTY,
  packCell,
  readPattern,
  unpackCell,
  writePattern,
  type GeneratedMapDef,
  type Pattern,
  type TilemapDef,
  type TilemapLayerDef,
  type TileSet,
} from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  t,
  useDocument,
  useEditor,
  useSession,
  useStore,
  useUi,
  type EditorService,
  type FieldBinding,
} from "../../client/api";
import {
  Button,
  Empty,
  IconButton,
  ListHead,
  NumberField,
  Popover,
  RowButton,
  ScrollFade,
  Select,
  shared,
  Tabs,
} from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { choosePaint, TOOL, TURNS, turnBrush } from "./actions";
import { Atlas, drawn, zoomFor, ZoomSelect, type AtlasPoint } from "./atlas";
import { NewLayer, NewTileset, useTilesets } from "./create";
import type { TilemapDrafts } from "./createModel";
import {
  BOOLEAN,
  choiceType,
  COLOR_ALPHA,
  Form,
  FormField,
  integerType,
  NameField,
  PairField,
  PIXELS,
} from "./forms";
import { Layers } from "./layers";
import { GeneratedMapPanel } from "./generated";
import {
  freeName,
  selectedTarget,
  sourceLabel,
  targetOf,
  tilesetProblem,
  writeTileset,
  type LayerTarget,
} from "./model";
import { oneTile, TilesPicture, type AtlasGeometry } from "./pictures";
import { turnedBrush, type ToolStore } from "./state";

const words = t.tilemap;

const styles = stylex.create({
  palette: { display: "flex", height: "100%" },
  start: {
    display: "flex",
    flexWrap: "wrap",
    alignContent: "flex-start",
    gap: space.l,
    padding: space.xl,
  },
  owner: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    alignContent: "flex-start",
    gap: space.l,
    padding: space.l,
    minWidth: 0,
  },
  sourcePath: { overflowWrap: "anywhere" },
  problem: { width: "100%", color: color.error },
  tools: { flexShrink: 0, display: "flex", gap: space.xs, padding: size.inset },
  list: {
    flexGrow: 1,
    minHeight: 0,
    paddingInline: space.s,
    paddingBottom: space.m,
    overflow: "auto",
  },
  source: { minWidth: 140, maxWidth: 220 },
  swatch: { flexShrink: 0, width: 12, height: 12, borderRadius: 3 },
  patterns: {
    display: "flex",
    flexWrap: "wrap",
    alignContent: "flex-start",
    gap: space.m,
    padding: space.m,
  },
  brush: { display: "flex", alignItems: "center", gap: space.xs, marginInlineEnd: space.xl },
  gaps: {
    display: "grid",
    gridTemplateColumns: "auto 52px",
    alignItems: "center",
    columnGap: space.m,
    marginInlineStart: space.m,
  },
  tiles: { display: "flex", height: "100%" },
  atlas: { flexGrow: 1, minWidth: 0 },
  alternatives: {
    flexShrink: 0,
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    padding: size.inset,
    overflow: "auto",
  },
});

/** A picture that can be chosen, with its name below. */
export const pictures = stylex.create({
  choice: {
    flexDirection: "column",
    justifyContent: "flex-end",
    gap: space.s,
    width: "auto",
    maxWidth: 96,
    padding: space.s,
    borderRadius: radius.control,
  },
});

const DICE = {
  path: "M4 2.5h8A1.5 1.5 0 0 1 13.5 4v8a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12V4A1.5 1.5 0 0 1 4 2.5zM5.5 5.0a.5.5 0 1 0 0 1 .5.5 0 0 0 0-1zM8 7.5a.5.5 0 1 0 0 1 .5.5 0 0 0 0-1zM10.5 10.0a.5.5 0 1 0 0 1 .5.5 0 0 0 0-1z",
};

/** The color of a terrain. */
export const Swatch = ({ color: background }: { readonly color: string }) => (
  <span {...stylex.props(styles.swatch)} style={{ background }} />
);

/** Pixels of a tile at first, and how many rows are there without scrolling. */
const TILE_SIZE = 48;
const TILE_ROWS = 3.5;

const TABS = ["tiles", "terrains", "patterns"] as const;
type Tab = (typeof TABS)[number];

/** What can be painted on the selected layer. */
export const palette = (state: ToolStore, drafts: TilemapDrafts) =>
  function Palette() {
    const editor = useEditor();
    const open = useDocument();
    const data = useSession((s) => s.data);
    useUi((s) => s.selection);
    const choices = useStore(editor.workspace, (s) => s.choices);
    const target = selectedTarget(editor);
    const overrideFile = useStore(state, (s) => s.overrideFile);
    const locked = target?.imported && target.file !== overrideFile;
    const path = editor.selected.length === 1 && editor.selected[0]?.components.TileLayer?.map;
    const file = typeof path === "string" ? editor.assetFileOf(path) : "";
    const map = data.get(file) as unknown as TilemapDef | GeneratedMapDef | undefined;
    const prevChoicesRef = useRef<readonly string[] | null>(null);
    // Activate Tilemap tool only when workspace choices explicitly focus this panel, never fighting Select/Move.
    useEffect(() => {
      const prev = prevChoicesRef.current;
      prevChoicesRef.current = choices;
      if (prev === choices) return;
      if (target && choices[0] === "tilemap" && editor.activeTool?.id !== TOOL) {
        editor.viewport.set({ tool: TOOL });
      }
    }, [choices, editor, target]);
    return (
      <div {...stylex.props(styles.palette)}>
        <Layers
          state={state}
          drafts={drafts}
          target={target}
          settings={target && <LayerSettings target={target} />}
        />
        {open.kind === "ok" && open.live ? null : locked && target && open.kind === "ok" ? (
          <div {...stylex.props(styles.owner)}>
            <span {...stylex.props(styles.sourcePath)}>{target.imported}</span>
            <Button onClick={() => state.set({ overrideFile: target.file })}>
              {words.override}
            </Button>
            <Button
              onClick={() => {
                const suffix = ".tilemap.json";
                const base = freeName(target.file.slice(0, -suffix.length) + "-local", (name) =>
                  data.has(name + suffix),
                );
                return editor.run("tilemap.detach", {
                  file: target.file,
                  to: base + suffix,
                  references: [{ file: open.file, entity: target.entity }],
                });
              }}
            >
              {words.detach}
            </Button>
          </div>
        ) : target ? (
          <Brushes key={target.tilesetFile} state={state} target={target} />
        ) : map && "generator" in map ? (
          <GeneratedMapPanel key={file} file={file} map={map} />
        ) : (
          <div {...stylex.props(styles.start)}>
            <Problem />
            {open.kind === "ok" && editor.hasCommand("tilemap.createMap") && (
              <NewLayer target={null} slot={drafts.map} />
            )}
            {editor.hasCommand("tilemap.createTileset") && <NewTileset slot={drafts.tileset} />}
          </div>
        )}
      </div>
    );
  };

/** Why the selected layer cannot be painted on. */
function Problem() {
  const editor = useEditor();
  const [entity] = editor.selected;
  const path = entity?.components.TileLayer?.map;
  if (!entity || typeof path !== "string" || path === "" || targetOf(editor, entity)) return null;
  const map = editor.connection.state.data.get(editor.assetFileOf(path)) as unknown as
    TilemapDef | GeneratedMapDef | undefined;
  const layer = map?.layers[entity.components.TileLayer?.index as number];
  const message = layer && tilesetProblem(editor, editor.assetFileOf(layer.tileset));
  return <p {...stylex.props(styles.problem)}>{message ?? words.noLayer(path)}</p>;
}

/** What the map says about the layer, for every scene that shows it. */
function LayerSettings({ target: { file, index } }: { readonly target: LayerTarget }) {
  const editor = useEditor();
  const tilesets = useTilesets();
  return (
    <Popover
      label={words.layerSettings}
      trigger={<IconButton icon="settings" label={words.layerSettings} />}
    >
      {() => <LayerFields editor={editor} file={file} index={index} tilesets={tilesets} />}
    </Popover>
  );
}

function LayerFields({
  editor,
  file,
  index,
  tilesets,
}: {
  readonly editor: EditorService;
  readonly file: string;
  readonly index: number;
  readonly tilesets: readonly string[];
}) {
  const data = useSession((s) => s.data.get(file)) as unknown as {
    layers: readonly TilemapLayerDef[];
    imported?: TilemapDef["imported"];
  };
  const layer = data.layers[index] as TilemapLayerDef;
  const field = <K extends keyof TilemapLayerDef>(
    label: string,
    key: K,
    fallback: TilemapLayerDef[K],
  ): FieldBinding => {
    const command = (value: unknown) => ({
      name: "data.set",
      input: { file, path: ["layers", String(index), key], value: value as never },
    });
    return {
      label,
      value: (layer[key] ?? fallback) as never,
      readOnly: !!data.imported && key !== "zIndex" && key !== "ySort",
      set: (value) => void editor.runAll("tilemap.layer", [command(value)]),
      drag: () => {
        const drag = editor.connection.drag("tilemap.layer");
        return {
          update: (value) => drag.update([command(value)]),
          commit: () => void editor.commit(drag),
          bail: () => void editor.attempt(drag.bail()),
        };
      },
    };
  };
  const offset = field(words.offset, "offset", [0, 0]);
  const pair = layer.offset ?? ([0, 0] as const);
  const part = (
    label: string,
    value: number,
    change: (value: number) => readonly [number, number],
  ) => ({
    ...offset,
    label,
    value,
    set: (next: unknown) => offset.set(change(next as number) as never),
    drag: () => {
      const drag = offset.drag();
      return { ...drag, update: (next: unknown) => drag.update(change(next as number) as never) };
    },
  });
  return (
    <Form>
      <NameField field={field(words.name, "name", "")} />
      <FormField type={choiceType(tilesets)} field={field(words.tileset, "tileset", "")} />
      <FormField type={integerType(-32768, 32767)} field={field(words.zIndex, "zIndex", 0)} />
      <PairField
        type={PIXELS}
        label={words.offset}
        unit="px"
        fieldOf={(label, i) => part(label, pair[i], (v) => pair.with(i, v) as never)}
      />
      <FormField type={COLOR_ALPHA} field={withAlpha(field(words.tint, "tint", "#ffffffff"))} />
      <FormField type={BOOLEAN} field={field(words.visible, "visible", true)} />
      <FormField type={BOOLEAN} field={field(words.ySort, "ySort", false)} />
    </Form>
  );
}

/** Files may leave out an opaque alpha. */
export const withAlpha = (field: FieldBinding): FieldBinding => ({
  ...field,
  value: typeof field.value === "string" ? field.value.padEnd(9, "f") : field.value,
});

function Brushes({ state, target }: { readonly state: ToolStore; readonly target: LayerTarget }) {
  const editor = useEditor();
  const { tileset, tilesetFile } = target;
  const paints = useStore(state, (s) => s.paints);
  const [chosen, setChosen] = useState<Tab>(paints === "terrain" ? "terrains" : "tiles");
  // Picking a tile from the map leaves the terrains.
  const tab = paints === "terrain" ? "terrains" : chosen === "terrains" ? "tiles" : chosen;
  const [source, setSource] = useState(() => [...tileset.sources.keys()][0] ?? 0);
  const [chosenZoom, setZoom] = useState<number | null>(null);
  const [height, setHeight] = useState(Infinity);
  const zoom = chosenZoom ?? zoomFor(tileset, Math.min(TILE_SIZE, height / TILE_ROWS));
  const sources = [...tileset.sources.values()];
  const shown = tileset.sources.has(source) ? source : (sources[0]?.id ?? 0);
  const activateTileTool = () => {
    if (editor.activeTool?.id !== TOOL) editor.viewport.set({ tool: TOOL });
  };
  return (
    <Tabs
      onPanel
      ownScroll={tab === "tiles"}
      label={words.tool}
      style={shared.grow}
      tabs={TABS.map((id) => ({ id, title: words.tabs[id] }))}
      shown={tab}
      end={
        <>
          {target.imported && (
            <Button pressed onClick={() => state.set({ overrideFile: null })}>
              {words.override}
            </Button>
          )}
          {tab !== "terrains" && <Brush state={state} target={target} />}
          {tab === "tiles" && sources.length > 1 && (
            <Select
              label={words.source}
              value={shown}
              items={sources.map((src) => ({ value: src.id, title: sourceLabel(src) }))}
              style={styles.source}
              onChange={(next) => {
                activateTileTool();
                setSource(next);
              }}
            />
          )}
          {tab === "tiles" && <ZoomSelect label={words.zoom} zoom={zoom} onZoom={setZoom} />}
          <IconButton
            icon={{ path: "M3 13l.8-3L11 2.8 13.2 5 6 12.2z" }}
            label={words.openTileset}
            onClick={() => editor.open(tilesetFile)}
          />
        </>
      }
      onShow={(id) => {
        activateTileTool();
        setChosen(id as Tab);
        state.set({ paints: id === "terrains" ? "terrain" : "tiles" });
      }}
    >
      {tab === "tiles" && tileset.sources.has(shown) && (
        <div {...stylex.props(styles.tiles)} onPointerDownCapture={activateTileTool}>
          <div {...stylex.props(styles.atlas)}>
            <Tiles
              state={state}
              tileset={tileset}
              source={shown}
              zoom={zoom}
              onZoom={setZoom}
              onHeight={setHeight}
            />
          </div>
          <Alternatives state={state} tileset={tileset} />
        </div>
      )}
      {tab === "terrains" && (
        <div onPointerDownCapture={activateTileTool}>
          <Terrains state={state} tileset={tileset} />
        </div>
      )}
      {tab === "patterns" && (
        <div onPointerDownCapture={activateTileTool}>
          <Patterns state={state} tileset={tileset} />
        </div>
      )}
    </Tabs>
  );
}

const keyOf = (column: number, row: number) => `${column},${row}`;

/** Tiles of an atlas next to each other as they are there. */
function patternOf(source: number, keys: ReadonlySet<string>): Pattern | null {
  const tiles = [...keys].map((key) => key.split(",").map(Number) as [number, number]);
  if (tiles.length === 0) return null;
  const [xs, ys] = [tiles.map(([x]) => x), tiles.map(([, y]) => y)];
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  const block = { x, y, width: Math.max(...xs) - x + 1, height: Math.max(...ys) - y + 1 };
  const cells = [...cellsIn(block)].map(({ x: column, y: row }) =>
    keys.has(keyOf(column, row)) ? packCell({ source, column, row }) : EMPTY,
  );
  return { width: block.width, height: block.height, cells };
}

function Tiles({
  state,
  tileset,
  source,
  zoom,
  onZoom,
  onHeight,
}: {
  readonly state: ToolStore;
  readonly tileset: TileSet;
  readonly source: number;
  readonly zoom: number;
  onZoom(zoom: number): void;
  onHeight(height: number): void;
}) {
  const editor = useEditor();
  const brush = useStore(state, (s) => s.brush);
  const start = useRef<{ readonly at: AtlasPoint; readonly others: ReadonlySet<string> } | null>(
    null,
  );
  const chosen = useMemo(() => {
    const keys = new Set<string>();
    for (const cell of Array.from(brush?.cells ?? [])) {
      const ref = unpackCell(cell);
      if (cell !== EMPTY && ref.source === source) keys.add(keyOf(ref.column, ref.row));
    }
    return keys;
  }, [brush, source]);
  const geometry = useRef<AtlasGeometry | null>(null);
  const choose = (to: AtlasPoint) => {
    const [from, atlas] = [start.current, geometry.current];
    if (!from || !atlas) return;
    const [x, y] = [Math.min(from.at.column, to.column), Math.min(from.at.row, to.row)];
    const width = Math.abs(from.at.column - to.column) + 1;
    const height = Math.abs(from.at.row - to.row) + 1;
    const keys = new Set(from.others);
    for (const { x: column, y: row } of cellsIn({ x, y, width, height })) {
      const place = atlas.placeOf(column, row);
      const tile = atlas.tileAt(place.x + 0.5, place.y + 0.5);
      if (tile.column === column && tile.row === row) keys.add(keyOf(column, row));
    }
    choosePaint(editor, state, {
      brush: patternOf(source, keys),
      transform: 0,
      paints: "tiles",
      erase: false,
    });
  };
  return (
    <Atlas
      tileset={tileset}
      source={source}
      zoom={zoom}
      onZoom={onZoom}
      onHeight={onHeight}
      pointer={{
        press(at) {
          start.current = { at, others: at.event.shiftKey ? chosen : new Set() };
          choose(at);
        },
        drag: choose,
        release: () => (start.current = null),
        cancel: () => (start.current = null),
      }}
    >
      {(atlas) => {
        geometry.current = atlas;
        return [...chosen].map((key) => {
          const [column, row] = key.split(",").map(Number) as [number, number];
          return <rect key={key} {...stylex.props(drawn.chosen)} {...atlas.placeOf(column, row)} />;
        });
      }}
    </Atlas>
  );
}

function Terrains({ state, tileset }: { readonly state: ToolStore; readonly tileset: TileSet }) {
  const editor = useEditor();
  const chosen = useStore(state, (s) => s.terrain);
  const path = useStore(state, (s) => s.path);
  const sets = Object.entries(tileset.def.terrains ?? {});
  if (sets.length === 0) return <Empty>{words.noTerrains}</Empty>;
  return (
    <ScrollFade style={styles.list}>
      <div {...stylex.props(styles.tools)}>
        {[false, true].map((value) => (
          <Button
            key={String(value)}
            pressed={path === value}
            onClick={() => state.set({ path: value })}
          >
            {value ? words.path : words.connect}
          </Button>
        ))}
      </div>
      {sets.map(([set, { terrains }]) => (
        <div key={set} role="group" aria-label={set}>
          <ListHead title={set} />
          {Object.entries(terrains).map(([terrain, { color: shown = "#7f849c" }]) => (
            <RowButton
              key={terrain}
              selected={chosen?.set === set && chosen.terrain === terrain}
              onPress={() =>
                choosePaint(editor, state, {
                  terrain: { set, terrain },
                  paints: "terrain",
                  erase: false,
                })
              }
            >
              <Swatch color={shown} />
              <span {...stylex.props(shared.ellipsis)}>{terrain}</span>
            </RowButton>
          ))}
        </div>
      ))}
    </ScrollFade>
  );
}

function Patterns({ state, tileset }: { readonly state: ToolStore; readonly tileset: TileSet }) {
  const editor = useEditor();
  const brush = useStore(state, (s) => s.brush);
  const patterns = useMemo(
    () =>
      Object.entries(tileset.def.patterns ?? {}).map(([name, def]) => ({
        name,
        pattern: readPattern(def),
      })),
    [tileset],
  );
  if (patterns.length === 0) return <Empty>{words.noPatterns}</Empty>;
  return (
    <div {...stylex.props(styles.patterns)}>
      {patterns.map(({ name, pattern }) => (
        <RowButton
          key={name}
          selected={brush === pattern}
          style={pictures.choice}
          onPress={() =>
            choosePaint(editor, state, {
              brush: pattern,
              transform: 0,
              paints: "tiles",
              random: false,
              erase: false,
            })
          }
        >
          <TilesPicture tileset={tileset} pattern={pattern} size={72} />
          <span {...stylex.props(shared.ellipsis)}>{name}</span>
        </RowButton>
      ))}
    </div>
  );
}

/** What is about to be painted, and how; between the tabs and what belongs to the tiles on the left. */
function Brush({
  state,
  target: { tileset, tilesetFile },
}: {
  readonly state: ToolStore;
  readonly target: LayerTarget;
}) {
  const editor = useEditor();
  const now = useStore(state, (s) => s);
  const { brush, random, gaps } = now;
  const shown = turnedBrush(now, tileset);
  const save = async () => {
    if (!shown) return;
    const { patterns = {} } = tileset.def;
    const name = freeName("pattern", (n) => n in patterns);
    await writeTileset(editor, tilesetFile, {
      ...tileset.def,
      patterns: { ...patterns, [name]: writePattern(shown) },
    });
  };
  return (
    <div {...stylex.props(styles.brush)}>
      {shown && <TilesPicture tileset={tileset} pattern={shown} size={22} />}
      {brush && brush.cells.length > 1 && (
        <IconButton icon="plus" label={words.savePattern} onClick={() => void save()} />
      )}
      {TURNS.map(({ id, shortcut, by, path }) => (
        <IconButton
          key={id}
          icon={{ path }}
          label={words[id]}
          shortcut={shortcut}
          onClick={() => turnBrush(state, by)}
        />
      ))}
      <IconButton
        icon={DICE}
        label={words.random}
        pressed={random}
        onClick={() => state.set({ random: !random })}
      />
      {random && (
        <div {...stylex.props(styles.gaps)}>
          <NumberField
            label={words.gaps}
            value={gaps}
            min={0}
            max={0.99}
            step={0.01}
            onChange={(next) => state.set({ gaps: next })}
            onDrag={() => ({
              update: (next) => state.set({ gaps: next }),
              commit() {},
              bail: () => state.set({ gaps }),
            })}
          />
        </div>
      )}
    </div>
  );
}

/** Other versions of the one tile that was chosen. */
function Alternatives({
  state,
  tileset,
}: {
  readonly state: ToolStore;
  readonly tileset: TileSet;
}) {
  const editor = useEditor();
  const brush = useStore(state, (s) => s.brush);
  const [cell] = brush?.cells.length === 1 ? Array.from(brush.cells) : [];
  if (cell === undefined || cell === EMPTY || !tileset.has(cell)) return null;
  const { source, column, row, alternative } = unpackCell(cell);
  const { alternatives = {} } = tileset.def.sources[source]?.tiles?.[keyOf(column, row)] ?? {};
  const ids = Object.keys(alternatives);
  if (ids.length === 0) return null;
  return (
    <ScrollFade style={styles.alternatives} role="group" aria-label={words.alternatives}>
      {["0", ...ids].map((id) => {
        const pattern = oneTile(source, column, row, Number(id));
        return (
          <RowButton
            key={id}
            label={id}
            selected={alternative === Number(id)}
            style={pictures.choice}
            onPress={() => choosePaint(editor, state, { brush: pattern })}
          >
            <TilesPicture tileset={tileset} pattern={pattern} size={24} />
          </RowButton>
        );
      })}
    </ScrollFade>
  );
}
