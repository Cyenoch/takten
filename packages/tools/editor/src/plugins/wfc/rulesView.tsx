import {
  compileWfc,
  SYMMETRIES,
  type TileSymmetry,
  type WfcDef,
  type WfcRules,
} from "@takten/procgen/tilemap";
import { readPattern, type TileSet } from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";
import { useCallback, useMemo, useState, type ComponentProps, type ReactNode } from "react";

import { t, useEditor, useSession, useStore } from "../../client/api";
import {
  Button,
  Checkbox,
  CheckboxRow,
  FieldLabel,
  FieldList,
  FieldNote,
  FieldRow,
  IconButton,
  ListHead,
  ScrollFade,
  Select,
  TextInput,
  useDraft,
} from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { tilesetOf } from "../tilemap/model";
import { Constraints } from "./constraints";
import type { Generator } from "./generator";
import type { KeptRows } from "./keptRows";
import { MapPicture } from "./mapPicture";
import { Neighbours } from "./neighbours";
import { NumberInput, Problem, TilePicture, type Part } from "./parts";
import { Preview } from "./preview";
import {
  cornerProblem,
  isEmptyTile,
  named,
  isNoName,
  refOf,
  SIDES,
  tidy,
  tilesIn,
  valueOf,
  withName,
  withoutSample,
  type Side,
} from "./rulesModel";
import { writeRules } from "./sample";
import { symmetriesOf } from "./symmetry";

const words = t.wfc;

const styles = stylex.create({
  frame: { height: "100%", containerType: "inline-size" },
  view: {
    display: "grid",
    gridTemplateColumns: {
      default: "300px minmax(0, 1fr)",
      "@container (min-width: 1360px)": "300px minmax(0, auto) minmax(320px, 1fr)",
    },
    gridTemplateRows: {
      default: "auto minmax(0, 1fr)",
      "@container (min-width: 1360px)": "minmax(0, 1fr)",
    },
    height: "100%",
  },
  settings: {
    gridColumn: "1",
    gridRow: "1",
    display: "flex",
    flexDirection: "column",
    gap: space.xl,
    minHeight: 0,
    padding: size.inset,
    paddingBottom: { default: 0, "@container (min-width: 1360px)": size.inset },
    overflow: "auto",
  },
  previewPane: {
    gridColumn: { default: "1", "@container (min-width: 1360px)": "3" },
    gridRow: { default: "2", "@container (min-width: 1360px)": "1" },
    minHeight: 0,
    padding: size.inset,
    overflow: "auto",
  },
  back: { alignSelf: "flex-start" },
  choiceLabel: { display: "flex", alignItems: "center", gap: space.s, minWidth: 0 },
  tilesetLink: { justifySelf: "start", paddingInline: space.m },
  content: {
    gridColumn: "2",
    gridRow: { default: "1 / -1", "@container (min-width: 1360px)": "1" },
    display: "flex",
    flexDirection: "column",
    gap: space.l,
    minHeight: 0,
    padding: size.inset,
    overflow: "auto",
  },
  problem: { padding: space.xl, color: color.error },
  samples: { display: "flex", flexWrap: "wrap", gap: space.l },
  sample: {
    position: "relative",
    padding: space.s,
    borderRadius: radius.control,
    backgroundColor: color.field,
  },
  remove: { position: "absolute", top: 0, right: 0, backgroundColor: color.raised },
  table: { borderSpacing: "0", width: "max-content" },
  head: {
    paddingInline: space.m,
    height: size.row,
    color: color.muted,
    fontWeight: "inherit",
    fontSize: size.small,
    textAlign: "start",
    whiteSpace: "nowrap",
  },
  cell: { paddingInline: space.m, paddingBlock: space.xs },
  center: { textAlign: "center" },
  middle: { display: "inline-grid", placeItems: "center", verticalAlign: "middle" },
  hinted: { display: "inline-flex", alignItems: "center", gap: space.s },
  tile: { width: 40, height: 40, paddingInline: 0 },
  forms: { display: "flex", alignItems: "center", gap: space.s },
  top: { display: "flex", flexWrap: "wrap", alignItems: "flex-start", gap: space.xl },
  name: { width: 130 },
  how: { width: 170 },
});

const BACK = { path: "M10 3.5 5.5 8l4.5 4.5" };

