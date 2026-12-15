import type { JsonValue } from "@takten/scene";
import {
  packCell,
  readPattern,
  type CollisionShapeDef,
  type TileRef,
  type TileSetDef,
} from "@takten/tilemap";
import {
  MAX_AREAS,
  tileDefOf,
  withAlternative,
  withoutAlternative,
  withPartRenamed,
  withSources,
  withSourceSize,
  withTerrainRenamed,
  withTerrainSetRenamed,
  withTiles,
  type TileSetPart,
} from "@takten/tilemap/editing";
import * as stylex from "@stylexjs/stylex";
import { useState, type ReactNode } from "react";

import {
  type EditorService,
  fieldName,
  t,
  useEditor,
  useImageSize,
  UserError,
} from "../../client/api";
import {
  Button,
  FieldLabel,
  FieldList,
  FieldRow,
  IconButton,
  ListHead,
  Menu,
  MenuItems,
  RowButton,
  Section as FoldedSection,
  shared,
  TextInput,
  useDraft,
} from "../../ui";
import { size, space } from "../../ui/tokens.stylex";
import {
  BOOLEAN,
  choiceType,
  COLOR,
  COLOR_ALPHA,
  FormField,
  integerType,
  maskType,
  NameField,
  numberType,
  PairField,
  PIXELS,
  SIDES,
  TEXT,
} from "./forms";
import { freeName } from "./model";
import { pictures, Swatch } from "./palette";
import { oneTile, TilesPicture } from "./pictures";
import { ShapeEditor } from "./shapeEditor";
import {
  tileChange,
  unless,
  withEntry,
  type ShapePart,
  type TilesetEditing,
  type TilesetMode,
} from "./tilesetModel";

const words = t.tilemap;
const IMAGE = { kind: "asset", asset: "texture", default: "" } as const;
const SIZES = integerType(1, 4096);
const MATCHES = Object.keys(words.matches);
const MATCH_TITLES = new Map(
  Object.entries(words.matches).map(([match, title]) => [match, { en: title, "zh-CN": title }]),
);

const styles = stylex.create({
  list: { paddingInline: space.s },
  row: { display: "flex", flexWrap: "wrap", gap: space.xs },
  frame: { display: "flex", alignItems: "flex-start", gap: space.m, paddingBlock: space.s },
  patternRow: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minHeight: size.row,
    paddingInlineStart: space.l,
  },
});

function RemoveButton({ label, onClick }: { readonly label: string; onClick(): void }) {
  return <IconButton small icon="close" label={label} onClick={onClick} />;
}

function Section({
  title,
  actions,
  children,
}: {
  readonly title: string;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <FoldedSection title={title} open={open} actions={actions} onToggle={setOpen}>
      <FieldList>{children}</FieldList>
    </FoldedSection>
  );
}

/** Gives something another name: an empty or used one changes nothing. */
function rename(
  editor: EditorService,
  { field }: TilesetEditing,
  name: string,
  taken: object,
  change: (name: string) => TileSetDef,
  onRenamed?: (name: string) => void,
) {
  const binding = field(words.name, name, (next) => change(next as string));
  return {
    ...binding,
    set(next: JsonValue) {
      const to = String(next).trim();
      if (to === "" || to === name) return;
      if (to in taken) return editor.report(new UserError(words.nameTaken, to));
      binding.set(to);
      onRenamed?.(to);
    },
  };
}

