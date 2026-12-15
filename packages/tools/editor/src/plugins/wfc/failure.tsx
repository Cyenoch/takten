import type { CellPosition } from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";

import { t, useEditor } from "../../client/api";
import { Button, Icon } from "../../ui";
import { color, font, size, space } from "../../ui/tokens.stylex";
import { isIn, tilesOf } from "./cells";
import type { Generator, Run } from "./generator";
import type { Block } from "./job";
import { wordsOf } from "./model";
import { TilePicture } from "./parts";
import { canLearn } from "./sample";
import { wfcCapabilities } from "./sampleModel";
import { Sentence, SentenceText } from "./sentence";

const words = t.wfc;
/** Buttons for single cells. */
const MOST_CELLS = 4;

const styles = stylex.create({
  title: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    margin: 0,
    minHeight: size.control,
    color: color.error,
    fontWeight: font.strong,
  },
  ways: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.m },
  why: { maxWidth: 720, color: color.muted, userSelect: "text", cursor: "text" },
});

/** That there is no result, what to do about it, and why. */
export function FailureView({
  generator,
  run,
}: {
  readonly generator: Generator;
  readonly run: Run;
}) {
  const { block, why, cells } = run.failure ?? { block: null, why: null, cells: [] };
  const title = titleOf(block, why?.cell ?? cells[0]);
  const shown = { ...wordsOf(run.basis), onCell: (cell: CellPosition) => generator.point(cell) };
  return (
    <div role="alert">
      <p {...stylex.props(styles.title)}>
        <Icon name="problem" />
        <span>
          <SentenceText text={title} {...shown} />
        </span>
      </p>
      <div {...stylex.props(styles.ways)}>
        {block ? <Ways generator={generator} run={run} block={block} /> : words.searching}
      </div>
      <div {...stylex.props(styles.why)}>
        {why?.lines.map((line, i) => line !== title && <Sentence key={i} text={line} {...shown} />)}
      </div>
    </div>
  );
}

/** In a few words what is in the way. */
export function titleOf(
  block: Block | null,
  at: { readonly x: number; readonly y: number } | undefined,
) {
  if (block?.kind === "unknown") return words.keptUnknown;
  if (block?.kind === "constraints") {
    const names = [...new Set(block.names)].map((name) => `"${name}"`);
    if (names.length === 1) return words.tooStrict(names[0] as string);
    return (block.takesAll ? words.allTooStrict : words.conflict)(names.join(", "));
  }
  if (block?.kind === "edges") return words.tooStrictEdges;
  if (block?.kind === "rules") return words.tooFew;
  return at ? words.stuck(at.x, at.y) : words.failed;
}

/** What was found to help. */
function Ways({
  generator,
  run: { basis, job, failure },
  block,
}: {
  readonly generator: Generator;
  readonly run: Run;
  readonly block: Block;
}) {
  const editor = useEditor();
  const { target, path } = basis;
  const edit = <Button onClick={() => generator.openRules(path)}>{words.editRules}</Button>;
  const learn = canLearn(editor, path) && wfcCapabilities(editor.project).canAddSamples && (
    <Button onClick={() => generator.sample(true)}>{words.addSample}</Button>
  );
  switch (block.kind) {
    case "keep":
    case "unknown": {
      const { cells } = block;
      const takesAll = block.kind === "unknown" || block.takesAll;
      return (
        <>
          {takesAll && cells.length > 1 ? (
            <Button look="primary" onClick={() => generator.free(cells)}>
              {words.freeCells(cells.length)}
            </Button>
          ) : (
            cells.slice(0, MOST_CELLS).map((cell, i) => (
              <Button
                key={`${cell.x},${cell.y}`}
                look={i === 0 ? "primary" : "plain"}
                onClick={() => generator.free([cell])}
              >
                {words.freeCell(cell.x, cell.y)}
                <TilePicture
                  tileset={target.tileset}
                  tile={tilesOf([target.layer.get(cell.x, cell.y)])[0] as string}
                  side={18}
                />
              </Button>
            ))
          )}
          {block.kind === "unknown" && learn}
        </>
      );
    }
    case "constraints": {
      const stuck = failure?.cells ?? [];
      const isOutside = stuck.length > 0 && stuck.every((cell) => !isIn(job.region, cell));
      return (
        <>
          {isOutside && words.tooStrictOutside}
          {edit}
        </>
      );
    }
    case "edges":
      return edit;
    case "rules":
      return (
        <>
          {learn}
          {edit}
        </>
      );
  }
}
