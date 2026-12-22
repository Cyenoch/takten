import * as stylex from "@stylexjs/stylex";
import type { BaseUIEvent } from "@base-ui/react/types";
import {
  useLayoutEffect,
  useEffectEvent,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  Button,
  Icon,
  IconButton,
  isComposing,
  Menu,
  MenuItems,
  Popover,
  Select,
  shared,
  Slider,
  type IconSource,
} from "../../ui";
import { normalizeWheelDelta, wheelZoomFactor } from "../../ui/zoom";
import { tickOf } from "../../ui/timelineScale";
import { useSize } from "../../ui/timeline";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { useEditor } from "../hooks";
import { t } from "../messages";
import { shortcutLabel } from "../shortcuts";
import { useStore } from "../store";
import { visibleInputs, inputAtStep } from "./inputTrack";
import type { PlayService } from "./plugin";
import { redactReproString } from "./reproExport";
import { PLAY_SPEEDS, type PlayRun, type PlayState } from "./run";
import { formatStepTime, scrubberTicks, stepAtPointer } from "./scrubberScale";

export const FIRST_ICON: IconSource = { path: "M12 3.5 6 8l6 4.5zM3.5 3.5v9" };
export const BACK_ICON: IconSource = { path: "M10 3.5 5.5 8l4.5 4.5" };
const PLAY_SPEED_ITEMS = PLAY_SPEEDS.map((value) => ({ value, title: `${value}×` }));