export function SourceFields({
  editing,
  source,
  onRemoved,
}: {
  readonly editing: TilesetEditing;
  readonly source: number;
  onRemoved(): void;
}) {
  const { def, field, write, tileset } = editing;
  const own = def.sources[source];
  const image = useImageSize(own?.texture ?? "");
  if (!own) return null;
  const { width, height } = tileset.grid;
  const change = (value: Partial<typeof own>): TileSetDef => ({
    ...def,
    sources: { ...def.sources, [source]: { ...own, ...value } },
  });
  const pair = (
    key: "tileSize" | "margin" | "spacing",
    value: readonly [number, number],
    look: { readonly axes?: readonly [string, string]; readonly type?: typeof SIZES } = {},
  ) => (
    <PairField
      type={integerType(0, 4096)}
      label={words[key]}
      unit="px"
      {...look}
      fieldOf={(label, i) =>
        field(label, value[i], (v) => change({ [key]: value.with(i, v as number) as never }))
      }
    />
  );
  const [tileWidth, tileHeight] = own.tileSize ?? [width, height];
  const [marginX, marginY] = own.margin ?? [0, 0];
  const [spaceX, spaceY] = own.spacing ?? [0, 0];
  const fitting = image && {
    columns: Math.max(1, Math.floor((image.width - marginX + spaceX) / (tileWidth + spaceX))),
    rows: Math.max(1, Math.floor((image.height - marginY + spaceY) / (tileHeight + spaceY))),
  };
  const fits = !fitting || (fitting.columns === own.columns && fitting.rows === own.rows);
  const isOnly = Object.keys(def.sources).length === 1;
  return (
    <Section
      title={words.atlas}
      actions={
        !isOnly && (
          <RemoveButton
            label={words.remove}
            onClick={() =>
              void write(withSources(def, withEntry(def.sources, String(source), undefined))).then(
                (done) => done && onRemoved(),
              )
            }
          />
        )
      }
    >
      <NameField field={field(words.name, own.name ?? "", (v) => change({ name: v as string }))} />
      <FormField
        type={IMAGE}
        field={field(words.image, own.texture ?? "", (v) => change({ texture: v as string }))}
      />
      {own.texture !== undefined && (
        <FormField
          type={IMAGE}
          field={field(words.normal, own.normal ?? "", (v) => change({ normal: v as string }))}
        />
      )}
      {pair("tileSize", [tileWidth, tileHeight], { axes: SIDES, type: SIZES })}
      {pair("margin", [marginX, marginY])}
      {pair("spacing", [spaceX, spaceY])}
      <FormField
        type={integerType(1, 256)}
        field={field(words.columns, own.columns, (v) =>
          withSourceSize(def, source, v as number, own.rows),
        )}
      />
      <FormField
        type={integerType(1, 256)}
        field={field(words.rows, own.rows, (v) =>
          withSourceSize(def, source, own.columns, v as number),
        )}
      />
      {!fits && (
        <Button
          onClick={() => void write(withSourceSize(def, source, fitting.columns, fitting.rows))}
        >
          {words.fitImage(fitting.columns, fitting.rows)}
        </Button>
      )}
    </Section>
  );
}

