import type { Rect } from "@takten/math";
import { withChanges } from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  actionTitle,
  t,
  useDocument,
  useEditor,
  useSession,
  useStore,
  useUi,
  type Action,
} from "../../client/api";
import {
  AxisField,
  Button,
  Empty,
  Icon,
  IconButton,
  ScrollFade,
  Select,
  Separator,
  shared,
  TextInput,
  useDraft,
} from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { targetOf, tileLayers, type LayerTarget } from "../tilemap/model";
import type { WfcActions } from "./actions";
import { isIn } from "./cells";
import { FailureView } from "./failure";
import type { Generator, Result, Run, WfcState } from "./generator";
import { MapPicture } from "./mapPicture";
import {
  keyOf,
  mapBox,
  PANEL,
  rulesFor,
  squareTarget,
  surroundings,
  titleOf,
  TOOL,
  wordsOf,
} from "./model";
import { addSamples, canLearn, SampleForm } from "./sample";
import { wfcCapabilities } from "./sampleModel";
import { Sentence } from "./sentence";

const words = t.wfc;
/** Cells of the map around the region that a result shows, so that one sees whether it goes on there. */
const AROUND = 2;
/** The frame of a region, and what is added. */
const SAMPLE_ICON = {
  path: "M2.5 5.5v-3h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3M8 5.5v5M5.5 8h5",
};
/** Pixels around a picture in its button, and between the buttons. */
const FRAME = 4;
const GAP = 8;
const LEAST_PICTURE = 96;
const PREVIOUS = { path: "M10 3.5 5.5 8l4.5 4.5" };
const NEXT = { path: "M6 3.5 10.5 8 6 12.5" };

const pulse = stylex.keyframes({
  "0%": { opacity: 0.35 },
  "50%": { opacity: 1 },
  "100%": { opacity: 0.35 },
});

const styles = stylex.create({
  panel: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0 },
  bar: {
    flexShrink: 0,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.m,
    padding: size.inset,
    paddingBlockEnd: 0,
  },
  group: { display: "flex", alignItems: "center", gap: space.s },
  label: { flexShrink: 0, color: color.muted },
  rules: { width: 150 },
  axis: { width: 64 },
  seed: { width: 96 },
  content: {
    flexGrow: 1,
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    minHeight: 0,
    padding: size.inset,
    overflow: "auto",
  },
  line: {
    flexShrink: 0,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.m,
    minHeight: size.control,
  },
  made: { flexGrow: 1, display: "flex", gap: space.xl, minHeight: 0 },
  actions: {
    flexShrink: 0,
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: space.m,
    width: 150,
  },
  results: {
    flexGrow: 1,
    display: "flex",
    alignItems: "flex-start",
    gap: space.m,
    minWidth: 0,
    minHeight: 0,
  },
  result: {
    position: "relative",
    flexShrink: 1,
    minWidth: 0,
    height: "auto",
    padding: FRAME,
    paddingInline: FRAME,
  },
  seams: {
    position: "absolute",
    top: space.s,
    right: space.s,
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    paddingInline: space.s,
    borderRadius: radius.control,
    backgroundColor: color.raised,
    color: color.warning,
    fontWeight: font.strong,
  },
  warning: { display: "flex", alignItems: "center", gap: space.s, color: color.warning },
  running: {
    color: color.muted,
    animationName: pulse,
    animationDuration: "1.2s",
    animationIterationCount: "infinite",
  },
  end: { marginInlineStart: "auto" },
  why: { maxWidth: 720, userSelect: "text", cursor: "text" },
  layers: { display: "flex", flexWrap: "wrap", gap: space.m, paddingInline: space.xl },
});