const styles = stylex.create({
  footer: {
    position: "relative",
    flexShrink: 0,
    minWidth: 0,
    backgroundColor: color.panel,
    paddingInline: space.l,
    paddingBlock: space.m,
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: space.s,
  },
  row: { display: "flex", alignItems: "center", gap: space.s, whiteSpace: "nowrap", minWidth: 0 },
  grow: { flexGrow: 1 },
  apart: { justifyContent: "space-between" },
  position: { gap: space.l, fontSize: size.small, flexShrink: 0 },
  time: { color: color.muted },
  compactPosition: {
    flexDirection: "column",
    gap: 0,
    lineHeight: "14px",
    justifyContent: "center",
  },
  inline: { display: "contents" },
  status: {
    fontSize: size.small,
    fontWeight: font.strong,
    paddingInline: space.m,
    gap: space.xs,
    color: color.ink,
  },
  warning: { backgroundColor: color.warningSoft, color: color.warning },
  details: { width: 300, maxWidth: "calc(100vw - 24px)", padding: space.xl },
  detailBody: {
    display: "grid",
    gap: space.l,
    lineHeight: 1.45,
    whiteSpace: "normal",
    overflowWrap: "anywhere",
    userSelect: "text",
  },
  speed: { width: 62, flexShrink: 0 },
  step: { gap: 0, paddingInline: space.s, fontSize: size.small },
  play: {
    minWidth: 76,
    paddingInline: space.m,
    fontWeight: font.strong,
    backgroundColor: {
      default: color.ink,
      ":hover": color.inkSecondary,
      "[data-disabled]": color.field,
    },
    color: { default: color.panel, ":hover": color.panel, "[data-disabled]": color.disabled },
  },
  branch: { fontSize: size.small, paddingInline: space.m },
  arrangement: {
    display: "grid",
    gridTemplateColumns: "74px minmax(0, 1fr)",
    gap: space.s,
    minWidth: 0,
  },
  heads: {
    display: "grid",
    gridTemplateRows: "26px repeat(3, 23px)",
    alignItems: "center",
    color: color.muted,
    fontSize: size.small,
  },
  laneLabel: { display: "flex", alignItems: "center", gap: space.m, paddingInlineStart: space.s },
  tools: { display: "flex", alignItems: "center", justifyContent: "space-between" },
  viewport: {
    overflowX: "auto",
    overflowY: "hidden",
    minWidth: 0,
    scrollbarWidth: "none",
    overscrollBehaviorX: "contain",
  },
  timelineWrap: {
    position: "relative",
    height: 95,
    marginInline: 6,
    cursor: "ew-resize",
    borderRadius: radius.sm,
    outlineStyle: { default: "none", ":has(input:focus-visible)": "solid" },
    outlineWidth: 1,
    outlineColor: color.outline,
    outlineOffset: -1,
  },
  timeline: { position: "absolute", inset: 0, opacity: 0, zIndex: 1 },
  ruler: { position: "relative", height: 26, color: color.muted, fontSize: 10 },
  tick: { position: "absolute", bottom: 1, width: 1, height: 4, backgroundColor: color.outline },
  tickLong: { height: 8 },
  stamp: { position: "absolute", top: 1, whiteSpace: "nowrap", lineHeight: "14px" },
  bed: {
    position: "relative",
    height: 21,
    marginBottom: 2,
    marginInline: 6,
    backgroundColor: color.rail,
    borderRadius: radius.sm,
  },
  clip: {
    position: "absolute",
    top: 0,
    bottom: 0,
    display: "flex",
    alignItems: "center",
    backgroundColor: color.accentSoft,
    color: color.accent,
    borderRadius: radius.sm,
    overflow: "clip",
    whiteSpace: "nowrap",
    fontSize: size.small,
    fontWeight: font.strong,
  },
  alternate: { backgroundColor: color.infoSoft, color: color.info },
  clipName: {
    position: "sticky",
    left: 0,
    paddingInline: space.m,
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  inputClip: { backgroundColor: color.successSoft, color: color.success },
  pulse: {
    backgroundColor: color.success,
    height: 7,
    top: 7,
    borderRadius: 4,
    minWidth: 7,
    transform: "translateX(-50%)",
  },
  unavailable: { cursor: "default", opacity: 0.65 },
  head: {
    position: "absolute",
    top: 15,
    bottom: 1,
    width: 2,
    transform: "translateX(-50%)",
    backgroundColor: color.run,
    pointerEvents: "none",
    zIndex: 3,
  },
  cap: {
    position: "absolute",
    top: 0,
    left: -5,
    width: 12,
    height: 11,
    backgroundColor: color.run,
    clipPath: "polygon(0 0,100% 0,100% 62%,50% 100%,0 62%)",
    borderRadius: 2,
  },
  target: { backgroundColor: color.ink, opacity: 0.7 },
  marker: {
    position: "absolute",
    transform: "translateX(-50%)",
    top: 0,
    padding: 0,
    width: 22,
    height: 21,
    fontSize: size.small,
    backgroundColor: { default: color.field, ":hover": color.pressed },
    borderRadius: radius.sm,
    zIndex: 4,
    cursor: "pointer",
  },
  selected: {
    backgroundColor: color.accentSoft,
    outlineColor: color.accent,
    outlineStyle: "solid",
    outlineWidth: 1,
  },
  markerOverride: { color: color.prefab },
  markerFault: { color: color.error },
  markerDiverged: { color: color.warning },
  hoverLine: {
    pointerEvents: "none",
    position: "absolute",
    top: 0,
    bottom: 0,
    width: 1,
    backgroundColor: color.ink,
    opacity: 0.5,
    zIndex: 2,
  },
  /** Not cut off by the bar, which hides what does not fit into it. */
  hoverLabel: {
    position: "fixed",
    transform: "translateX(-50%)",
    paddingInline: space.m,
    paddingBlock: space.xs,
    borderRadius: radius.control,
    fontSize: size.small,
    maxWidth: "min(360px, 90vw)",
    overflowWrap: "anywhere",
    pointerEvents: "none",
  },
});

/** Half of the thumb: its middle goes from there to as far before the other end. */
const TRACK_INSET = 6;

const onTrack = (step: number, first: number, end: number): string => {
  const ratio = Math.min(1, Math.max(0, (step - first) / Math.max(1, end - first)));
  return `calc(${TRACK_INSET}px + (100% - ${2 * TRACK_INSET}px) * ${ratio})`;
};

function TimelineLanes({
  state,
  width,
  stepRate,
  seek,
  offset,
  visible,
}: {
  state: PlayState;
  offset: number;
  visible: number;
  width: number;
  stepRate: number;
  seek: (to: number) => void;
}) {
  const { first, end, transitions = [], inputSpans = [] } = state;
  const span = Math.max(1, end - first);
  const scenes = [
    { step: first, file: state.initialScene ?? state.activeScene ?? "" },
    ...transitions,
  ];
  const clip = (start: number, stop: number) => ({
    left: ((start - first) * 100) / span + "%",
    width: "calc(" + ((stop - start) * 100) / span + "% - 1px)",
  });
  const pixelsPerStep = (width - 2 * TRACK_INSET) / span;
  const from = Math.max(
    first,
    first + Math.floor(((offset - 90) * span) / Math.max(1, width - 12)),
  );
  const to = Math.min(
    end,
    first + Math.ceil(((offset + visible + 30) * span) / Math.max(1, width - 12)),
  );
  const { every, steps } = scrubberTicks(from, to, ((to - from) * (width - 12)) / span, stepRate);
  const labelWidth = formatStepTime(end, stepRate).length * 7 + 12;
  const spacing = tickOf(every, every * pixelsPerStep, labelWidth);
  return (
    <>
      <div {...stylex.props(styles.ruler, shared.number)} aria-hidden="true">
        {steps.map((at) => {
          const left = onTrack(at, first, end);
          const x = (at - first) * pixelsPerStep + 2 * TRACK_INSET - offset;
          const showTime = at % spacing === 0 && x >= 0 && x + labelWidth <= visible;
          return (
            <span key={at}>
              <i
                style={{ left }}
                {...stylex.props(styles.tick, at % spacing === 0 && styles.tickLong)}
              />
              {showTime && (
                <span style={{ left }} {...stylex.props(styles.stamp)}>
                  {formatStepTime(at, stepRate)}
                </span>
              )}
            </span>
          );
        })}
      </div>
      <div data-play-scenes="" {...stylex.props(styles.bed)}>
        {scenes.map(({ step: at, file }, i) => {
          const stop = scenes[i + 1]?.step ?? end;
          if (stop <= at) return null;
          return (
            <div
              key={at}
              style={clip(at, stop)}
              {...stylex.props(styles.clip, i % 2 === 1 && styles.alternate)}
            >
              <div {...stylex.props(styles.clipName)}>
                {file
                  .split("/")
                  .at(-1)
                  ?.replace(/\.scene$/, "")}
              </div>
            </div>
          );
        })}
      </div>
      <div data-play-inputs="" {...stylex.props(styles.bed)}>
        {visibleInputs(inputSpans, from, to, pixelsPerStep).map(
          ({ first: at, end: stop, label }) => {
            const duration = stop - at + 1;
            const length = duration * pixelsPerStep;
            if (length < 18) {
              const midpoint = (at - 1 + stop) / 2;
              return (
                <div
                  key={at}
                  style={{
                    left: ((midpoint - first) * 100) / span + "%",
                    width: Math.max(7, length),
                  }}
                  {...stylex.props(styles.clip, styles.pulse)}
                />
              );
            }
            const short = label.split(" ")[0]!;
            return (
              <div
                key={at}
                style={clip(Math.max(first, at - 1), stop)}
                {...stylex.props(styles.clip, styles.inputClip)}
              >
                {length > short.length * 6 + 12 && (
                  <div {...stylex.props(styles.clipName)}>
                    {length > label.length * 6 + 12 ? label : short}
                  </div>
                )}
              </div>
            );
          },
        )}
      </div>
      <div data-play-events="" {...stylex.props(styles.bed)}>
        <Markers state={state} width={width} seek={seek} />
      </div>
    </>
  );
}

/** The step and time under the pointer. It keeps what it knows to itself: the pointer moves more often than the game. */
function ScrubberHover({
  state,
  offset,
  width,
  stepRate,
}: {
  readonly state: PlayState;
  readonly offset: number;
  readonly width: number;
  readonly stepRate: number;
}) {
  const { first, end } = state;
  const anchor = useRef<HTMLSpanElement>(null);
  const [pointer, setPointer] = useState<{
    readonly x: number;
    readonly lane: "input" | "ruler";
    readonly left: number;
    readonly top: number;
  } | null>(null);
  useEffect(() => {
    const scrubber = anchor.current?.parentElement;
    if (!scrubber) return;
    const inputs = scrubber.querySelector("[data-play-inputs]")!;
    const move = (event: PointerEvent) => {
      const row = inputs.getBoundingClientRect();
      const track = scrubber.getBoundingClientRect();
      setPointer({
        x: event.clientX,
        top: track.top,
        left: track.left + scrubber.parentElement!.scrollLeft,
        lane: event.clientY >= row.top && event.clientY < row.bottom ? "input" : "ruler",
      });
    };
    const leave = () => setPointer(null);
    scrubber.addEventListener("pointermove", move);
    scrubber.addEventListener("pointerleave", leave);
    return () => {
      scrubber.removeEventListener("pointermove", move);
      scrubber.removeEventListener("pointerleave", leave);
    };
  }, []);
  const hover = pointer && {
    ...pointer,
    step: stepAtPointer(
      pointer.x,
      { left: pointer.left - offset, width },
      first,
      end,
      TRACK_INSET,
      pointer.lane,
    ),
  };
  const activeInput = hover && inputAtStep(state.inputSpans ?? [], hover.step);
  const scene =
    hover &&
    (state.transitions?.findLast((entry) => entry.step <= hover.step)?.file ?? state.initialScene);
  return (
    <span ref={anchor}>
      {hover !== null && end > first && (
        <>
          <span
            style={{ left: onTrack(hover.step, first, end) }}
            {...stylex.props(styles.hoverLine)}
          />
          <span
            data-play-hover=""
            style={{
              left: Math.min(innerWidth - 184, Math.max(184, hover.x)),
              bottom: innerHeight - hover.top + 36,
            }}
            {...stylex.props(shared.popup, shared.layer, shared.number, styles.hoverLabel)}
          >
            {t.play.stepAt(hover.step, formatStepTime(hover.step, stepRate))}
            {scene && <div {...stylex.props(shared.muted)}>{scene}</div>}
            {activeInput && <div>{activeInput.label}</div>}
          </span>
        </>
      )}
    </span>
  );
}

type Permission = Extract<keyof PlayState["playback"], `can${string}`>;

export function blockedReason(state: PlayState, permission: Permission): string | null {
  const { playback, step, first, end } = state;
  if (playback[permission]) return null;
  if (permission === "canStepBackward" && step === first) return t.play.atFirstStep;
  if (permission === "canStepForward" && step === end && playback.phase === "history")
    return t.play.atLastStep;
  if (playback.restriction) return redactReproString(playback.restriction);
  if (permission === "canTakeOver") return t.play.noHistory;
  if (permission === "canSeek" && first === end) return t.play.noSteps;
  if (permission === "canReturnOriginal" && playback.source === "original")
    return t.play.noOriginal;
  if (permission === "canReturnLive") return t.play.noTail;
  return t.play.phase[playback.phase];
}

export function playbackLabel(state: PlayState): string {
  if (state.mode === "running") return t.play.pause;
  if (state.playback.phase === "blocked") return t.play.retry;
  return state.playback.phase === "live-paused" ? t.play.resume : t.play.watch;
}

export function togglePause(run: PlayRun) {
  const { playback, mode } = run.state.state;
  if (!playback.canPlay) return;
  if (mode === "running") run.pause();
  else run.resume();
}

type Marker = {
  at: number;
  label: string;
  glyph: string;
  target: number;
  tone: "markerOverride" | "markerDiverged" | "markerFault";
};

function Markers({
  state,
  width,
  seek,
}: {
  state: PlayState;
  width: number;
  seek: (step: number) => void;
}) {
  const { overrideSteps, divergedAt, first, end, step, playback } = state;
  const fault = state.fault ?? state.recordedFault;
  const markers: Marker[] = (state.transitions ?? []).map(({ step: at, file }) => ({
    at,
    target: at,
    label: `${at} · ${file}`,
    glyph: "↪",
    tone: "markerOverride",
  }));
  for (const at of overrideSteps)
    markers.push({
      at,
      target: at,
      label: `${t.play.stepOverrideTag} ${at}`,
      glyph: "◆",
      tone: "markerOverride",
    });
  if (divergedAt !== null)
    markers.push({
      at: divergedAt,
      target: divergedAt,
      label: t.play.diverged(divergedAt),
      glyph: "▲",
      tone: "markerDiverged",
    });
  if (fault)
    markers.push({
      at: fault.step,
      target: fault.restoredStep,
      label: t.play.faulted(fault.step, fault.restoredStep),
      glyph: "⚡",
      tone: "markerFault",
    });
  const groups: Marker[][] = [];
  for (const marker of markers.sort((a, b) => a.at - b.at)) {
    if (marker.at < first || (marker.at > end && marker.tone !== "markerFault")) continue;
    const previous = groups.at(-1);
    const distance = previous
      ? ((Math.min(end, marker.at) - previous[0]!.at) * (width - 2 * TRACK_INSET)) /
        Math.max(1, end - first)
      : Infinity;
    if (previous && distance < 24) previous.push(marker);
    else groups.push([marker]);
  }
  return groups.map((group) => {
    const marker = group[0]!;
    const selected = group.some((event) => event.target === step);
    const label = group.length > 1 ? t.play.markers(group.length) : marker.label;
    const trigger = (
      <button
        key={marker.at}
        type="button"
        data-play-marker=""
        disabled={!playback.canSeek}
        title={label}
        aria-label={label}
        aria-current={selected ? "step" : undefined}
        style={{
          left: ((Math.min(end, marker.at) - first) / Math.max(1, end - first)) * 100 + "%",
        }}
        {...stylex.props(
          shared.focus,
          styles.marker,
          styles[marker.tone],
          selected && styles.selected,
        )}
        onClick={group.length === 1 ? () => seek(marker.target) : undefined}
      >
        {group.length > 1 ? group.length : marker.glyph}
      </button>
    );
    return group.length === 1 ? (
      trigger
    ) : (
      <Menu key={marker.at} trigger={trigger}>
        <MenuItems
          items={group.map((event, index) => ({
            id: String(index),
            title: event.label,
            ...(event.target === step && { icon: "check" as const }),
            disabled: !playback.canSeek,
            run: () => seek(event.target),
          }))}
        />
      </Menu>
    );
  });
}

function Scrubber({
  run,
  state,
  input,
}: {
  run: PlayRun;
  state: PlayState;
  input: RefObject<HTMLInputElement | null>;
}) {
  const editor = useEditor();
  const { first, end, step, playback } = state;
  const { requestedStep } = playback;
  const viewport = useRef<HTMLDivElement>(null);
  const { width: visible } = useSize(viewport);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState(0);
  const maxZoom = Math.max(1, Math.min(2048, ((end - first) * 36) / Math.max(1, visible)));
  const scale = Math.min(zoom, maxZoom);
  // The scroll viewport leaves half a marker at either end, including the slider thumb inset.
  const edge = 2 * TRACK_INSET;
  const width = Math.max(1, visible * scale - edge);
  const headX = edge + ((step - first) / Math.max(1, end - first)) * (width - edge);
  const anchor = useRef<number | null>(null);
  const setScale = (next: number, x: number) => {
    const el = viewport.current;
    if (!el) return;
    const target = Math.max(1, Math.min(maxZoom, next));
    if (target === scale) return;
    const fraction = (el.scrollLeft + x - edge) / Math.max(1, width - edge);
    anchor.current = fraction * (visible * target - 2 * edge) + edge - x;
    setZoom(target);
  };
  const zoomAtStep = (factor: number) => {
    const x = headX - offset;
    setScale(scale * factor, x >= 0 && x <= visible ? x : visible / 2);
  };
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    if (anchor.current !== null) {
      el.scrollLeft = anchor.current;
      anchor.current = null;
    } else if (scale > 1) {
      if (headX < el.scrollLeft || headX > el.scrollLeft + visible)
        el.scrollLeft = headX - visible / 2;
    }
    setOffset(el.scrollLeft);
  }, [headX, visible, scale]);
  const wheel = useEffectEvent((event: WheelEvent) => {
    if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      const { x, y } = normalizeWheelDelta(event);
      event.preventDefault();
      viewport.current!.scrollLeft += x || y;
      return;
    }
    event.preventDefault();
    setScale(
      scale * wheelZoomFactor(event),
      event.clientX - viewport.current!.getBoundingClientRect().left,
    );
  });
  useEffect(() => {
    const el = viewport.current!;
    const handle = (event: WheelEvent) => wheel(event);
    el.addEventListener("wheel", handle, { passive: false });
    return () => el.removeEventListener("wheel", handle);
  }, []);

  const { stepRate } = run;
  const seek = (to: number) => {
    if (!run.state.state.playback.canSeek) return;
    try {
      run.requestSeek(to);
    } catch (error) {
      editor.report(error);
    }
  };
  const onKey = (event: BaseUIEvent<KeyboardEvent<HTMLInputElement>>) => {
    const { key, code, shiftKey } = event;
    const back = key === "ArrowLeft" || code === "Comma";
    const forward = key === "ArrowRight" || code === "Period";
    if (
      event.defaultPrevented ||
      isComposing(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.currentTarget.ownerDocument.querySelector("[aria-modal=true][data-open]")
    ) {
      event.preventBaseUIHandler();
      return;
    }
    if (!back && !forward && key !== "Home" && key !== "End") return;
    event.preventBaseUIHandler();
    // Stop the range and workspace only when the transport owns this key.
    event.stopPropagation();
    event.preventDefault();
    if (key === "Home" || key === "End") seek(key === "Home" ? first : end);
    else if (back ? playback.canStepBackward : playback.canStepForward) {
      try {
        run.stepBy((back ? -1 : 1) * (shiftKey ? 10 : 1));
      } catch (error) {
        editor.report(error);
      }
    }
  };
  return (
    <div {...stylex.props(styles.arrangement)}>
      <div {...stylex.props(styles.heads)}>
        <div {...stylex.props(styles.tools)}>
          <IconButton
            small
            icon="minus"
            label={t.play.zoomOut}
            disabled={scale <= 1}
            onClick={() => zoomAtStep(0.5)}
          />
          <IconButton
            small
            icon="frame"
            label={t.play.fitTimeline}
            disabled={scale <= 1}
            onClick={() => setScale(1, 0)}
          />
          <IconButton
            small
            icon="plus"
            label={t.play.zoomIn}
            disabled={scale >= maxZoom}
            onClick={() => zoomAtStep(2)}
          />
        </div>
        <div {...stylex.props(styles.laneLabel)}>
          <Icon name="scene" size={14} />
          {t.play.sceneTrack}
        </div>
        <div {...stylex.props(styles.laneLabel)}>
          <Icon
            name={{ path: "M1.5 4h13v8h-13zM4 6.5h.1m2.5 0h.1m2.5 0h.1m2.5 0h.1M5 9.5h6" }}
            size={14}
          />
          {t.play.inputsTrack}
        </div>
        <div {...stylex.props(styles.laneLabel)}>
          <Icon name="timeline" size={14} />
          {t.play.eventsTrack}
        </div>
      </div>
      <div
        ref={viewport}
        data-play-viewport=""
        onScroll={(e) => setOffset(e.currentTarget.scrollLeft)}
        {...stylex.props(styles.viewport)}
      >
        <div
          data-play-scrubber=""
          style={{ width: visible ? width : undefined }}
          {...stylex.props(styles.timelineWrap, !playback.canSeek && styles.unavailable)}
        >
          <TimelineLanes
            state={state}
            stepRate={stepRate}
            width={width}
            offset={offset}
            visible={visible}
            seek={seek}
          />
          <div title={blockedReason(state, "canSeek") ?? undefined}>
            <Slider
              surface
              label={t.play.timeline}
              inputRef={input}
              onKeyDown={onKey}
              value={step}
              valueText={t.play.stepAt(step, formatStepTime(step, stepRate))}
              min={first}
              max={end}
              disabled={!playback.canSeek}
              style={styles.timeline}
              onDragStart={() => run.beginScrub()}
              onDragEnd={() => run.endScrub()}
              onChange={seek}
            />
          </div>
          <div
            data-play-head=""
            style={{ left: onTrack(step, first, end) }}
            {...stylex.props(styles.head)}
          >
            <div {...stylex.props(styles.cap)} />
          </div>
          {requestedStep !== null && requestedStep !== step && (
            <span
              data-play-target={requestedStep}
              role="img"
              aria-label={t.play.target(requestedStep)}
              style={{ left: onTrack(requestedStep, first, end) }}
              {...stylex.props(styles.head, styles.target)}
            />
          )}
          {playback.canSeek && (
            <ScrubberHover state={state} offset={offset} width={width} stepRate={stepRate} />
          )}
        </div>
      </div>
    </div>
  );
}