/** The settings of what is being given to tiles. */
export function ModeFields({
  editing,
  mode,
  onMode,
}: {
  readonly editing: TilesetEditing;
  readonly mode: Exclude<TilesetMode, { kind: "select" }>;
  onMode(mode: TilesetMode): void;
}) {
  const editor = useEditor();
  const { def, field, write } = editing;
  const select = () => onMode({ kind: "select" });

  if (mode.kind === "terrain") {
    const { set, terrain } = mode;
    const own = def.terrains?.[set];
    const color = own?.terrains[terrain]?.color ?? "#7f849c";
    if (!own) return null;
    const changeSet = (value: Partial<typeof own>): TileSetDef => ({
      ...def,
      terrains: { ...def.terrains, [set]: { ...own, ...value } },
    });
    return (
      <>
        <Section
          title={words.terrain}
          actions={
            <RemoveButton
              label={words.remove}
              onClick={() => {
                select();
                void write(withTerrainRenamed(def, set, terrain, undefined));
              }}
            />
          }
        >
          <NameField
            field={rename(
              editor,
              editing,
              terrain,
              own.terrains,
              (to) => withTerrainRenamed(def, set, terrain, to),
              (to) => onMode({ ...mode, terrain: to }),
            )}
          />
          <FormField
            type={COLOR}
            field={field(words.color, color, (v) =>
              changeSet({
                terrains: { ...own.terrains, [terrain]: { color: v as string } },
              }),
            )}
          />
        </Section>
        <Section
          title={words.terrainSet}
          actions={
            <RemoveButton
              label={words.remove}
              onClick={() => {
                select();
                void write(withTerrainSetRenamed(def, set, undefined));
              }}
            />
          }
        >
          <NameField
            field={rename(
              editor,
              editing,
              set,
              def.terrains ?? {},
              (to) => withTerrainSetRenamed(def, set, to),
              (to) => onMode({ ...mode, set: to }),
            )}
          />
          <FormField
            type={choiceType(MATCHES)}
            field={{
              ...field(words.match, own.match, (v) => changeSet({ match: v as typeof own.match })),
              titles: MATCH_TITLES,
            }}
          />
        </Section>
      </>
    );
  }

  const { kind, name } = mode;
  const part: TileSetPart = kind;
  // "blocked" belongs to every tile set.
  if (kind === "areas" && !(name in (def.areas ?? {}))) return null;
  const record = (def[part] ?? {}) as Readonly<Record<string, unknown>>;
  const own = record[name] as Readonly<Record<string, JsonValue>>;
  const setting = (
    label: string,
    key: string,
    fallback: JsonValue,
    toFile = (v: JsonValue): JsonValue | undefined => v,
  ) =>
    field(label, own[key] ?? fallback, (v) => ({
      ...def,
      [part]: { ...record, [name]: withEntry(own, key, toFile(v)) },
    }));
  /** A field of the component that tiles get, whose default counts while the file says nothing. */
  const ofComponent = (component: string, name: string, key = name) => {
    const { fields, labels } = editor.registry.get(component) ?? {};
    const type = fields?.get(name);
    if (!type) return null;
    const label = fieldName(editor.registry, component, name);
    return (
      <FormField
        type={type}
        field={{
          ...setting(label, key, type.default, (v) => unless(v, type.default)),
          titles: labels?.get(name)?.enumTitles,
        }}
      />
    );
  };
  const groups = maskType(editor, "navigation");
  const velocity = (own.velocity as readonly [number, number] | undefined) ?? [0, 0];
  return (
    <Section
      title={words.parts[part]}
      actions={
        <RemoveButton
          label={words.remove}
          onClick={() => {
            select();
            void write(withPartRenamed(def, part, name, undefined));
          }}
        />
      }
    >
      <NameField
        field={rename(
          editor,
          editing,
          name,
          record,
          (to) => withPartRenamed(def, part, name, to),
          (to) => onMode({ ...mode, name: to }),
        )}
      />
      {kind === "collision" && (
        <>
          {ofComponent("Collider2D", "layer")}
          {ofComponent("Collider2D", "mask")}
          {ofComponent("Collider2D", "friction")}
          {ofComponent("Collider2D", "restitution")}
          {ofComponent("Collider2D", "isSensor", "sensor")}
          <PairField
            type={PIXELS}
            label={words.velocity}
            unit="px/s"
            fieldOf={(label, i) =>
              field(label, velocity[i], (v) => {
                const next = velocity.with(i, v as number);
                const value = next.some((n) => n !== 0) ? next : undefined;
                return {
                  ...def,
                  collision: {
                    ...def.collision,
                    [name]: withEntry(own, "velocity", value as never),
                  },
                };
              })
            }
          />
        </>
      )}
      {kind === "occlusion" && (
        <>
          {ofComponent("LightOccluder2D", "mask")}
          {ofComponent("LightOccluder2D", "cull")}
        </>
      )}
      {kind === "areas" && (
        <>
          <FormField type={integerType(1, MAX_AREAS - 1)} field={setting(words.area, "area", 1)} />
          <FormField
            type={numberType(1, 1000, 0.5)}
            field={setting(words.cost, "cost", 1, (v) => unless(v, 1))}
          />
          <FormField
            type={groups}
            field={setting(words.layers, "layers", groups.default, (v) =>
              unless(v, groups.default),
            )}
          />
        </>
      )}
      {mode.kind === "data" && (
        <>
          <DataField
            label={words.painted}
            editing={editing}
            name={name}
            value={mode.value}
            onValue={(value) => onMode({ ...mode, value })}
          />
          <DataField
            label={words.default}
            editing={editing}
            name={name}
            value={def.data?.[name] ?? 0}
          />
        </>
      )}
    </Section>
  );
}