/** What to make and how, in a line, and below it what it led to. */
export const panel = (generator: Generator, actions: WfcActions) =>
  function WfcPanel() {
    const editor = useEditor();
    useDocument();
    useSession((s) => s.data);
    useUi((s) => s.selection);
    const choices = useStore(editor.workspace, (s) => s.choices);
    const state = useStore(generator.store, (s) => s);
    const target = squareTarget(editor);
    const key = target && keyOf(editor, target);
    const prevChoicesRef = useRef<readonly string[] | null>(null);
    // Whoever looks at this panel wants to choose a region, and not to paint.
    useEffect(() => {
      if (key !== null) generator.setMode("region");
    }, [key, generator]);
    useEffect(() => {
      const prev = prevChoicesRef.current;
      prevChoicesRef.current = choices;
      if (target && prev !== choices && choices[0] === PANEL && editor.activeTool?.id !== TOOL) {
        editor.viewport.set({ tool: TOOL });
      } else if (!target && editor.activeTool?.id === TOOL) {
        editor.viewport.set({ tool: "select" });
      }
    }, [choices, editor, target]);
    const activateWfcTool = () => {
      if (target && editor.activeTool?.id !== TOOL) editor.viewport.set({ tool: TOOL });
    };
    if (!target) return <ChooseLayer />;
    const { sampleDraft, run, asked } = state;
    const isSampling = sampleDraft !== null;
    return (
      <div {...stylex.props(styles.panel)} onPointerDownCapture={activateWfcTool}>
        <Settings
          generator={generator}
          generate={actions.generate}
          target={target}
          isSampling={isSampling}
        />
        <ScrollFade style={styles.content}>
          {sampleDraft ? (
            <SampleForm generator={generator} draft={sampleDraft} target={target} />
          ) : asked ? (
            <AnswerView generator={generator} asked={asked} />
          ) : run?.state === "failed" ? (
            <FailureView generator={generator} run={run} />
          ) : run?.state === "same" ? (
            <p {...stylex.props(shared.muted)}>{words.same}</p>
          ) : (
            run && (
              <Results
                generator={generator}
                apply={actions.apply}
                run={run}
                chosen={state.chosen}
              />
            )
          )}
        </ScrollFade>
      </div>
    );
  };

/** What to do while no layer is there to work on. */
function ChooseLayer() {
  const editor = useEditor();
  const open = editor.document;
  if (open.kind !== "ok") return <Empty>{words.noScene}</Empty>;
  if (open.live) return <Empty>{words.isRunning}</Empty>;
  const layers = tileLayers(editor);
  if (layers.length === 0) return <Empty>{words.noLayers}</Empty>;
  const [selected, ...others] = editor.selected;
  if (selected && others.length === 0 && layers.includes(selected)) {
    return <Empty>{targetOf(editor, selected) ? words.notSquare : words.missing}</Empty>;
  }
  return (
    <>
      <Empty>{words.chooseLayer}</Empty>
      <div {...stylex.props(styles.layers)}>
        {layers.map((entity) => (
          <Button
            key={entity.id}
            icon={editor.iconOf(entity.components)}
            onClick={() => {
              editor.select([entity.id]);
              // Other panels come with the selection.
              editor.showPanel(PANEL);
            }}
          >
            {editor.nameOf(open.file, entity.id)}
          </Button>
        ))}
      </div>
    </>
  );
}

function Settings({
  generator,
  generate,
  target,
  isSampling,
}: {
  readonly generator: Generator;
  readonly generate: Action;
  readonly target: LayerTarget;
  readonly isSampling: boolean;
}) {
  const editor = useEditor();
  const { path, region, keep, isPart } = generator;
  const { run } = generator.store.state;
  const all = rulesFor(editor, target);
  const inside = keep.filter((cell) => region && isIn(region, cell)).length;
  const outside = keep.length - inside;
  const capabilities = wfcCapabilities(editor.project);
  const canCreateRules = capabilities.canCreateRules;
  const canAddSamples = path !== null && canLearn(editor, path) && capabilities.canAddSamples;
  const canSample = canCreateRules || canAddSamples;
  return (
    <div {...stylex.props(styles.bar)}>
      {path === null ? (
        canCreateRules && (
          <Button
            icon={SAMPLE_ICON}
            look={isSampling ? "plain" : "primary"}
            pressed={isSampling}
            disabled={!region}
            onClick={() => generator.sample(!isSampling)}
          >
            {words.fromRegion}
          </Button>
        )
      ) : (
        <span {...stylex.props(styles.group)}>
          <Select
            label={words.rules}
            value={path}
            items={all.map((value) => ({ value, title: titleOf(value) }))}
            style={styles.rules}
            onChange={(next) => generator.change({ path: next })}
          />
          <IconButton
            icon={{ path: "M3 13l.8-3L11 2.8 13.2 5 6 12.2z" }}
            label={words.editRules}
            onClick={() => generator.openRules(path)}
          />
          {canSample && (
            <Button
              icon={SAMPLE_ICON}
              title={words.fromRegion}
              pressed={isSampling}
              disabled={!region}
              onClick={() => generator.sample(!isSampling)}
            >
              {words.sample}
            </Button>
          )}
        </span>
      )}
      <Separator />
      <span role="group" aria-label={words.region} {...stylex.props(styles.group)}>
        <span {...stylex.props(styles.label)}>{words.region}</span>
        {region ? (
          <RegionFields generator={generator} target={target} region={region} />
        ) : (
          words.empty
        )}
        {isPart && (
          <IconButton
            small
            icon="close"
            label={words.wholeMap}
            onClick={() => generator.change({ region: null })}
          />
        )}
      </span>
      <Separator />
      <span role="group" aria-label={words.kept} {...stylex.props(styles.group)}>
        <span {...stylex.props(styles.label)}>{words.kept}</span>
        <span {...stylex.props(shared.number)}>
          {`${words.cells(inside)}${outside > 0 ? words.outside(outside) : ""}`}
        </span>
        {keep.length > 0 && (
          <IconButton
            small
            icon="close"
            label={words.free}
            onClick={() => generator.change({ keep: [] })}
          />
        )}
      </span>
      {path !== null && (
        <span {...stylex.props(styles.group, styles.end)}>
          <Batches generator={generator} />
          <SeedField generator={generator} />
          {run?.state === "running" ? (
            <Button icon="stop" onClick={() => generator.cancel()}>
              {words.stop}
            </Button>
          ) : (
            <Button
              look={run || isSampling ? "plain" : "primary"}
              disabled={(generate.blocked?.() ?? null) !== null}
              onClick={() => editor.perform(generate)}
            >
              {actionTitle(generate)}
            </Button>
          )}
        </span>
      )}
    </div>
  );
}

