import {
  curveStops,
  easeNames,
  sampleCurve,
  type Curve,
  type CurveKey,
  type EaseName,
} from "@takten/tween";
import * as stylex from "@stylexjs/stylex";
import { useState } from "react";

import { Button, IconButton } from "./button";
import { FieldLabel, FieldList, FieldRow } from "./field";
import { Icon } from "./icon";
import { reachOf, withKey } from "./keys";
import { KeyTrack } from "./keyTrack";
import { Menu, MenuItems } from "./menu";
import { NumberField, type Drag } from "./numberField";
import { Choice } from "./picker";
import { color, size, space } from "./tokens.stylex";

const LIMIT = 10000;
const FLIP_HORIZONTAL_PATH = "M8 2.5v11M5.5 5 2.5 8l3 3V5zM10.5 5l3 3-3 3V5z";
const INVERT_VERTICAL_PATH = "M2.5 8h11M5 5.5 8 2.5l3 3H5zM5 10.5 8 13.5l3-3H5z";

export interface CurvePreset {
  readonly id: string;
  readonly title: string;
  readonly keys: Curve;
}

export const CURVE_PRESETS: readonly CurvePreset[] = [
  {
    id: "linear",
    title: "Linear",
    keys: [
      { t: 0, v: 0 },
      { t: 1, v: 1 },
    ],
  },
  {
    id: "easeIn",
    title: "Ease In",
    keys: [
      { t: 0, v: 0, ease: "cubicIn" },
      { t: 1, v: 1 },
    ],
  },
  {
    id: "easeOut",
    title: "Ease Out",
    keys: [
      { t: 0, v: 0, ease: "cubicOut" },
      { t: 1, v: 1 },
    ],
  },
  {
    id: "easeInOut",
    title: "Ease In-Out",
    keys: [
      { t: 0, v: 0, ease: "cubicInOut" },
      { t: 1, v: 1 },
    ],
  },
  {
    id: "bell",
    title: "Bell / Pulse",
    keys: [
      { t: 0, v: 0, ease: "sineOut" },
      { t: 0.5, v: 1, ease: "sineIn" },
      { t: 1, v: 0 },
    ],
  },
  {
    id: "constant",
    title: "Constant",
    keys: [{ t: 0, v: 1 }],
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
  track: { height: 72 },
  picture: { display: "block", width: "100%", height: "100%", overflow: "visible" },
  line: {
    fill: "none",
    stroke: color.accent,
    strokeWidth: 1.5,
    vectorEffect: "non-scaling-stroke",
  },
  level: { stroke: color.line, strokeWidth: 1, vectorEffect: "non-scaling-stroke" },
});

const roundTime = (t: number) => Number(Math.min(1, Math.max(0, t)).toFixed(3));
const roundValue = (v: number) => Number(v.toFixed(6));

/** Mirrors an easing across time (`1 - E(1 - s)`), swapping `*In` and `*Out`. */
function flipEase(ease: EaseName | undefined): EaseName | undefined {
  if (!ease || ease === "linear") return undefined;
  if (ease.endsWith("InOut") || ease.endsWith("OutIn")) return ease;
  if (ease.endsWith("In")) return `${ease.slice(0, -2)}Out` as EaseName;
  if (ease.endsWith("Out")) return `${ease.slice(0, -3)}In` as EaseName;
  return ease;
}

/** The line from 0 to 1 as the game follows it. */
function pointsOf(curve: Curve): readonly (readonly [t: number, v: number])[] {
  const stops = [0, ...curveStops(curve).filter((t) => t > 0 && t < 1), 1];
  return stops.map((t) => [t, sampleCurve(curve, t)] as const);
}

/** Always with 0 and 1, so that a factor of 1 is at the same place in every curve that does not go beyond. */
const rangeOf = (curve: Curve): readonly [low: number, high: number] => {
  const values = [...pointsOf(curve).map(([, v]) => v), ...curve.map(({ v }) => v)];
  return [Math.min(0, ...values), Math.max(1, ...values)];
};

/** Returns a new curve mirrored horizontally across `[0, 1]` without mutating the source curve. */
export function flipCurveHorizontal(curve: Curve): Curve {
  const last = curve.length - 1;
  return curve
    .map((_, i) => {
      const source = curve[last - i] as CurveKey;
      const prevSegment = i < last ? curve[last - i - 1] : undefined;
      const eased = i < last ? flipEase(prevSegment?.ease) : undefined;
      const t = roundTime(1 - source.t);
      return eased !== undefined ? { t, v: source.v, ease: eased } : { t, v: source.v };
    })
    .sort((a, b) => a.t - b.t);
}