const dataType = (value: unknown) =>
  typeof value === "boolean"
    ? BOOLEAN
    : typeof value === "string"
      ? TEXT
      : numberType(-1e9, 1e9, 1);

/** A value of a data layer: the default in the file, or without `onValue` changing what is painted. */
function DataField({
  label,
  editing: { def, field },
  name,
  value,
  onValue,
}: {
  readonly label: string;
  readonly editing: TilesetEditing;
  readonly name: string;
  readonly value: string | number | boolean;
  onValue?(value: string | number | boolean): void;
}) {
  const binding = field(label, value, (v) => ({
    ...def,
    data: { ...def.data, [name]: v as number },
  }));
  return (
    <FormField
      type={dataType(value)}
      field={
        onValue
          ? {
              ...binding,
              set: (v) => onValue(v as number),
              drag: () => ({
                update: (v) => onValue(v as number),
                commit() {},
                bail: () => onValue(value),
              }),
            }
          : binding
      }
    />
  );
}

/** The properties of the chosen tiles; with several, what they have in common. */
export function TileFields({
  editing,
  tiles,
  onTiles,
}: {
  readonly editing: TilesetEditing;
  readonly tiles: readonly TileRef[];
  onTiles(tiles: readonly TileRef[]): void;
}) {
  const editor = useEditor();
  const { def, field, write, tileset } = editing;
  const defs = tiles.map((ref) => tileDefOf(def, ref));
  const [first] = defs;
  const [ref] = tiles;
  if (!first || !ref) return null;
  const isOne = tiles.length === 1;
  const isBase = !ref.alternative;
  /** Undefined if the tiles differ. */
  const common = <T extends JsonValue>(read: (tile: (typeof defs)[number]) => T): T | undefined => {
    const value = read(first);
    return defs.every((d) => JSON.stringify(read(d)) === JSON.stringify(value)) ? value : undefined;
  };
  const setting = <T extends JsonValue>(
    label: string,
    read: (tile: (typeof defs)[number]) => T,
    change: (value: T, tile: (typeof defs)[number]) => Readonly<Record<string, unknown>>,
  ) =>
    field(label, common(read), (v) =>
      withTiles(def, tiles, (tile) => tileChange(change(v as T, tile))),
    );
  const number = (
    label: string,
    key: "zIndex" | "ySortOffset" | "weight",
    fallback: number,
    type = PIXELS,
  ) => (
    <FormField
      type={type}
      field={setting(
        label,
        (d) => d[key] ?? fallback,
        (v) => ({ [key]: unless(v, fallback) }),
      )}
    />
  );
  const areas = [words.none, "blocked", ...Object.keys(def.areas ?? {})];
  const alternatives = Object.keys(tileDefOf(def, { ...ref, alternative: 0 }).alternatives ?? {});
  return (
    <>
      {isOne && (
        <Section
          title={words.alternatives}
          actions={
            <>
              {!isBase && (
                <RemoveButton
                  label={words.remove}
                  onClick={() => {
                    onTiles([{ ...ref, alternative: 0 }]);
                    void write(withoutAlternative(def, ref));
                  }}
                />
              )}
              <IconButton
                small
                icon="plus"
                label={words.add}
                onClick={() => {
                  const added = withAlternative(def, ref);
                  if (!added) return editor.report(new UserError(words.noMoreAlternatives));
                  void write(added.def).then(
                    (done) => done && onTiles([{ ...ref, alternative: added.alternative }]),
                  );
                }}
              />
            </>
          }
        >
          <div {...stylex.props(styles.row)} role="group" aria-label={words.alternatives}>
            {["0", ...alternatives].map((id) => (
              <RowButton
                key={id}
                label={id}
                selected={(ref.alternative ?? 0) === Number(id)}
                style={pictures.choice}
                onPress={() => onTiles([{ ...ref, alternative: Number(id) }])}
              >
                <TilesPicture
                  tileset={tileset}
                  pattern={oneTile(ref.source, ref.column, ref.row, Number(id))}
                  size={32}
                />
              </RowButton>
            ))}
          </div>
          {!isBase &&
            (["flipX", "flipY", "transpose"] as const).map((key) => (
              <FormField
                key={key}
                type={BOOLEAN}
                field={setting(
                  words[key],
                  (d) => d[key] ?? false,
                  (v) => ({ [key]: unless(v, false) }),
                )}
              />
            ))}
        </Section>
      )}
      <Section title={words.look}>
        <FormField
          type={COLOR_ALPHA}
          field={setting(
            words.tint,
            (d) => (d.tint ?? "#ffffffff").padEnd(9, "f"),
            (v) => ({ tint: unless(v, "#ffffffff") }),
          )}
        />
        <PairField
          type={PIXELS}
          label={words.offset}
          unit="px"
          fieldOf={(label, i) =>
            setting(
              label,
              (d) => d.offset?.[i] ?? 0,
              (v, { offset: old = [0, 0] }) => {
                const next = old.with(i, v);
                return { offset: next.some((n) => n !== 0) ? next : undefined };
              },
            )
          }
        />
        {number(words.zIndex, "zIndex", 0, integerType(-32768, 32767) as never)}
        {number(words.ySortOffset, "ySortOffset", 0)}
        {number(words.weight, "weight", 1, numberType(0, 1000, 0.1) as never)}
        {isOne && isBase && <SizeAndAnimation editing={editing} tile={ref} />}
      </Section>
      {(["collision", "occlusion"] as const).flatMap((part) =>
        Object.keys(def[part] ?? {}).map((name) => (
          <Shapes key={`${part}/${name}`} editing={editing} tiles={tiles} part={part} name={name} />
        )),
      )}
      <Section title={words.other}>
        <FormField
          type={choiceType(areas)}
          field={setting(
            words.parts.areas,
            (d) => d.area ?? words.none,
            (v) => ({ area: unless(v, words.none) }),
          )}
        />
        {Object.entries(def.data ?? {}).map(([name, fallback]) => (
          <FormField
            key={name}
            type={dataType(fallback)}
            field={setting<JsonValue>(
              name,
              (d) => d.data?.[name] ?? fallback,
              (v, d) => ({
                data: withEntry(
                  d.data as Record<string, JsonValue>,
                  name,
                  unless<JsonValue>(v, fallback),
                ),
              }),
            )}
          />
        ))}
      </Section>
    </>
  );
}

