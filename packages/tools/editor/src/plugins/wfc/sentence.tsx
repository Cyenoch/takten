import type { WfcDef } from "@takten/procgen/tilemap";
import { EMPTY, parseCell, type CellPosition, type TileSet } from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";

import { t } from "../../client/api";
import { Button } from "../../ui";
import { space } from "../../ui/tokens.stylex";
import { TilesPicture } from "../tilemap/pictures";
import { refOf } from "./rulesModel";

const styles = stylex.create({
  sentence: { margin: 0, lineHeight: "24px" },
  tile: { display: "inline-block", marginInline: space.xs, verticalAlign: "middle" },
});

/** With its flips and turns, which the picture shows. */
const TILE = /^"(\d+:\d+,\d+(?:\/\d+)?[txy]*|\.)"$/;
const CELL = /^\((-?\d+), (-?\d+)\)$/;
/** Keeps both between the words. */
const PARTS = /("[^"]*"|\(-?\d+, -?\d+\))/;

function Tile({ tileset, name, tile }: { tileset: TileSet; name?: string; tile: string }) {
  const cell = parseCell(tile);
  if (cell === EMPTY) return t.wfc.noTile;
  return (
    <span {...stylex.props(styles.tile)} role="img" aria-label={name} title={name}>
      <TilesPicture tileset={tileset} pattern={{ width: 1, height: 1, cells: [cell] }} size={20} />
    </span>
  );
}

interface SentenceProps {
  readonly text: string;
  readonly rules: WfcDef;
  readonly tileset: TileSet;
  /** Shows a cell that the text names. Without it, cells are only text. */
  onCell?(cell: CellPosition): void;
}

/** A text about tiles and cells: the tiles as pictures, and the cells as links to where they are on the canvas. */
export function SentenceText({ text, rules, tileset, onCell }: SentenceProps) {
  return text.split(PARTS).map((part, i) => {
    const [, tile] = TILE.exec(part) ?? [];
    if (tile !== undefined) {
      const plain = tile.replace(/[txy]+$/, "");
      const name = refOf(rules, plain);
      return <Tile key={i} tileset={tileset} tile={tile} {...(name !== plain && { name })} />;
    }
    const [, x, y] = CELL.exec(part) ?? [];
    if (x === undefined || !onCell) return part;
    return (
      <Button key={i} look="link" onClick={() => onCell({ x: Number(x), y: Number(y) })}>
        {part}
      </Button>
    );
  });
}

export const Sentence = (props: SentenceProps) => (
  <p {...stylex.props(styles.sentence)}>
    <SentenceText {...props} />
  </p>
);
