import { neighboursIn, type WfcRules } from "@takten/procgen/tilemap";
import type { TileSet } from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";
import { useState } from "react";

import { t } from "../../client/api";
import { Button, ListHead } from "../../ui";
import { color, radius, space } from "../../ui/tokens.stylex";
import { TilePicture } from "./parts";
import { SIDES } from "./rulesModel";

const words = t.wfc;

const styles = stylex.create({
  cross: {
    display: "grid",
    gridTemplateColumns: "minmax(40px, 130px) auto minmax(40px, 130px)",
    gap: space.l,
    width: "max-content",
    padding: space.l,
    borderRadius: radius.control,
    backgroundColor: color.field,
  },
  tiles: { display: "flex", flexWrap: "wrap", gap: space.xs },
  above: { gridArea: "1 / 1 / 2 / 4", justifyContent: "center", maxWidth: 320 },
  left: { gridArea: "2 / 1", justifyContent: "flex-end", alignContent: "center" },
  right: { gridArea: "2 / 3", alignContent: "center" },
  below: { gridArea: "3 / 1 / 4 / 4", justifyContent: "center", maxWidth: 320 },
  middle: {
    gridArea: "2 / 2",
    alignSelf: "center",
    padding: space.xs,
    borderRadius: radius.control,
    backgroundColor: color.accentSoft,
  },
  forms: { display: "flex", flexWrap: "wrap", gap: space.xs, paddingBottom: space.m },
  form: { width: 32, height: 32, paddingInline: 0 },
});

/** Which tiles the rules put on each side of one, which can be looked at in each of its forms. */
export function Neighbours({
  tileset,
  rules,
  tile,
}: {
  readonly tileset: TileSet;
  readonly rules: WfcRules;
  readonly tile: string;
}) {
  const forms = rules.tiles(tile as `${number}:${number},${number}`);
  const [chosen, setChosen] = useState(forms.includes(tile) ? tile : forms[0]);
  const form = chosen !== undefined && forms.includes(chosen) ? chosen : forms[0];
  if (form === undefined) return null;
  const beside = neighboursIn(rules, form);
  return (
    <div role="group" aria-label={words.neighbours}>
      <ListHead title={words.neighbours} />
      {forms.length > 1 && (
        <div {...stylex.props(styles.forms)}>
          {forms.map((other) => (
            <Button
              key={other}
              look="quiet"
              pressed={other === form}
              aria-label={other}
              style={styles.form}
              onClick={() => setChosen(other)}
            >
              <TilePicture tileset={tileset} tile={other} side={24} />
            </Button>
          ))}
        </div>
      )}
      <div {...stylex.props(styles.cross)}>
        {SIDES.map((side) => (
          <span
            key={side}
            role="group"
            aria-label={words.side[side]}
            {...stylex.props(styles.tiles, styles[side])}
          >
            {beside[side].map((other) => (
              <TilePicture key={other} tileset={tileset} tile={other} side={24} />
            ))}
          </span>
        ))}
        <span {...stylex.props(styles.middle)}>
          <TilePicture tileset={tileset} tile={form} side={40} />
        </span>
      </div>
    </div>
  );
}
