import { v2 } from "@takten/math";

import {
  computed,
  read,
  type Reactive,
  Box,
  createInteraction,
  Row,
  type BoxProps,
  useTouchSize,
  Icon,
  type UiNode,
  type UiPointerEvent,
  type Color,
  type Style,
  Text,
} from "@takten/ui";
import { FOCUS_RING, NO_RING } from "@takten/ui/compose";
import { Button, DISABLED } from "./button";
import { partStyle, type PartStyle, type ProgressBarState } from "./skin";
import { useValue, type ValueProps } from "./value";

export interface RangeProps {
  /** Default 0. */
  readonly min?: number;
  /** Default 1. */
  readonly max?: number;
  /** Values are `min` plus a multiple of this. Default: a twentieth of the range for keys, none for dragging. */
  readonly step?: number;
}

/** Steps are counted, not added up, so 0.1 + 0.1 + 0.1 is 0.3. */
function snap(value: number, min: number, max: number, step: number | undefined): number {
  const inside = v2.clamp(value, min, max);
  if (!step) return inside;
  const stepped = min + Math.round((inside - min) / step) * step;
  return v2.clamp(Number(stepped.toFixed(10)), min, max);
}

export interface SliderProps extends BoxProps, ValueProps<number>, RangeProps {
  /** What to announce for a value. Default: the number. */
  readonly format?: (value: number) => string;
  /** When it is let go, unlike `onChange`, which follows the finger. */
  readonly onCommit?: (value: number) => void;
}

const THUMB = 22;

export function Slider(props: SliderProps): UiNode {
  const { value, onChange, min = 0, max = 1, step, format, onCommit, ...rest } = props;
  if (!(max > min)) throw new Error(`[ui] Slider: max (${max}) must be greater than min (${min})`);
  const current = useValue({ value, ...(onChange && { onChange }) });
  const interaction = createInteraction();
  const touch = useTouchSize();
  const share = computed(() => (v2.clamp(current.get(), min, max) - min) / (max - min));
  const change = (next: number) => {
    const snapped = snap(next, min, max, step);
    if (snapped !== current.get()) current.set(snapped);
  };
  const follow = (e: UiPointerEvent) => {
    const width = e.current.box.width - THUMB;
    change(min + v2.clamp((e.local().x - THUMB / 2) / Math.max(1, width), 0, 1) * (max - min));
  };
  const node = Row(
    {
      role: "slider",
      minHeight: 44,
      leastSize: () => touch(0),
      minWidth: 120,
      paddingX: THUMB / 2,
      disabledStyle: DISABLED,
      ...rest,
      interaction,
      onPointerDown(e) {
        e.capture();
        interaction.pressed.set(true);
        follow(e);
      },
      onPointerMove: follow,
      onPointerUp() {
        interaction.pressed.set(false);
        onCommit?.(current.get());
      },
      onPointerCancel: () => interaction.pressed.set(false),
      onNavigate(direction) {
        if (direction !== "left" && direction !== "right") return false;
        const by = step ?? (max - min) / 20;
        change(current.get() + (direction === "right" ? by : -by));
        onCommit?.(current.get());
        return true;
      },
    },
    Box(
      {
        grow: 1,
        height: 8,
        radius: "full",
        background: "sunken",
        borderWidth: 1,
        borderColor: "borderStrong",
      },
      [
        Box({
          position: "absolute",
          left: -1,
          top: -1,
          height: 8,
          radius: "full",
          background: "accent",
          width: () => `${share() * 100}%` as const,
        }),
        Box({
          position: "absolute",
          top: (6 - THUMB) / 2,
          marginLeft: -THUMB / 2,
          left: () => `${share() * 100}%` as const,
          width: THUMB,
          height: THUMB,
          radius: "full",
          background: "text",
          shadow: "sm",
          transition: "fast",
          scale: () => (interaction.pressed() ? 1.2 : interaction.hovered() ? 1.08 : 1),
          style: () => (interaction.focused() ? FOCUS_RING : NO_RING),
        }),
      ],
    ),
  );
  node.valueText = () => (format ? format(current.get()) : String(current.get()));
  return node;
}

export type Tone = "accent" | "danger" | "success" | "warning";