/** Returns a new curve inverted vertically across `[0, 1]` or keyframe `[min, max]` without mutating the source curve. */
export function invertCurveVertical(curve: Curve): Curve {
  if (curve.length === 0) return [];
  const values = curve.map((key) => key.v);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const sum = min >= 0 && max <= 1 ? 1 : min + max;
  return curve.map((key) => {
    const v = roundValue(sum - key.v);
    return key.ease !== undefined && key.ease !== "linear"
      ? { t: key.t, v, ease: key.ease }
      : { t: key.t, v };
  });
}

export interface CurveWords {
  /** Also the name of a key, with its numbers. */
  readonly time: string;
  readonly value: string;
  readonly ease: string;
  easeOf(name: EaseName): string;
  /** No easing has what was typed in its name. */
  readonly noEase: string;
}

/** A value over a time from 0 to 1. */
export function CurveInput({
  label,
  words,
  value,
  readOnly = false,
  onChange,
  onDrag,
}: {
  readonly label: string;
  readonly words: CurveWords;
  /** At least one key, in ascending `t`. */
  readonly value: Curve;
  readonly readOnly?: boolean;
  onChange(value: Curve): void;
  onDrag(): Drag<Curve>;
}) {
  const [wanted, choose] = useState(0);
  /** What is at the bottom and the top, while a key is dragged. */
  const [held, hold] = useState<readonly [number, number] | null>(null);
  const [low, high] = held ?? rangeOf(value);
  const chosen = Math.min(wanted, value.length - 1);
  const key = value[chosen] as CurveKey;
  const next = value[chosen + 1];
  const ease = key.ease ?? "linear";
  const topOf = (v: number) => (high - v) / (high - low);
  const points = pointsOf(value);
  const [min, max] = reachOf(value, chosen);

  const field = (name: "t" | "v") => ({
    onChange: (n: number) => onChange(withKey(value, chosen, { ...key, [name]: n })),
    onDrag: (): Drag<number> => {
      const drag = onDrag();
      return {
        ...drag,
        update: (n) => drag.update(withKey(value, chosen, { ...key, [name]: n })),
      };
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
              items={CURVE_PRESETS.map((preset) => ({
                id: preset.id,
                title: preset.title,
                run: () => {
                  choose(0);
                  onChange(preset.keys.map((item) => ({ ...item })));
                },
              }))}
            />
          </Menu>
          <div {...stylex.props(styles.tools)}>
            <IconButton
              small
              icon={{ path: FLIP_HORIZONTAL_PATH }}
              label="Flip horizontal"
              onClick={() => {
                choose(value.length - 1 - chosen);
                onChange(flipCurveHorizontal(value));
              }}
            />
            <IconButton
              small
              icon={{ path: INVERT_VERTICAL_PATH }}
              label="Invert vertical"
              onClick={() => onChange(invertCurveVertical(value))}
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
        nameOf={({ t, v }) => `${words.time} ${t}, ${words.value} ${v}`}
        topOf={({ v }) => topOf(v)}
        move={(from, right, up) => ({
          ...from,
          t: from.t + right,
          v: Number((from.v + up * (high - low)).toFixed(3)),
        })}
        create={(t) => ({ t, v: Number(sampleCurve(value, t).toFixed(3)) })}
        onChoose={choose}
        onChange={onChange}
        onDrag={() => {
          const drag = onDrag();
          hold([low, high]);
          return {
            update: drag.update,
            commit() {
              hold(null);
              drag.commit();
            },
            bail() {
              hold(null);
              drag.bail();
            },
          };
        }}
      >
        <svg {...stylex.props(styles.picture)} viewBox="0 0 1 1" preserveAspectRatio="none">
          {[0, 1].map((v) => (
            <line
              key={v}
              x1={0}
              x2={1}
              y1={topOf(v)}
              y2={topOf(v)}
              {...stylex.props(styles.level)}
            />
          ))}
          <polyline
            points={points.map(([t, v]) => `${t},${topOf(v)}`).join(" ")}
            {...stylex.props(styles.line)}
          />
        </svg>
      </KeyTrack>
      {!readOnly && (
        <FieldList>
          <FieldRow>
            <NumberField
              label={words.time}
              value={key.t}
              min={min}
              max={max}
              step={0.01}
              {...field("t")}
            />
          </FieldRow>
          <FieldRow>
            <NumberField
              label={words.value}
              value={key.v}
              min={-LIMIT}
              max={LIMIT}
              step={0.01}
              {...field("v")}
            />
          </FieldRow>
          {next && (
            <FieldRow>
              <FieldLabel>{words.ease}</FieldLabel>
              <Choice
                label={words.ease}
                shown={words.easeOf(ease)}
                items={easeNames.map((id) => ({ id, title: words.easeOf(id) }))}
                empty={words.noEase}
                current={ease}
                onPick={(id) => {
                  const { ease: _, ...plain } = key;
                  const picked = id as EaseName;
                  onChange(
                    value.with(chosen, picked === "linear" ? plain : { ...plain, ease: picked }),
                  );
                }}
              />
            </FieldRow>
          )}
        </FieldList>
      )}
    </div>
  );
}