/** Everything in a `*.wfc.json` file that people decide. */
export const rulesView = (kept: KeptRows, generator: Generator) =>
  function RulesView({ file }: { readonly file: string }) {
    const editor = useEditor();
    const def = useSession((s) => s.data.get(file)) as unknown as WfcDef | undefined;
    useSession((s) => s.data);
    const from = useStore(generator.store, (s) => s.from);
    useStore(kept.store, (s) => s.edges);
    if (!def) return null;
    const tileset = tilesetOf(editor, editor.assetFileOf(def.tileset));
    if (!tileset) {
      return <p {...stylex.props(styles.problem)}>{words.noTileset(def.tileset)}</p>;
    }
    const write = (next: WfcDef) => void writeRules(editor, file, tidy(next));
    return (
      <div {...stylex.props(styles.frame)}>
        <div {...stylex.props(styles.view)}>
          <ScrollFade as="aside" style={styles.settings}>
            {from && (
              <Button icon={BACK} style={styles.back} onClick={() => generator.back()}>
                {words.back}
              </Button>
            )}
            <Settings def={def} tileset={tileset} write={write} />
          </ScrollFade>
          <ScrollFade style={styles.previewPane}>
            <Preview key={file} def={def} tileset={tileset} />
          </ScrollFade>
          <ScrollFade style={styles.content}>
            <Learned
              def={def}
              tileset={tileset}
              write={write}
              edges={kept.edges(file, def)}
              setEdges={(lists) => kept.changeEdges(file, def, lists)}
            />
            <Constraints key={file} file={file} def={def} tileset={tileset} kept={kept} />
          </ScrollFade>
        </div>
      </div>
    );
  };

interface LearnedPart extends Part {
  /** As ticked, which the file may not have yet. */
  readonly edges: Readonly<Record<Side, readonly string[]>>;
  setEdges(next: Readonly<Record<Side, readonly string[]>>): void;
}

/** The samples, what may be next to a tile because of them, and the tiles to look at. */
function Learned(part: LearnedPart) {
  const { def, tileset } = part;
  const tiles = tilesIn(def, tileset);
  const [chosen, setChosen] = useState<string | null>(null);
  const shown = chosen !== null && tiles.includes(chosen) ? chosen : (tiles[0] ?? null);
  const rules = compileWfc(def, tileset);
  return (
    <>
      <div {...stylex.props(styles.top)}>
        {def.model !== "terrains" && <Samples {...part} />}
        {shown !== null && <Neighbours key={shown} tileset={tileset} rules={rules} tile={shown} />}
      </div>
      <Tiles {...part} tiles={tiles} rules={rules} shown={shown} onShow={setChosen} />
    </>
  );
}

function Choice({
  label,
  hint,
  children,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly children: ReactNode;
}) {
  return (
    <FieldRow>
      <span {...stylex.props(styles.choiceLabel)}>
        <FieldLabel>{label}</FieldLabel>
        {hint !== undefined && <FieldNote icon="info" text={hint} />}
      </span>
      {children}
    </FieldRow>
  );
}

/** Something that is on or off, with what it does on demand. */
function Switch({
  hint,
  ...props
}: ComponentProps<typeof CheckboxRow> & { readonly hint: string }) {
  return (
    <span {...stylex.props(styles.hinted)}>
      <CheckboxRow {...props} />
      <FieldNote icon="info" text={hint} />
    </span>
  );
}