function SizeAndAnimation({
  editing,
  tile,
}: {
  readonly editing: TilesetEditing;
  readonly tile: TileRef;
}) {
  const { def, field, write } = editing;
  const own = tileDefOf(def, tile);
  const size = own.size ?? [1, 1];
  const frames = own.animation?.frames ?? [];
  const { columns = 1, rows = 1 } = def.sources[tile.source] ?? {};
  const change = (value: Readonly<Record<string, unknown>>) =>
    withTiles(def, [tile], () => tileChange(value));
  const withFrames = (next: typeof frames) =>
    change({ animation: next.length > 0 ? { ...own.animation, frames: next } : undefined });
  const last = frames.at(-1)?.tile;
  const next = last ? ([Math.min(last[0] + size[0], columns - size[0]), last[1]] as const) : null;
  return (
    <>
      {([0, 1] as const).map((i) => (
        <FormField
          key={i}
          type={integerType(1, i === 0 ? columns - tile.column : rows - tile.row)}
          field={field([words.columns, words.rows][i] as string, size[i], (v) => {
            const to = size.with(i, v as number);
            return change({ size: to.some((n) => n !== 1) ? to : undefined });
          })}
        />
      ))}
      <FieldRow>
        <FieldLabel>{words.animation}</FieldLabel>
        <Button
          onClick={() =>
            void write(
              withFrames([
                ...frames,
                { tile: next ?? [tile.column, tile.row], seconds: frames.at(-1)?.seconds ?? 0.1 },
              ]),
            )
          }
        >
          {words.addFrame}
        </Button>
      </FieldRow>
      {frames.map((frame, i) => {
        const set = (value: Partial<typeof frame>) =>
          withFrames(frames.with(i, { ...frame, ...value }));
        return (
          <div {...stylex.props(styles.frame)} key={i}>
            <TilesPicture
              tileset={editing.tileset}
              pattern={oneTile(tile.source, frame.tile[0], frame.tile[1])}
              size={24}
            />
            <div {...stylex.props(shared.grow)}>
              <FieldList>
                <FormField
                  type={integerType(0, columns - 1)}
                  field={field(words.column, frame.tile[0], (v) =>
                    set({ tile: [v as number, frame.tile[1]] }),
                  )}
                />
                <FormField
                  type={integerType(0, rows - 1)}
                  field={field(words.row, frame.tile[1], (v) =>
                    set({ tile: [frame.tile[0], v as number] }),
                  )}
                />
                <FormField
                  type={numberType(0.01, 60, 0.01)}
                  field={{
                    ...field(words.duration, frame.seconds, (v) => set({ seconds: v as number })),
                    unit: "s",
                  }}
                />
              </FieldList>
            </div>
            <RemoveButton
              label={words.remove}
              onClick={() => void write(withFrames(frames.toSpliced(i, 1)))}
            />
          </div>
        );
      })}
      {frames.length > 0 && (
        <FormField
          type={BOOLEAN}
          field={field(words.randomPhase, own.animation?.phase === "random", (v) =>
            change({ animation: { frames, ...(v === true && { phase: "random" }) } }),
          )}
        />
      )}
    </>
  );
}