/** Where the region is and how large, in cells. */
function RegionFields({
  generator,
  target,
  region,
}: {
  readonly generator: Generator;
  readonly target: LayerTarget;
  readonly region: Rect;
}) {
  const map = mapBox(target);
  const set = (change: Partial<Rect>) => {
    const next = { ...region, ...change };
    const isWhole = map !== null && JSON.stringify(next) === JSON.stringify(map);
    generator.change({ region: isWhole ? null : next });
  };
  const field = (key: keyof Rect, least: number) => (
    <span key={key} {...stylex.props(styles.axis)}>
      <AxisField
        axis={words.axes[key]}
        label={`${words.region} ${words.axes[key]}`}
        value={region[key]}
        min={least}
        max={1e6}
        step={1}
        integer
        onChange={(value) => set({ [key]: value })}
        onDrag={() => ({
          update: (value) => set({ [key]: value }),
          commit() {},
          bail: () => set(region),
        })}
      />
    </span>
  );
  return (
    <>
      {field("x", -1e6)}
      {field("y", -1e6)}
      {field("width", 1)}
      {field("height", 1)}
    </>
  );
}

/** The seed of the result on the canvas. Another one makes that result. */
function SeedField({ generator }: { readonly generator: Generator }) {
  useStore(generator.store, (s) => s.chosen);
  const seed = generator.result?.seed ?? generator.store.state.run?.seed ?? null;
  const { input, text } = useDraft(seed === null ? "" : String(seed), (typed) => {
    const next = Number(typed);
    if (typed.trim() !== "" && Number.isInteger(next) && next >= 0) generator.start(next);
  });
  const isWrong = text !== null && text.trim() !== "" && !/^\d+$/.test(text.trim());
  return (
    <span {...stylex.props(styles.group)}>
      <span {...stylex.props(styles.label)}>{words.seed}</span>
      <TextInput
        {...input}
        label={words.seed}
        inputMode="numeric"
        invalid={isWrong}
        style={[styles.seed, shared.number]}
      />
    </span>
  );
}

/** Earlier batches of the same map and rules, one at a time. */
function Batches({ generator }: { readonly generator: Generator }) {
  const { run } = useStore(generator.store, (s) => s);
  const all = generator.batches;
  const at = run ? all.indexOf(run) : all.length;
  if (all.length < (run ? 2 : 1)) return null;
  const go = (index: number) => {
    const batch = all[index];
    if (batch) generator.showBatch(batch);
  };
  return (
    <span {...stylex.props(styles.group)}>
      <IconButton
        icon={PREVIOUS}
        label={words.previousBatch}
        disabled={at === 0}
        onClick={() => go(at - 1)}
      />
      {run && (
        <span {...stylex.props(shared.number, shared.muted)}>
          {words.batch(at + 1, all.length)}
        </span>
      )}
      {run && (
        <IconButton
          icon={NEXT}
          label={words.nextBatch}
          disabled={at === all.length - 1}
          onClick={() => go(at + 1)}
        />
      )}
    </span>
  );
}

/** Width and height of what an element has room for. */
function useRoom<T extends HTMLElement>(): [
  React.RefObject<T | null>,
  { width: number; height: number },
] {
  const ref = useRef<T>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setRoom({ width: Math.floor(width), height: Math.floor(height) });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, room];
}

