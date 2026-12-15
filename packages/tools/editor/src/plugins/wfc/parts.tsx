import type { WfcDef } from "@takten/procgen/tilemap";
import { parseCell, type TileSet } from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";

import { t } from "../../client/api";
import { Icon, shared, TextInput, useDraft } from "../../ui";
import { color, space } from "../../ui/tokens.stylex";
import { TilesPicture } from "../tilemap/pictures";
import { isEmptyTile } from "./rulesModel";

const words = t.wfc;

const styles = stylex.create({
  number: { width: 64 },
  problem: { display: "flex", alignItems: "center", gap: space.s, color: color.warning },
});

/** What each part of the view of a rule file gets. */
export interface Part {
  readonly def: WfcDef;
  readonly tileset: TileSet;
  write(next: WfcDef): void;
}

/** The picture of one tile; a word for an empty cell. */
export function TilePicture({
  tileset,
  tile,
  side = 32,
}: {
  readonly tileset: TileSet;
  readonly tile: string;
  readonly side?: number;
}) {
  if (isEmptyTile(tile)) return <span {...stylex.props(shared.muted)}>{words.noTile}</span>;
  const pattern = { width: 1, height: 1, cells: [parseCell(tile)] };
  return <TilesPicture tileset={tileset} pattern={pattern} size={side} />;
}

/** What is wrong, next to it. */
export const Problem = ({ children }: { readonly children: ReactNode }) => (
  <span role="status" {...stylex.props(styles.problem)}>
    <Icon name="problem" />
    {children}
  </span>
);

/** A number that may be left out; null then. */
export function NumberInput({
  label,
  value,
  least,
  whole = false,
  invalid = false,
  placeholder,
  onChange,
}: {
  readonly label: string;
  readonly value: number | null;
  readonly least: number;
  readonly whole?: boolean;
  /** It does not fit what is around it. */
  readonly invalid?: boolean;
  readonly placeholder: string;
  onChange(value: number | null): void;
}) {
  const read = (text: string): number | null | undefined => {
    if (text.trim() === "") return null;
    const number = Number(text);
    return number >= least && (!whole || Number.isInteger(number)) ? number : undefined;
  };
  const draft = useDraft(value === null ? "" : String(value), (text) => {
    const next = read(text);
    if (next !== undefined) onChange(next);
  });
  return (
    <TextInput
      {...draft.input}
      label={label}
      inputMode="decimal"
      placeholder={placeholder}
      invalid={draft.text === null ? invalid : read(draft.text) === undefined}
      style={[styles.number, shared.number]}
    />
  );
}