/** One layer of shapes: nothing, the whole cell, or drawn. */
function Shapes({
  editing,
  tiles,
  part,
  name,
}: {
  readonly editing: TilesetEditing;
  readonly tiles: readonly TileRef[];
  readonly part: ShapePart;
  readonly name: string;
}) {
  const editor = useEditor();
  const { def, field, write, tileset } = editing;
  const [active, setActive] = useState(0);
  const values = tiles.map((ref) => tileDefOf(def, ref)[part]?.[name]);
  const value = values[0];
  const kindOf = (v: typeof value) => (v === undefined ? "none" : v === true ? "full" : "drawn");
  const kind = values.every((v) => kindOf(v) === kindOf(value)) ? kindOf(value) : undefined;
  const set = (next: unknown): TileSetDef =>
    withTiles(def, tiles, (tile) =>
      tileChange({ [part]: withEntry(tile[part] as never, name, next as never) }),
    );
  const outline = [...tileset.grid.outline];
  // Occlusion has bare polygons; here both are objects.
  const shapes: readonly CollisionShapeDef[] = Array.isArray(value)
    ? (value as readonly (CollisionShapeDef | readonly number[])[]).map((s) =>
        "polygon" in s ? s : { polygon: s },
      )
    : [];
  const toFile = (next: readonly { readonly polygon: readonly number[] }[]) =>
    next.length === 0 ? undefined : part === "collision" ? next : next.map((s) => s.polygon);
  const choices: Readonly<Record<string, string>> = {
    [words.none]: "none",
    [words.fullCell]: "full",
    [words.drawn]: "drawn",
  };
  const label = Object.keys(choices).find((key) => choices[key] === kind);
  const shape = shapes[active];
  const change = (value: Partial<CollisionShapeDef>) =>
    set(shapes.map((s, i) => (i === active ? { ...s, ...value } : s)));
  const [tile] = tiles;
  return (
    <Section
      title={`${words.parts[part]}: ${name}`}
      actions={
        tiles.length === 1 &&
        shapes.length > 0 && (
          <>
            {shape && (
              <RemoveButton
                label={words.removeShape}
                onClick={() => {
                  setActive(0);
                  void write(set(toFile(shapes.toSpliced(active, 1))));
                }}
              />
            )}
            <IconButton
              small
              icon="plus"
              label={words.addShape}
              onClick={() => {
                setActive(shapes.length);
                void write(set(toFile([...shapes, { polygon: outline }])));
              }}
            />
          </>
        )
      }
    >
      <FormField
        type={choiceType(Object.keys(choices))}
        field={field(words.shape, label, (v) => {
          const to = choices[v as string];
          if (to === "drawn")
            return set(toFile(shapes.length > 0 ? shapes : [{ polygon: outline }]));
          return set(to === "full" ? true : undefined);
        })}
      />
      {tile && tiles.length === 1 && shapes.length > 0 && (
        <ShapeEditor
          tileset={tileset}
          cell={packCell(tile)}
          shapes={shapes}
          active={active}
          onActive={setActive}
          drag={() => {
            const drag = field(words.shape, undefined, (next) => set(next)).drag();
            return { ...drag, update: (next) => drag.update(toFile(next) as unknown as JsonValue) };
          }}
        />
      )}
      {part === "collision" && shape && tiles.length === 1 && (
        <>
          <FormField
            type={BOOLEAN}
            field={field(
              fieldName(editor.registry, "Collider2D", "oneWay"),
              shape.oneWay ?? false,
              (v) => change({ oneWay: v === true, ...(v === false && { oneWayMargin: 0 }) }),
            )}
          />
          {shape.oneWay && (
            <FormField
              type={numberType(0, 256, 1)}
              field={{
                ...field(
                  fieldName(editor.registry, "Collider2D", "oneWayMargin"),
                  shape.oneWayMargin ?? 0,
                  (v) => change({ oneWayMargin: v as number }),
                ),
                unit: "px",
              }}
            />
          )}
        </>
      )}
    </Section>
  );
}