function Settings({ def, tileset, write }: Part) {
  const editor = useEditor();
  const sets = Object.keys(tileset.def.terrains ?? {});
  const { model, size: side = 3, periodic = false, turn = false, mirror = false } = def;
  /** What turning does to each tile is only asked once it happens. */
  const setTurns = async (change: { readonly turn?: boolean; readonly mirror?: boolean }) => {
    const next = { ...def, ...change };
    const isNew = !turn && !mirror && def.symmetric === undefined;
    if (isNew && model !== "terrains") {
      const samples = (def.samples ?? []).map(readPattern);
      write({ ...next, symmetric: named(def, await symmetriesOf(editor, tileset, samples)) });
    } else write(next);
  };
  const setModel = (to: "patterns" | "neighbours") => {
    // Only squares have a size, and only they can go on at the other side.
    const { size: _size, periodic: _periodic, ...common } = def;
    write({ ...common, model: to });
  };
  return (
    <FieldList>
      <Choice label={words.tileset}>
        <Button
          look="link"
          style={styles.tilesetLink}
          onClick={() => editor.open(editor.assetFileOf(def.tileset))}
        >
          {def.tileset.replace(/\.tileset\.json$/, "")}
        </Button>
      </Choice>
      {model === "terrains" ? (
        <Choice label={words.terrains}>
          <Select
            label={words.terrains}
            value={def.terrains ?? ""}
            items={sets.map((value) => ({ value, title: value }))}
            onChange={(terrains) => write({ ...def, terrains })}
          />
        </Choice>
      ) : (
        <Choice label={words.model} hint={words.modelHint}>
          <Select
            label={words.model}
            value={model}
            items={(["patterns", "neighbours"] as const).map((value) => ({
              value,
              title: words.models[value],
            }))}
            onChange={setModel}
          />
        </Choice>
      )}
      {model === "patterns" && (
        <Choice label={words.size} hint={words.sizeHint}>
          <Select
            label={words.size}
            value={side}
            items={[2, 3, 4, 5].map((value) => ({ value, title: words.squares(value) }))}
            onChange={(next) => write({ ...def, size: next })}
          />
        </Choice>
      )}
      <Switch
        label={words.turn}
        hint={words.turnHint}
        checked={turn}
        onChange={(on) => void setTurns({ turn: on })}
      />
      <Switch
        label={words.mirror}
        hint={words.mirrorHint}
        checked={mirror}
        onChange={(on) => void setTurns({ mirror: on })}
      />
      {model === "patterns" && (
        <Switch
          label={words.periodic}
          hint={words.periodicHint}
          checked={periodic}
          onChange={(on) => write({ ...def, periodic: on })}
        />
      )}
    </FieldList>
  );
}

