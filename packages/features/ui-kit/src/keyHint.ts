import {
  computed,
  read,
  signal,
  type Reactive,
  Row,
  type BoxProps,
  For,
  Show,
  useUi,
  type UiChild,
  Icon,
  type IconName,
  type IconShape,
  type FocusChannel,
  type UiNode,
  Text,
  type ControlSize,
  type InputDevice,
} from "@takten/ui";

export type KeyHintDevice = InputDevice;

export interface KeyHintBinding {
  readonly label?: string;
  readonly icon?: IconName | IconShape;
}

export interface KeyHintProps extends Omit<BoxProps, "label" | "children"> {
  /** Action identifier (e.g. `"jump"`, `"confirm"`). */
  readonly action?: string;
  /** Descriptive action label displayed next to the keycap badge. */
  readonly label?: Reactive<string | undefined>;
  /** Per-device keycap label or icon overrides. */
  readonly keys?: Partial<Record<KeyHintDevice, string | KeyHintBinding>>;
  /** Explicit device override. Defaults to the owning seat's device or `ui.inputDevice`. */
  readonly device?: Reactive<KeyHintDevice>;
  /** Custom fallback resolver when `keys` does not specify the active device. */
  readonly resolve?: (
    action: string,
    device: KeyHintDevice,
    channel?: FocusChannel,
  ) => string | KeyHintBinding | undefined;
  /** Visual size. Default "sm". */
  readonly size?: ControlSize;
  readonly children?: UiChild;
}

const CAP_SIZE: Readonly<
  Record<
    ControlSize,
    {
      readonly h: number;
      readonly padX: number;
      readonly font: "xs" | "sm" | "md";
      readonly icon: number;
    }
  >
> = {
  sm: { h: 22, padX: 6, font: "xs", icon: 14 },
  md: { h: 26, padX: 8, font: "sm", icon: 16 },
  lg: { h: 32, padX: 10, font: "md", icon: 20 },
};

function normalizeBinding(
  raw: string | { readonly label?: string; readonly icon?: string | IconShape } | undefined,
  action: string | undefined,
): KeyHintBinding {
  if (typeof raw === "string") return { label: raw };
  if (raw && (raw.label !== undefined || raw.icon !== undefined)) {
    return {
      ...(raw.label !== undefined && { label: raw.label }),
      ...(raw.icon !== undefined && { icon: raw.icon as IconName | IconShape }),
    };
  }
  return { label: action ?? "" };
}

/** Device-reactive key/button prompt badge with an optional action label. */
export function KeyHint(props: KeyHintProps, children?: UiChild): UiNode {
  const {
    action,
    label,
    keys,
    device,
    resolve,
    size = "sm",
    style,
    ref,
    children: propChildren,
    ...rest
  } = props;
  const ui = useUi();
  const m = CAP_SIZE[size];
  const root = signal<UiNode | undefined>(undefined);
  const binding = computed<KeyHintBinding>(() => {
    const node = root();
    const channel = node && ui.focusChannelFor(node);
    const seatDevice = channel?.inputDevice();
    const dev = device !== undefined ? read(device) : (seatDevice?.kind ?? ui.inputDevice());
    const direct = keys?.[dev];
    if (direct !== undefined) return normalizeBinding(direct, action);
    if (action !== undefined) {
      const resolved = resolve?.(action, dev, channel) ?? ui.resolveKey?.(action, dev, channel);
      if (resolved !== undefined) return normalizeBinding(resolved, action);
    }
    return normalizeBinding(undefined, action);
  });

  const extra = children ?? propChildren;
  const cap = Row(
    {
      minWidth: m.h,
      height: m.h,
      paddingX: m.padX,
      justify: "center",
      align: "center",
      radius: "sm",
      background: "neutral",
      borderWidth: 1,
      borderColor: "borderStrong",
      shrink: 0,
    },
    [
      Show(
        () => binding().icon,
        (icon) => Icon({ name: icon, size: m.icon, color: "text" }),
      ),
      Show(
        () => (binding().icon === undefined ? binding().label : undefined),
        (text) =>
          Text(text, {
            fontSize: m.font,
            fontWeight: "bold",
            textWrap: "none",
            color: "text",
          }),
      ),
    ],
  );

  return Row(
    {
      gap: "xs",
      align: "center",
      shrink: 0,
      ...rest,
      style,
      ref(node) {
        root.set(node);
        ref?.(node);
      },
    },
    [
      cap,
      extra !== undefined
        ? extra
        : label !== undefined
          ? Show(
              () => read(label),
              (text) => Text(text, { fontSize: m.font, color: "textMuted", textWrap: "none" }),
            )
          : undefined,
    ],
  );
}

export interface KeyHintItem {
  readonly action?: string;
  readonly label: Reactive<string>;
  readonly keys?: Partial<Record<KeyHintDevice, string | KeyHintBinding>>;
  readonly onPress?: () => void;
}

export interface KeyHintBarProps extends BoxProps {
  readonly items: Reactive<readonly KeyHintItem[]>;
  readonly device?: Reactive<KeyHintDevice>;
  readonly resolve?: KeyHintProps["resolve"];
  readonly size?: ControlSize;
}

/** Horizontal bar of device-reactive `KeyHint` prompts. */
export function KeyHintBar(props: KeyHintBarProps): UiNode {
  const { items, device, resolve, size = "sm", ...rest } = props;
  return Row(
    {
      gap: "md",
      wrap: true,
      align: "center",
      shrink: 0,
      ...rest,
    },
    For(items, (item) =>
      KeyHint({
        ...(item().action !== undefined && { action: item().action }),
        label: () => read(item().label),
        ...(item().keys !== undefined && { keys: item().keys }),
        ...(device !== undefined && { device }),
        ...(resolve !== undefined && { resolve }),
        size,
        ...(item().onPress !== undefined && { onPress: item().onPress }),
      }),
    ),
  );
}