const DEFAULTS = { collision: {}, occlusion: {}, data: 0 } as const;
const DATA_DEFAULTS = { number: 0, text: "", boolean: false } as const;

/** Everything tiles can be given. The chosen one is what a press on the atlas gives. */
export function ModeList({
  editing,
  mode,
  onMode,
}: {
  readonly editing: TilesetEditing;
  readonly mode: TilesetMode;
  onMode(mode: TilesetMode): void;
}) {
  const { def, write } = editing;
  const add = (next: TileSetDef, to: TilesetMode) =>
    void write(next).then((done) => done && onMode(to));
  const addPart = (part: TileSetPart, base: string, value?: string | number | boolean) => {
    const record = (def[part] ?? {}) as Readonly<Record<string, unknown>>;
    const name = freeName(base, (n) => n in record || n === "blocked");
    const used = new Set(Object.values(def.areas ?? {}).map(({ area }) => area));
    const area = Array.from({ length: MAX_AREAS - 2 }, (_, i) => i + 2).find((n) => !used.has(n));
    const entry = part === "areas" ? { area } : (value ?? DEFAULTS[part]);
    const next = { ...def, [part]: { ...record, [name]: entry } };
    add(next, part === "data" ? { kind: part, name, value: value ?? 0 } : { kind: part, name });
  };
  const addTerrain = (set: string) => {
    const own = def.terrains?.[set] ?? { match: "sides" as const, terrains: {} };
    const terrain = freeName("terrain", (n) => n in own.terrains);
    const color = COLORS[Object.keys(own.terrains).length % COLORS.length] as string;
    const terrains = {
      ...def.terrains,
      [set]: { ...own, terrains: { ...own.terrains, [terrain]: { color } } },
    };
    add({ ...def, terrains }, { kind: "terrain", set, terrain });
  };
  const row = (to: TilesetMode, label: string, color?: string) => (
    <RowButton key={label} selected={sameMode(mode, to)} onPress={() => onMode(to)}>
      {color !== undefined && <Swatch color={color} />}
      <span {...stylex.props(shared.ellipsis)}>{label}</span>
    </RowButton>
  );
  const group = (title: string, onAdd: () => void, rows?: ReactNode) => (
    <div key={title}>
      <ListHead
        title={title}
        actions={<IconButton small icon="plus" label={`${words.add}: ${title}`} onClick={onAdd} />}
      />
      {rows}
    </div>
  );
  const { parts } = words;
  return (
    <div role="group" aria-label={words.edit} {...stylex.props(styles.list)}>
      {row({ kind: "select" }, words.tileProperties)}
      {(["collision", "occlusion"] as const).map((kind) =>
        group(
          parts[kind],
          () => addPart(kind, kind === "collision" ? "solid" : "shadow"),
          Object.keys(def[kind] ?? {}).map((name) => row({ kind, name }, name)),
        ),
      )}
      {group(
        parts.areas,
        () => addPart("areas", "area"),
        ["blocked", ...Object.keys(def.areas ?? {})].map((name) =>
          row({ kind: "areas", name }, name),
        ),
      )}
      {Object.entries(def.terrains ?? {}).map(([set, { terrains }]) =>
        group(
          `${words.terrain}: ${set}`,
          () => addTerrain(set),
          Object.entries(terrains).map(([terrain, { color = "#7f849c" }]) =>
            row({ kind: "terrain", set, terrain }, terrain, color),
          ),
        ),
      )}
      {group(words.terrainSet, () =>
        addTerrain(freeName("terrains", (n) => n in (def.terrains ?? {}))),
      )}
      <ListHead
        title={parts.data}
        actions={
          <Menu trigger={<IconButton small icon="plus" label={`${words.add}: ${parts.data}`} />}>
            <MenuItems
              items={(["number", "text", "boolean"] as const).map((type) => ({
                id: type,
                title: words.types[type],
                run: () => addPart("data", "data", DATA_DEFAULTS[type]),
              }))}
            />
          </Menu>
        }
      />
      {Object.entries(def.data ?? {}).map(([name, value]) =>
        row({ kind: "data", name, value }, name),
      )}
      <PatternList editing={editing} />
    </div>
  );
}