export interface ProgressBarProps extends BoxProps {
  /** 0 to 1. */
  readonly value: Reactive<number>;
  readonly tone?: Reactive<Tone>;
  readonly fill?: Reactive<Color>;
  /**
   * Leaves a paler part behind that catches up with a loss, so a hit can be read after it happened.
   * Default false.
   */
  readonly trail?: boolean;
  /** Default "normal". Use "none" for values that change every frame. */
  readonly motion?: "none" | "fast" | "normal" | "slow";
  /** The side where it starts. Default "left". */
  readonly from?: BoxProps["revealFrom"];
  /** The looks of its parts here, instead of the theme's `"progressbar.*"` parts. */
  readonly skin?: {
    readonly track?: PartStyle<ProgressBarState>;
    readonly fill?: PartStyle<ProgressBarState>;
    readonly trail?: PartStyle<ProgressBarState>;
  };
}

const PROGRESSBAR_TRACK_BASE: Style = { height: 10, radius: "full" };
const PROGRESSBAR_TRACK: Style = { ...PROGRESSBAR_TRACK_BASE, background: "sunken" };
const PROGRESSBAR_TRAIL: Style = {
  radius: "full",
  background: "text/60",
  transition: { duration: "slow", delay: 0.25 },
};

export function ProgressBar(props: ProgressBarProps): UiNode {
  const { value, tone, fill, trail, motion = "normal", from, skin, style, ...rest } = props;
  const share = computed(() => v2.clamp(read(value), 0, 1));
  const state = (): ProgressBarState => ({
    value: share(),
    tone: read(tone) ?? "accent",
    trail: Boolean(trail),
  });
  const fillFallback: PartStyle<ProgressBarState> =
    typeof tone === "function"
      ? () => ({ radius: "full", background: tone(), transition: motion })
      : { radius: "full", background: tone ?? "accent", transition: motion };
  const fillOverride =
    fill === undefined
      ? []
      : [typeof fill === "function" ? () => ({ background: fill() }) : { background: fill }];
  const part = (extra: BoxProps) =>
    Box({
      position: "absolute",
      left: 0,
      top: 0,
      bottom: 0,
      right: 0,
      reveal: share,
      ...(from && { revealFrom: from }),
      ...extra,
    });
  const node = Box(
    {
      role: "progressbar",
      ...rest,
      style: [
        PROGRESSBAR_TRACK_BASE,
        partStyle(["progressbar.track"], skin?.track, PROGRESSBAR_TRACK, state),
        style,
      ].flat(),
    },
    [
      trail &&
        part({
          style: [
            { radius: "full", transition: { duration: "slow", delay: 0.25 } },
            partStyle(["progressbar.trail"], skin?.trail, PROGRESSBAR_TRAIL, state),
          ],
        }),
      part({
        style: [
          { radius: "full", transition: motion },
          partStyle(["progressbar.fill"], skin?.fill, fillFallback, state),
          ...fillOverride,
        ],
      }),
    ],
  );
  node.valueText = () => `${Math.round(share() * 100)}%`;
  return node;
}

export interface NumberInputProps extends BoxProps, ValueProps<number>, RangeProps {
  /** Default: the number. */
  readonly format?: (value: number) => string;
}

/** A number with buttons to make it smaller and larger. */
export function NumberInput(props: NumberInputProps): UiNode {
  const { value, onChange, min = -Infinity, max = Infinity, step = 1, format, ...rest } = props;
  const current = useValue({ value, ...(onChange && { onChange }) });
  const interaction = createInteraction();
  const by = (steps: number) => {
    const next = v2.clamp(Number((current.get() + steps * step).toFixed(10)), min, max);
    if (next !== current.get()) current.set(next);
  };
  const label = () => (format ? format(current.get()) : String(current.get()));
  const button = (icon: "minus" | "plus", steps: number, atEnd: () => boolean) =>
    Button(
      {
        variant: "ghost",
        focusable: false,
        paddingX: 0,
        disabled: atEnd,
        onPress: () => by(steps),
      },
      Icon({ name: icon }),
    );
  const node = Row(
    {
      role: "spinbutton",
      radius: "md",
      background: "sunken",
      borderWidth: 1,
      borderColor: "borderStrong",
      alignSelf: "start",
      transition: "fast",
      disabledStyle: DISABLED,
      ...rest,
      style: [NO_RING, () => (interaction.focused() ? FOCUS_RING : {}), rest.style].flat(),
      interaction,
      onNavigate(direction) {
        if (direction !== "left" && direction !== "right") return false;
        by(direction === "right" ? 1 : -1);
        return true;
      },
    },
    [
      button("minus", -1, () => current.get() <= min),
      Text(label, { minWidth: 48, textAlign: "center" }),
      button("plus", 1, () => current.get() >= max),
    ],
  );
  node.valueText = label;
  return node;
}
