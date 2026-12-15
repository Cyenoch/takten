import {
  read,
  type Reactive,
  Row,
  type BoxProps,
  Show,
  type UiChild,
  type UiNode,
  type Style,
  Text,
  type ControlSize,
} from "@takten/ui";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface BadgeProps extends BoxProps {
  /** Colour tone. Default "neutral". */
  readonly tone?: Reactive<BadgeTone>;
  /** Visual size. Default "sm". */
  readonly size?: ControlSize;
  /** Numeric count or short text shown when `children` is omitted. */
  readonly count?: Reactive<number | string | undefined>;
  /** Maximum numeric count before formatting as `${max}+`. Default 99. */
  readonly max?: number;
  /** Compact indicator dot without text. */
  readonly dot?: Reactive<boolean>;
}

const BADGE_TONES: Readonly<Record<BadgeTone, Style>> = {
  neutral: { background: "neutral", color: "text", borderColor: "border" },
  accent: { background: "accent", color: "onAccent", borderColor: "accent" },
  success: { background: "success", color: "onSuccess", borderColor: "success" },
  warning: { background: "warning", color: "onWarning", borderColor: "warning" },
  danger: { background: "danger", color: "onDanger", borderColor: "danger" },
};

const BADGE_METRICS: Readonly<
  Record<
    ControlSize,
    {
      readonly minHeight: number;
      readonly padX: number;
      readonly font: ControlSize;
      readonly dot: number;
    }
  >
> = {
  sm: { minHeight: 18, padX: 6, font: "sm", dot: 8 },
  md: { minHeight: 22, padX: 8, font: "sm", dot: 10 },
  lg: { minHeight: 26, padX: 10, font: "md", dot: 12 },
};

function formatBadgeCount(value: number | string | undefined, max: number): string {
  if (value === undefined) return "";
  if (typeof value === "number") {
    return value > max ? `${max}+` : String(value);
  }
  return value;
}

/** Compact status pill, counter badge, or notification dot. */
export function Badge(props: BadgeProps, children?: UiChild): UiNode {
  const {
    tone = "neutral",
    size = "sm",
    count,
    max = 99,
    dot,
    style,
    children: propChildren,
    ...rest
  } = props;
  const metrics = BADGE_METRICS[size];
  const isDot = () => Boolean(read(dot));
  const body = children ?? propChildren;
  const content: UiChild = Show(
    () => !isDot(),
    body !== undefined
      ? body
      : () =>
          Text(() => formatBadgeCount(read(count), max), {
            fontSize: metrics.font === "sm" ? "xs" : "sm",
            fontWeight: "bold",
            textWrap: "none",
            tabularNumbers: true,
          }),
  );

  return Row(
    {
      role: "status",
      shrink: 0,
      justify: "center",
      align: "center",
      radius: "full",
      borderWidth: 1,
      width: () => (isDot() ? metrics.dot : undefined),
      height: () => (isDot() ? metrics.dot : undefined),
      minWidth: () => (isDot() ? metrics.dot : metrics.minHeight),
      minHeight: () => (isDot() ? metrics.dot : metrics.minHeight),
      paddingX: () => (isDot() ? 0 : metrics.padX),
      ...rest,
      style: [() => BADGE_TONES[read(tone)], style].flat(),
    },
    content,
  );
}