const COLORS = ["#a6e3a1", "#89b4fa", "#f9e2af", "#cba6f7", "#f38ba8", "#94e2d5"];

function sameMode(a: TilesetMode, b: TilesetMode): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "terrain" && b.kind === "terrain")
    return a.set === b.set && a.terrain === b.terrain;
  return !("name" in a && "name" in b) || a.name === b.name;
}

function PatternList({ editing }: { readonly editing: TilesetEditing }) {
  const patterns = editing.def.patterns ?? {};
  const names = Object.keys(patterns);
  if (names.length === 0) return null;
  return (
    <>
      <ListHead title={words.tabs.patterns} />
      {names.map((name) => (
        <PatternRow key={name} editing={editing} patterns={patterns} name={name} />
      ))}
    </>
  );
}

function PatternRow({
  editing,
  patterns,
  name,
}: {
  readonly editing: TilesetEditing;
  readonly patterns: NonNullable<TileSetDef["patterns"]>;
  readonly name: string;
}) {
  const editor = useEditor();
  const { def, write, tileset } = editing;
  const binding = rename(editor, editing, name, patterns, (to) => ({
    ...def,
    patterns: Object.fromEntries(
      Object.entries(patterns).map(([n, p]) => [n === name ? to : n, p]),
    ),
  }));
  const { input } = useDraft(name, binding.set);
  return (
    <div {...stylex.props(styles.patternRow)}>
      <TilesPicture
        tileset={tileset}
        pattern={readPattern(patterns[name] as { rows: string[] })}
        size={24}
      />
      <TextInput {...input} label={words.name} />
      <RemoveButton
        label={`${words.remove}: ${name}`}
        onClick={() => void write({ ...def, patterns: withEntry(patterns, name, undefined) })}
      />
    </div>
  );
}