function Status({
  state,
  play,
  compact,
}: {
  state: PlayState;
  play: PlayService;
  compact: boolean;
}) {
  const { playback, drawError, step, divergedAt, sandboxError } = state;
  const fault = state.fault ?? state.recordedFault;
  const { phase, source, requestedStep, restriction } = playback;
  const warning =
    phase === "faulted" || phase === "blocked" || phase === "diverged" || drawError != null;
  const current =
    drawError != null
      ? t.play.drawFailed
      : compact && phase === "waiting"
        ? t.play.compactWaiting
        : t.play.phase[phase];
  const status = source === "attempt" ? `${t.play.attempt} · ${current}` : current;
  const problem = drawError ?? sandboxError ?? state.fault?.error;
  return (
    <Popover
      label={t.play.details}
      style={styles.details}
      trigger={
        <Button
          style={[styles.status, warning && styles.warning]}
          aria-label={`${status} · ${t.play.details}`}
          title={t.play.details}
        >
          <span role="status" data-play-status="" data-play-lifecycle={phase}>
            {status}
          </span>
          <Icon name="down" size={12} />
        </Button>
      }
    >
      {(close) => (
        <div {...stylex.props(styles.detailBody)}>
          <strong>
            {status} · {t.play.position} {step}
          </strong>
          {requestedStep !== null && <span>{t.play.target(requestedStep)}</span>}
          {fault && <span>{t.play.faulted(fault.step, fault.restoredStep)}</span>}
          {divergedAt !== null && <span>{t.play.diverged(divergedAt)}</span>}
          {restriction && <span>{redactReproString(restriction)}</span>}
          {problem != null && (
            <span>
              {redactReproString(problem instanceof Error ? problem.message : String(problem))}
            </span>
          )}
          {phase === "waiting" && <span>{t.play.waitingHelp}</span>}
          {phase === "blocked" && playback.canPlay && <span>{t.play.retryHelp}</span>}
          {warning && playback.canStepBackward && <span>{t.play.tryEarlier}</span>}
          {playback.canReturnLive && (
            <Button
              onClick={() => {
                close();
                play.returnToLive();
              }}
            >
              {t.play.returnLive}
            </Button>
          )}
          {!warning && <span>{t.play.watchHelp}</span>}
          <span {...stylex.props(shared.muted)}>{t.play.help}</span>
        </div>
      )}
    </Popover>
  );
}