function Samples({ def, tileset, write }: Part) {
  const samples = def.samples ?? [];
  return (
    <section>
      <ListHead title={words.samples} />
      <div {...stylex.props(styles.samples)}>
        {samples.map((sample, i) => (
          <div key={i} {...stylex.props(styles.sample)}>
            <Sample tileset={tileset} sample={sample} />
            {samples.length > 1 && (
              <IconButton
                small
                icon="close"
                label={words.removeSample}
                style={styles.remove}
                onClick={() => write(withoutSample(def, i))}
              />
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function Sample({
  tileset,
  sample,
}: {
  readonly tileset: TileSet;
  readonly sample: NonNullable<WfcDef["samples"]>[number];
}) {
  const pattern = useMemo(() => readPattern(sample), [sample]);
  const { width, height, cells } = pattern;
  const cellAt = useCallback(
    (x: number, y: number) => cells[y * width + x] as number,
    [cells, width],
  );
  const box = { x: 0, y: 0, width, height };
  return <MapPicture tileset={tileset} box={box} cellAt={cellAt} width={260} height={200} />;
}

const HOW = ["none", ...(Object.keys(SYMMETRIES) as TileSymmetry[])] as const;

function Tiles({
  def,
  tileset,
  write,
  tiles,
  rules,
  shown,
  onShow,
  edges,
  setEdges,
}: LearnedPart & {
  readonly tiles: readonly string[];
  readonly rules: WfcRules;
  /** The one whose neighbours are shown. */
  readonly shown: string | null;
  onShow(tile: string): void;
}) {
  const { onlyAtEdges = [] } = def;
  const corner = cornerProblem(edges);
  const turns = def.model !== "terrains" && (def.turn === true || def.mirror === true);
  /** The table of the file without this tile, under either of its words. */
  const without = <T,>(table: Readonly<Record<string, T>> = {}, tile: string) =>
    Object.fromEntries(
      Object.entries(table).filter(([ref]) => ref !== tile && ref !== refOf(def, tile)),
    );
  const heads: readonly (readonly [string, string?])[] = [
    [words.tile],
    [words.name],
    [words.weight, words.weightHint],
    ...(turns ? ([[words.symmetric, words.symmetricHint], [words.forms]] as const) : []),
  ];
  return (
    <section>
      <ListHead title={words.tiles} />
      {corner && <Problem>{words.corner(words.side[corner[0]], words.side[corner[1]])}</Problem>}
      <table {...stylex.props(styles.table)}>
        <thead>
          <tr>
            {heads.map(([head, hint]) => (
              <th key={head} {...stylex.props(styles.head)} rowSpan={2}>
                <Head title={head} hint={hint} />
              </th>
            ))}
            <th {...stylex.props(styles.head, styles.center)} colSpan={SIDES.length}>
              <Head title={words.edges} hint={words.edgesHint} />
            </th>
            <th {...stylex.props(styles.head, styles.center)} rowSpan={2}>
              <Head title={words.onlyAtEdges} hint={words.onlyAtEdgesHint} />
            </th>
          </tr>
          <tr>
            {SIDES.map((side) => (
              <th key={side} {...stylex.props(styles.head, styles.center)}>
                {words.side[side]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {tiles.map((tile) => {
            const ref = refOf(def, tile);
            const isOnly = onlyAtEdges.includes(ref) || onlyAtEdges.includes(tile);
            const elsewhere = onlyAtEdges.filter((other) => other !== ref && other !== tile);
            return (
              <tr key={tile}>
                <td {...stylex.props(styles.cell)}>
                  <Button
                    look="quiet"
                    pressed={tile === shown}
                    aria-label={words.showNeighbours(ref)}
                    title={words.showNeighbours(ref === tile ? "" : ref)}
                    style={styles.tile}
                    onClick={() => onShow(tile)}
                  >
                    <TilePicture tileset={tileset} tile={tile} />
                  </Button>
                </td>
                <td {...stylex.props(styles.cell)}>
                  <NameInput def={def} tile={tile} write={write} />
                </td>
                <td {...stylex.props(styles.cell)}>
                  <NumberInput
                    label={`${words.weight} ${ref}`}
                    value={valueOf(def, def.weights, tile) ?? null}
                    least={1e-6}
                    placeholder="1"
                    onChange={(value) =>
                      write({
                        ...def,
                        weights: {
                          ...without(def.weights, tile),
                          ...(value !== null && value !== 1 && { [ref]: value }),
                        },
                      })
                    }
                  />
                </td>
                {turns && (
                  <td {...stylex.props(styles.cell)}>
                    {!isEmptyTile(tile) && (
                      <Select
                        label={`${words.symmetric} ${ref}`}
                        value={valueOf(def, def.symmetric, tile) ?? "none"}
                        items={HOW.map((value) => ({ value, title: words.symmetries[value] }))}
                        style={styles.how}
                        onChange={(value) =>
                          write({
                            ...def,
                            symmetric: {
                              ...without(def.symmetric, tile),
                              ...(value !== "none" && { [ref]: value }),
                            },
                          })
                        }
                      />
                    )}
                  </td>
                )}
                {turns && (
                  <td {...stylex.props(styles.cell)}>
                    <span {...stylex.props(styles.forms)}>
                      {rules.tiles(tile as `${number}:${number},${number}`).map((form) => (
                        <TilePicture key={form} tileset={tileset} tile={form} side={20} />
                      ))}
                    </span>
                  </td>
                )}
                {SIDES.map((side) => {
                  const list = edges[side];
                  const others = list.filter((other) => other !== ref && other !== tile);
                  return (
                    <td key={side} {...stylex.props(styles.cell, styles.center)}>
                      <span {...stylex.props(styles.middle)}>
                        <Checkbox
                          label={`${words.edges} ${words.side[side]} ${ref}`}
                          checked={others.length < list.length}
                          onChange={(on) =>
                            setEdges({ ...edges, [side]: on ? [...others, ref] : others })
                          }
                        />
                      </span>
                    </td>
                  );
                })}
                <td {...stylex.props(styles.cell, styles.center)}>
                  <span {...stylex.props(styles.middle)}>
                    <Checkbox
                      label={`${words.onlyAtEdges} ${ref}`}
                      checked={isOnly}
                      onChange={(on) =>
                        write({ ...def, onlyAtEdges: on ? [...elsewhere, ref] : elsewhere })
                      }
                    />
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function Head({ title, hint }: { readonly title: string; readonly hint?: string | undefined }) {
  return (
    <span {...stylex.props(styles.hinted)}>
      {title}
      {hint !== undefined && <FieldNote icon="info" text={hint} />}
    </span>
  );
}

function NameInput({ def, tile, write }: Pick<Part, "def" | "write"> & { readonly tile: string }) {
  const ref = refOf(def, tile);
  const { input, text } = useDraft(ref === tile ? "" : ref, (name) => {
    if (!isNoName(def, tile, name.trim())) write(withName(def, tile, name.trim()));
  });
  const isWrong = text !== null && isNoName(def, tile, text.trim());
  return (
    <TextInput
      {...input}
      label={`${words.name} ${tile}`}
      placeholder={words.unnamed}
      invalid={isWrong}
      title={isWrong ? words.nameTaken : undefined}
      style={styles.name}
    />
  );
}