function Results({
  generator,
  apply,
  run,
  chosen,
}: {
  readonly generator: Generator;
  readonly apply: Action | null;
  readonly run: Run;
  readonly chosen: number | null;
}) {
  const editor = useEditor();
  const { results, state } = run;
  const { result } = generator;
  const [ref, room] = useRoom<HTMLDivElement>();
  const box = useMemo(() => shownBox(run), [run]);
  // As large as there is room for, side by side.
  const count = Math.max(1, results.length);
  const across = (room.width - (count - 1) * GAP) / count - 2 * FRAME;
  const width = Math.max(LEAST_PICTURE, Math.floor(across));
  const height = Math.max(LEAST_PICTURE, room.height - 2 * FRAME);
  return (
    <div {...stylex.props(styles.made)}>
      <div {...stylex.props(styles.actions)}>
        <span {...stylex.props(styles.group)}>
          {apply && (
            <Button
              look="primary"
              disabled={(apply.blocked?.() ?? null) !== null}
              onClick={() => editor.perform(apply)}
            >
              {actionTitle(apply)}
            </Button>
          )}
          <Button onClick={() => generator.discard()}>{words.discard}</Button>
        </span>
        {state === "running" && <span {...stylex.props(styles.running)}>{words.running}</span>}
        {result && result.seams.length > 0 && (
          <Seams generator={generator} run={run} count={result.seams.length} />
        )}
      </div>
      <div ref={ref} {...stylex.props(styles.results)} role="group" aria-label={words.results}>
        {results.map((one, i) => (
          <Button
            key={one.seed}
            aria-label={
              one.seams.length > 0
                ? `${words.result(i + 1)}, ${words.seams(one.seams.length)}`
                : words.result(i + 1)
            }
            pressed={one.seed === chosen}
            style={styles.result}
            onClick={() => generator.choose(one.seed)}
            onDoubleClick={apply ? () => editor.perform(apply) : undefined}
          >
            <Picture result={one} run={run} box={box} width={width} height={height} />
            {one.seams.length > 0 && (
              <span
                title={words.seams(one.seams.length)}
                {...stylex.props(styles.seams, shared.number)}
              >
                <Icon name="problem" size={14} />
                {one.seams.length}
              </span>
            )}
          </Button>
        ))}
      </div>
    </div>
  );
}

/** The region and the map around it, as far as there is one. */
function shownBox({ basis: { target }, job: { region } }: Run): Rect {
  const map = mapBox(target) ?? region;
  const x = Math.max(map.x, region.x - AROUND);
  const y = Math.max(map.y, region.y - AROUND);
  const right = Math.min(map.x + map.width, region.x + region.width + AROUND);
  const bottom = Math.min(map.y + map.height, region.y + region.height + AROUND);
  return { x, y, width: Math.max(right, x + 1) - x, height: Math.max(bottom, y + 1) - y };
}

/** Says that the result does not go on outside of the region, and teaches the rules how it could. */
function Seams({
  generator,
  run: {
    basis: { target, path },
    job,
  },
  count,
}: {
  readonly generator: Generator;
  readonly run: Run;
  readonly count: number;
}) {
  const editor = useEditor();
  const around = useMemo(() => surroundings(target, job.region), [target, job]);
  const learn = () =>
    addSamples(editor, target, around, path).then(
      (made) => void (made !== null && generator.start()),
      (error: unknown) => editor.report(error),
    );
  return (
    <>
      <span role="status" {...stylex.props(styles.warning)}>
        <Icon name="problem" />
        {words.seams(count)}
      </span>
      {around.length > 0 &&
        canLearn(editor, path) &&
        wfcCapabilities(editor.project).canAddSamples && (
          <Button onClick={() => void learn()}>{words.learnAround}</Button>
        )}
    </>
  );
}

function Picture({
  result: { changes, seams },
  run: {
    basis: { target },
    job: { region },
  },
  box,
  width,
  height,
}: {
  readonly result: Result;
  readonly run: Run;
  readonly box: Rect;
  readonly width: number;
  readonly height: number;
}) {
  const { layer, tileset } = target;
  const cells = useMemo(() => withChanges(layer, changes), [layer, changes]);
  const cellAt = useCallback((x: number, y: number) => cells.get(x, y), [cells]);
  return (
    <MapPicture
      tileset={tileset}
      box={box}
      cellAt={cellAt}
      width={width}
      height={height}
      inner={region}
      seams={seams}
    />
  );
}

/** Why the tile that was asked about is there. */
function AnswerView({
  generator,
  asked: { why, basis, cell },
}: {
  readonly generator: Generator;
  readonly asked: NonNullable<WfcState["asked"]>;
}) {
  return (
    <>
      <div {...stylex.props(styles.line)}>
        <Button icon="close" onClick={() => generator.closeAnswer()}>
          {words.closeWhy(cell.x, cell.y)}
        </Button>
        {!why && <span {...stylex.props(styles.running)}>{words.searching}</span>}
      </div>
      <div {...stylex.props(styles.why)} aria-live="polite">
        {why?.lines.map((line, i) => (
          <Sentence
            key={i}
            text={line}
            {...wordsOf(basis)}
            onCell={(cell) => generator.point(cell)}
          />
        ))}
      </div>
    </>
  );
}
