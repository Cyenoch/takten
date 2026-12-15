import { colorText, parseColor } from "@takten/math";
import { sampleGradient, type ColorStop } from "@takten/tween";
import * as stylex from "@stylexjs/stylex";
import { useState } from "react";

import { Button, IconButton } from "./button";
import { ColorInput } from "./colorInput";
import { FieldLabel, FieldList, FieldRow } from "./field";
import { Icon } from "./icon";
import { reachOf, withKey } from "./keys";
import { KeyTrack } from "./keyTrack";
import { Menu, MenuItems } from "./menu";
import { NumberField, type Drag } from "./numberField";
import { size, space } from "./tokens.stylex";

/** Pieces the bar is drawn with, because a browser mixes transparent colours in another way than the game. */
const PIECES = 32;
const REVERSE_PATH = "M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13";
const DISTRIBUTE_PATH = "M3 3v10M8 4.5v7M13 3v10";

export interface GradientPreset {
  readonly id: string;
  readonly title: string;
  readonly stops: readonly ColorStop[];
}

export const GRADIENT_PRESETS: readonly GradientPreset[] = [
  {
    id: "whiteToTransparent",
    title: "White to Transparent",
    stops: [
      { t: 0, color: "#ffffff" },
      { t: 1, color: "#ffffff00" },
    ],
  },
  {
    id: "warmGlow",
    title: "Warm Glow",
    stops: [
      { t: 0, color: "#fff3cc" },
      { t: 0.5, color: "#ffb54a" },
      { t: 1, color: "#c0392b00" },
    ],
  },
  {
    id: "coolSky",
    title: "Cool Sky",
    stops: [
      { t: 0, color: "#e0f7ff" },
      { t: 0.5, color: "#38bdd2" },
      { t: 1, color: "#123456" },
    ],
  },
  {
    id: "sunset",
    title: "Sunset",
    stops: [
      { t: 0, color: "#ffcf70" },
      { t: 0.5, color: "#ff5e62" },
      { t: 1, color: "#4a1942" },
    ],
  },
  {
    id: "monochrome",
    title: "Monochrome",
    stops: [
      { t: 0, color: "#000000" },
      { t: 1, color: "#ffffff" },
    ],
  },
];

const styles = stylex.create({
  input: { display: "grid", gap: size.field, minWidth: 0 },
  toolbar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s,
    userSelect: "none",
  },
  tools: { display: "flex", alignItems: "center", gap: space.xs },
  presetBtn: { height: 20, paddingInline: space.m, fontSize: size.small },
  track: { height: 14 },
  /** Shows through where the colours are transparent. */
  checks: {
    height: "100%",
    borderRadius: 3,
    overflow: "hidden",
    backgroundImage: "repeating-conic-gradient(#8a8a8a 0 25%, #c4c4c4 0 50%)",
    backgroundSize: "10px 10px",
  },
  colors: (image: string) => ({ height: "100%", backgroundImage: image }),
});

/** `#rrggbb` while it is opaque, like files are written by hand. */
const shortest = (text: string) =>
  text.length === 9 && text.endsWith("ff") ? text.slice(0, 7) : text;

const roundStop = (t: number) => Number(Math.min(1, Math.max(0, t)).toFixed(3));

/** Mirrors stop positions across `[0, 1]` and returns a new stably sorted array. */
export function reverseGradientStops(stops: readonly ColorStop[]): readonly ColorStop[] {
  return stops
    .map((stop, index) => ({
      stop: { ...stop, t: roundStop(1 - stop.t) },
      order: stops.length - 1 - index,
    }))
    .sort((a, b) => a.stop.t - b.stop.t || a.order - b.order)
    .map((entry) => entry.stop);
}

/** Spaces stops uniformly at `i / (n - 1)` for `n >= 2`; safe no-op for `n < 2`. */
export function distributeGradientStops(stops: readonly ColorStop[]): readonly ColorStop[] {
  if (stops.length < 2) return stops;
  const last = stops.length - 1;
  return stops.map((stop, i) => ({
    ...stop,
    t: roundStop(i / last),
  }));
}

