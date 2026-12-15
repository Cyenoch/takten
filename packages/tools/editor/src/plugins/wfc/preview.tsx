import type { WfcDef } from "@takten/procgen/tilemap";
import { EMPTY, type TileSet } from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { t, useEditor } from "../../client/api";
import { IconButton, ListHead } from "../../ui";
import { color, radius, space } from "../../ui/tokens.stylex";
import { titleOf } from "./failure";
import type { Answer } from "./job";
import { MapPicture } from "./mapPicture";
import { plainRules } from "./model";
import { Problem } from "./parts";
import { ask } from "./run";
import { SentenceText } from "./sentence";

const words = t.wfc;
/** The map that is made, in cells. */
const MAP = { x: 0, y: 0, width: 32, height: 24 };
const WIDTH = 284;
const MAX_WIDTH = 960;
const ANOTHER = {
  path: "M13 8a5 5 0 1 1-1.5-3.5L13 6M13 2.5V6H9.5",
};

const styles = stylex.create({
  preview: {
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    width: "100%",
    maxWidth: MAX_WIDTH,
    height: "100%",
  },
  stage: { flexGrow: 1, minHeight: 0 },
  picture: {
    width: "fit-content",
    borderRadius: radius.control,
    overflow: "hidden",
    backgroundColor: color.field,
  },
  old: { opacity: 0.5 },
});

/** A small map by the rules as they are, made as the panel makes its results. */
export function Preview({ def, tileset }: { readonly def: WfcDef; readonly tileset: TileSet }) {
  const editor = useEditor();
  const [seed, setSeed] = useState(1);
  const [shown, setShown] = useState<{ readonly of: object; readonly answer: Answer } | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: WIDTH, height: WIDTH });
  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) {
        setRoom({ width: Math.floor(width), height: Math.floor(height) });
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const of = useMemo(() => ({ ...plainRules(def, tileset), seed }), [def, tileset, seed]);
  useEffect(() => {
    const cells = new Uint32Array(MAP.width * MAP.height).fill(EMPTY);
    const job = { ...of, area: MAP, region: MAP, cells, keep: [] };
    const show = (answer: Answer) => {
      if (answer.kind === "error") editor.report(new Error(answer.message));
      else setShown({ of, answer });
    };
    let stop = ask(job, { kind: "fill", seed }, (answer) => {
      show(answer);
      if (answer.kind === "failed") stop = ask(job, { kind: "block", seed }, show);
    });
    return () => stop();
  }, [editor, of, seed]);
  const answer = shown?.answer;
  const cellAt = useMemo(() => {
    if (answer?.kind !== "made") return null;
    const tiles = new Map(
      answer.changes.map(({ x, y, after }) => [y * MAP.width + x, after] as const),
    );
    return (x: number, y: number) => tiles.get(y * MAP.width + x) ?? EMPTY;
  }, [answer]);
  return (
    <section {...stylex.props(styles.preview)}>
      <ListHead
        title={words.preview}
        actions={
          <IconButton
            small
            icon={ANOTHER}
            label={words.another}
            onClick={() => setSeed((last) => last + 1)}
          />
        }
      />
      <div ref={stageRef} {...stylex.props(styles.stage)}>
        {cellAt && (
          <div {...stylex.props(styles.picture, shown?.of !== of && styles.old)}>
            <MapPicture
              tileset={tileset}
              box={MAP}
              cellAt={cellAt}
              width={room.width}
              height={room.height}
            />
          </div>
        )}
        {answer?.kind === "failed" && <Problem>{words.failed}</Problem>}
        {answer?.kind === "block" && (
          <Problem>
            <SentenceText
              text={titleOf(answer.block, answer.why.cell ?? undefined)}
              rules={def}
              tileset={tileset}
            />
          </Problem>
        )}
      </div>
    </section>
  );
}