export function Transport({
  play,
  run,
  display,
  recording,
}: {
  play: PlayService;
  run: PlayRun;
  display: React.ReactNode;
  recording: React.ReactNode;
}) {
  const editor = useEditor();
  const state = useStore(run.state, (value) => value);
  const speed = useStore(run.speedState, (value) => value.speed);
  const { step, first, end, mode, playback } = state;
  const host = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const { width } = useSize(host);
  const compact = width > 0 && width < 510;
  const stacked = width > 0 && width < 900;
  const separatePosition = width > 0 && width < 430;
  const narrow = width > 0 && width < 375;
  const time = formatStepTime(step, run.stepRate);
  useEffect(() => {
    if (mode === "paused" && input.current?.ownerDocument.activeElement?.closest("[data-game]")) {
      input.current.focus({ preventScroll: true });
    }
  }, [mode, input]);
  const move = (event: React.MouseEvent, action: () => void) => {
    if (event.detail > 0) input.current?.focus({ preventScroll: true });
    try {
      action();
    } catch (error) {
      editor.report(error);
    }
  };
  const origin = playback.source === "attempt";
  const reason = blockedReason(state, origin ? "canReturnOriginal" : "canTakeOver");
  const position = (
    <div
      data-play-position=""
      {...stylex.props(
        shared.number,
        styles.row,
        styles.position,
        compact && !separatePosition && styles.compactPosition,
        separatePosition && styles.apart,
      )}
    >
      <span data-play-steps="" title={t.play.position}>
        {t.play.steps(step, end)}
      </span>
      <span data-play-time="" title={t.play.time} {...stylex.props(styles.time)}>
        {time}
      </span>
    </div>
  );
  const speedControl = (
    <Select
      label={t.play.playSpeed}
      disabled={!playback.canChangeSpeed}
      value={speed}
      items={PLAY_SPEED_ITEMS}
      style={styles.speed}
      onChange={(next) => run.setSpeed(next)}
    />
  );
  return (
    <div
      role="group"
      aria-label={t.play.controls}
      data-play-debug-bar=""
      ref={host}
      {...stylex.props(styles.footer)}
    >
      <div {...stylex.props(stacked ? styles.inline : styles.row, styles.apart)}>
        <div
          data-play-summary=""
          {...stylex.props(styles.row, styles.apart, !stacked && styles.grow)}
        >
          <Status state={state} play={play} compact={compact} />
          {stacked && !separatePosition && position}
          <div {...stylex.props(styles.row)}>
            {!stacked && position}
            {compact && (
              <Menu trigger={<IconButton icon="timeline" label={t.play.controls} />}>
                <MenuItems
                  items={[
                    {
                      id: "first",
                      title: t.play.first,
                      hint: "Home",
                      disabled: !playback.canSeek,
                      run: () => run.requestSeek(first),
                    },
                    {
                      id: "last",
                      title: t.play.last,
                      hint: "End",
                      disabled: !playback.canSeek,
                      run: () => run.requestSeek(end),
                    },
                    ...PLAY_SPEED_ITEMS.map(({ value, title }) => ({
                      id: title,
                      title: `${t.play.playSpeed} ${title}`,
                      hint: speed === value ? "✓" : undefined,
                      disabled: !playback.canChangeSpeed,
                      run: () => run.setSpeed(value),
                    })),
                  ]}
                />
              </Menu>
            )}
            {display}
            {recording}
          </div>
        </div>
        {separatePosition && position}
        <div
          data-play-transport=""
          {...stylex.props(
            narrow ? styles.inline : styles.row,
            styles.apart,
            !stacked && styles.grow,
          )}
        >
          <div {...stylex.props(styles.row)}>
            {!compact && (
              <IconButton
                label={t.play.first}
                icon={FIRST_ICON}
                shortcut="Home"
                disabled={!playback.canSeek}
                tooltip={blockedReason(state, "canSeek") ?? t.play.first}
                onClick={(e) => move(e, () => run.requestSeek(first))}
              />
            )}
            <Button
              aria-label={t.play.stepBackward}
              style={styles.step}
              look="quiet"
              disabled={!playback.canStepBackward}
              title={blockedReason(state, "canStepBackward") ?? shortcutLabel("Shift+F10")}
              onClick={(e) => move(e, () => run.stepBy(-1))}
            >
              <Icon name={BACK_ICON} />
            </Button>
            <Button
              aria-label={playbackLabel(state)}
              data-play-toggle=""
              style={styles.play}
              icon={mode === "running" ? "pause" : "play"}
              disabled={!playback.canPlay}
              title={blockedReason(state, "canPlay") ?? "F9"}
              onClick={(e) => move(e, () => togglePause(run))}
            >
              {playbackLabel(state)}
            </Button>
            <Button
              aria-label={t.play.step}
              style={styles.step}
              look="quiet"
              disabled={!playback.canStepForward}
              title={blockedReason(state, "canStepForward") ?? "F10"}
              onClick={(e) => move(e, () => run.stepBy(1))}
            >
              <Icon name={{ path: "M6 3.5 10.5 8 6 12.5" }} />
            </Button>
            {!compact && (
              <IconButton
                label={t.play.last}
                icon="step"
                shortcut="End"
                disabled={!playback.canSeek}
                tooltip={blockedReason(state, "canSeek") ?? t.play.last}
                onClick={(e) => move(e, () => run.requestSeek(end))}
              />
            )}
            {!compact && speedControl}
          </div>
          <Button
            aria-label={origin ? t.play.returnOriginal : t.play.takeOver}
            icon={{ path: "M4 13V3m0 8c5 0 8-2 8-7m-3 2 3-3 3 3" }}
            style={styles.branch}
            disabled={reason !== null}
            title={reason ?? t.play.watchHelp}
            onClick={() => (origin ? play.returnToOriginal() : play.takeOver())}
          >
            {origin ? t.play.returnOriginal : t.play.takeOverShort}
          </Button>
        </div>
      </div>
      <Scrubber state={state} run={run} input={input} />
    </div>
  );
}