export interface GradientWords {
  readonly time: string;
  readonly color: string;
  readonly alpha: string;
}

/** Colours over a time from 0 to 1. */
export function GradientInput({
  label,
  words,
  value,
  readOnly = false,
  onChange,
  onDrag,
}: {
  readonly label: string;
  readonly words: GradientWords;
  /** At least one stop, in ascending `t`. */
  readonly value: readonly ColorStop[];
  readonly readOnly?: boolean;
  onChange(value: readonly ColorStop[]): void;
  onDrag(): Drag<readonly ColorStop[]>;
}) {
  const [wanted, choose] = useState(0);
  const chosen = Math.min(wanted, value.length - 1);
  const stop = value[chosen] as ColorStop;
  const gradient = {
    t: value.map(({ t }) => t),
    colors: value.map((s) => parseColor(s.color)),
  };
  const colorAt = (t: number) => colorText(sampleGradient(gradient, t), true);
  const pieces = Array.from({ length: PIECES + 1 }, (_, i) => colorAt(i / PIECES));
  const [min, max] = reachOf(value, chosen);

  const field = <T,>(change: (next: T) => ColorStop) => ({
    onChange: (next: T) => onChange(withKey(value, chosen, change(next))),
    onDrag: (): Drag<T> => {
      const drag = onDrag();
      return { ...drag, update: (next) => drag.update(withKey(value, chosen, change(next))) };
    },
  });
  return (
    <div {...stylex.props(styles.input)}>
      {!readOnly && (
        <div {...stylex.props(styles.toolbar)}>
          <Menu
            trigger={
              <Button look="plain" aria-label={`${label} presets`} style={styles.presetBtn}>
                Presets
                <Icon name="down" size={12} />
              </Button>
            }
          >
            <MenuItems
              items={GRADIENT_PRESETS.map((preset) => ({
                id: preset.id,
                title: preset.title,
                run: () => {
                  choose(0);
                  onChange(preset.stops.map((item) => ({ ...item })));
                },
              }))}
            />
          </Menu>
          <div {...stylex.props(styles.tools)}>
            <IconButton
              small
              icon={{ path: REVERSE_PATH }}
              label="Reverse gradient"
              onClick={() => {
                choose(value.length - 1 - chosen);
                onChange(reverseGradientStops(value));
              }}
            />
            <IconButton
              small
              icon={{ path: DISTRIBUTE_PATH }}
              label="Distribute evenly"
              disabled={value.length < 2}
              onClick={() => {
                if (value.length < 2) return;
                onChange(distributeGradientStops(value));
              }}
            />
          </div>
        </div>
      )}
      <KeyTrack
        label={label}
        keys={value}
        chosen={chosen}
        readOnly={readOnly}
        style={styles.track}
        nameOf={(s) => `${words.time} ${s.t}, ${words.color} ${s.color}`}
        topOf={() => 0.5}
        move={(from, right) => ({ ...from, t: from.t + right })}
        create={(t) => ({ t, color: shortest(colorAt(t)) })}
        onChoose={choose}
        onChange={onChange}
        onDrag={onDrag}
      >
        <div {...stylex.props(styles.checks)}>
          <div
            {...stylex.props(styles.colors(`linear-gradient(to right, ${pieces.join(", ")})`))}
          />
        </div>
      </KeyTrack>
      {!readOnly && (
        <FieldList>
          <FieldRow>
            <NumberField
              label={words.time}
              value={stop.t}
              min={min}
              max={max}
              step={0.01}
              {...field((t: number) => ({ ...stop, t }))}
            />
          </FieldRow>
          <FieldRow>
            <FieldLabel>{words.color}</FieldLabel>
            <ColorInput
              label={words.color}
              alphaLabel={words.alpha}
              value={colorText(parseColor(stop.color), true)}
              {...field((next: string) => ({ ...stop, color: shortest(next) }))}
            />
          </FieldRow>
        </FieldList>
      )}
    </div>
  );
}
