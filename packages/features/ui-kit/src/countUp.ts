import {
  type Reactive,
  animated,
  type Timing,
  Text,
  type TextProps,
  type UiTextNode,
} from "@takten/ui";

export interface CountUpProps extends TextProps {
  readonly value: Reactive<number>;
  /** Default: whole numbers. */
  readonly format?: (value: number) => string;
  /** Default: 0.4 s, slowing down. */
  readonly count?: Timing;
}

/** A number that runs to its new value. Its digits are equally wide, so it does not jitter. */
export function CountUp(props: CountUpProps): UiTextNode {
  const { value, format = (v) => String(Math.round(v)), count, ...text } = props;
  const shown = animated(value, count ?? { duration: 0.4, ease: "cubicOut" });
  return Text(() => format(shown()), { tabularNumbers: true, ...text });
}
