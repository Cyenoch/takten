import * as stylex from "@stylexjs/stylex";

import { t, useStore } from "../../client/api";
import { Button, Icon, IconButton, ListHead, TextInput, useDraft } from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import type { KeptRows } from "./keptRows";
import { NumberInput, Problem, TilePicture, type Part } from "./parts";
import {
  openSides,
  pathOf,
  problemOfConstraint,
  refOf,
  SIDES,
  tilesIn,
  type Constraint,
  type Side,
} from "./rulesModel";

const words = t.wfc;
/** Around a picture of 32 pixels for counts; paths fit their four side bars inside 44x44. */
const TILE = 40;
const PATH_BOX = 44;
const PATH_TILE = 32;
const PATH_PICTURE = 24;

const styles = stylex.create({
  list: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: space.m },
  constraint: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.l,
    padding: size.inset,
    borderRadius: radius.control,
    backgroundColor: color.field,
  },
  kind: { width: 36, color: color.muted },
  name: { width: 150 },
  limit: { display: "flex", alignItems: "center", gap: space.s },
  tiles: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.m },
  tile: {
    position: "relative",
    width: TILE,
    height: TILE,
    paddingInline: 0,
    opacity: { default: 0.55, ":hover": 0.85 },
  },
  pathTile: { width: PATH_TILE, height: PATH_TILE },
  // A gap between the picture and the line, so that it stands out on tiles of any colour.
  used: { opacity: 1, boxShadow: `inset 0 0 0 2px ${color.accent}` },
  check: {
    position: "absolute",
    right: -3,
    bottom: -3,
    display: "grid",
    placeItems: "center",
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: color.accent,
    color: color.onAccent,
    pointerEvents: "none",
  },
  pathCheck: { right: 0, bottom: 0, width: 12, height: 12, borderRadius: 6 },
  sides: {
    position: "relative",
    display: "grid",
    placeItems: "center",
    width: PATH_BOX,
    height: PATH_BOX,
  },
  // Larger transparent click area around the slimmer drawn bar.
  side: {
    position: "absolute",
    paddingInline: 0,
    borderRadius: 2,
    backgroundColor: {
      default: "transparent",
      ":hover": "transparent",
      ":active": "transparent",
    },
  },
  above: { top: -3, left: 12, width: 20, height: 10 },
  right: { right: -3, top: 12, width: 10, height: 20 },
  below: { bottom: -3, left: 12, width: 20, height: 10 },
  left: { left: -3, top: 12, width: 10, height: 20 },
  bar: {
    borderRadius: 2,
    backgroundColor: {
      default: color.pressed,
      [stylex.when.ancestor(":hover")]: color.muted,
    },
  },
  barHorizontal: { width: 16, height: 3 },
  barVertical: { width: 3, height: 16 },
  barOpen: {
    backgroundColor: color.accent,
    filter: { default: "none", [stylex.when.ancestor(":hover")]: "brightness(1.15)" },
  },
  buttons: { display: "flex", gap: space.m },
});

/** What must hold for the whole map. */
export function Constraints({
  file,
  def,
  tileset,
  kept,
}: Pick<Part, "def" | "tileset"> & { readonly file: string; readonly kept: KeptRows }) {
  useStore(kept.store, (s) => s);
  const rows = kept.rows(file);
  return (
    <section>
      <ListHead title={words.constraints} />
      <div {...stylex.props(styles.list)}>
        {rows.map(({ row }, i) => (
          <OneConstraint
            key={i}
            def={def}
            tileset={tileset}
            constraint={row}
            onChange={(next) => kept.change(file, i, next)}
          />
        ))}
        <div {...stylex.props(styles.buttons)}>
          <Button icon="plus" onClick={() => kept.change(file, rows.length, { count: [] })}>
            {words.addCount}
          </Button>
          <Button icon="plus" onClick={() => kept.change(file, rows.length, { path: [] })}>
            {words.addPath}
          </Button>
        </div>
      </div>
    </section>
  );
}

function OneConstraint({
  def,
  tileset,
  constraint,
  onChange,
}: Pick<Part, "def" | "tileset"> & {
  readonly constraint: Constraint;
  /** Null removes it. */
  onChange(next: Constraint | null): void;
}) {
  const { name: _, ...unnamed } = constraint;
  const { input } = useDraft(constraint.name ?? "", (name) =>
    onChange(name.trim() === "" ? unnamed : { ...constraint, name: name.trim() }),
  );
  const isCount = "count" in constraint;
  const problem = problemOfConstraint(constraint);
  const limit = (key: "min" | "max") => {
    if (!isCount) return null;
    const { [key]: value, ...others } = constraint;
    return (
      <span {...stylex.props(styles.limit)}>
        {words[key]}
        <NumberInput
          label={words[key]}
          value={value ?? null}
          least={0}
          whole
          invalid={problem === "limits"}
          placeholder={words.unlimited}
          onChange={(next) => onChange(next === null ? others : { ...constraint, [key]: next })}
        />
      </span>
    );
  };
  return (
    <div {...stylex.props(styles.constraint)} role="group" aria-label={constraint.name}>
      <span {...stylex.props(styles.kind)}>{isCount ? words.count : words.path}</span>
      <TextInput {...input} label={words.name} placeholder={words.name} style={styles.name} />
      {limit("min")}
      {limit("max")}
      {problem === "limits" && <Problem>{words.limits}</Problem>}
      <TilesOf def={def} tileset={tileset} constraint={constraint} onChange={onChange} />
      {problem === "noTiles" && <Problem>{words.noTiles}</Problem>}
      <IconButton icon="close" label={words.removeConstraint} onClick={() => onChange(null)} />
    </div>
  );
}

/** The tiles it is about. Those of a path have a bar on each side, which is lit where the way goes on. */
function TilesOf({
  def,
  tileset,
  constraint,
  onChange,
}: Pick<Part, "def" | "tileset"> & {
  readonly constraint: Constraint;
  onChange(next: Constraint): void;
}) {
  const isCount = "count" in constraint;
  const used: ReadonlyMap<string, readonly Side[]> = isCount
    ? new Map(constraint.count.map((ref) => [ref, SIDES]))
    : openSides(constraint.path);
  const set = (next: ReadonlyMap<string, readonly Side[]>) =>
    onChange(
      isCount ? { ...constraint, count: [...next.keys()] } : { ...constraint, path: pathOf(next) },
    );
  return (
    <div {...stylex.props(styles.tiles)}>
      {tilesIn(def, tileset).map((tile) => {
        const ref = used.has(tile) ? tile : refOf(def, tile);
        const sides = used.get(ref);
        const others = new Map([...used].filter(([other]) => other !== ref));
        const picture = (
          <Button
            look="quiet"
            pressed={sides !== undefined}
            aria-label={words.uses(ref)}
            style={[styles.tile, !isCount && styles.pathTile, sides && styles.used]}
            onClick={() => set(sides ? others : new Map(used).set(ref, SIDES))}
          >
            <TilePicture tileset={tileset} tile={tile} {...(!isCount && { side: PATH_PICTURE })} />
            {isCount && sides && (
              <span {...stylex.props(styles.check)}>
                <Icon name="check" size={12} />
              </span>
            )}
          </Button>
        );
        if (isCount) return <span key={tile}>{picture}</span>;
        return (
          <span key={tile} {...stylex.props(styles.sides)}>
            {picture}
            {sides && (
              <span {...stylex.props(styles.check, styles.pathCheck)}>
                <Icon name="check" size={9} />
              </span>
            )}
            {sides &&
              SIDES.map((side) => {
                const isOpen = sides.includes(side);
                const horizontal = side === "above" || side === "below";
                return (
                  <Button
                    key={side}
                    look="quiet"
                    aria-label={words.opens(ref, words.side[side])}
                    pressed={isOpen}
                    style={[stylex.defaultMarker(), styles.side, styles[side]]}
                    onClick={() =>
                      set(
                        new Map(used).set(
                          ref,
                          isOpen ? sides.filter((s) => s !== side) : [...sides, side],
                        ),
                      )
                    }
                  >
                    <span
                      {...stylex.props(
                        styles.bar,
                        horizontal ? styles.barHorizontal : styles.barVertical,
                        isOpen && styles.barOpen,
                      )}
                    />
                  </Button>
                );
              })}
          </span>
        );
      })}
    </div>
  );
}
