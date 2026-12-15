import {
  createContext,
  createSelector,
  read,
  useContext,
  type ReadSignal,
  Box,
  createInteraction,
  Row,
  type BoxProps,
  Provide,
  useTouchSize,
  type Content,
  type UiChild,
  Icon,
  type Interaction,
  type UiNode,
  type Style,
} from "@takten/ui";
import { FOCUS_RING, NO_RING } from "@takten/ui/compose";
import { DISABLED } from "./button";
import { partStyle, type PartStyle, type ToggleState } from "./skin";
import { useValue, type ValueProps } from "./value";

export interface ToggleProps extends BoxProps, ValueProps<boolean> {
  /** The looks of its parts here, instead of the theme's `"toggle.*"` parts. */
  readonly skin?: {
    readonly root?: PartStyle<ToggleState>;
    readonly track?: PartStyle<ToggleState>;
    readonly thumb?: PartStyle<ToggleState>;
  };
}

export interface CheckboxProps extends BoxProps, ValueProps<boolean> {}

/** A mark and its label; pressing either works. */
function control(
  props: BoxProps,
  label: UiChild,
  role: string,
  onPress: () => void,
  valueText: () => string,
  mark: (interaction: Interaction) => UiChild,
  interaction: Interaction = props.interaction ?? createInteraction(),
  defaultDisabledStyle: Style | undefined = DISABLED,
): UiNode {
  const touch = useTouchSize();
  const node = Row(
    {
      role,
      gap: "sm",
      minHeight: 44,
      leastSize: () => touch(0),
      shrink: 0,
      alignSelf: "start",
      ...(defaultDisabledStyle !== undefined && { disabledStyle: defaultDisabledStyle }),
      ...props,
      interaction,
      onPress() {
        onPress();
        props.onPress?.();
      },
    },
    [mark(interaction), label],
  );
  node.valueText = valueText;
  return node;
}

/** The ring sits on the mark, not around the label. */
const ring = (interaction: Interaction) => () => (interaction.focused() ? FOCUS_RING : NO_RING);

const TOGGLE_TRACK_BASE: Style = { width: 46, height: 28, radius: "full", transition: "fast" };
const TOGGLE_THUMB_BASE: Style = {
  position: "absolute",
  left: 3,
  top: 3,
  width: 18,
  height: 18,
  radius: "full",
  transition: "fast",
};

const TOGGLE_ROOT = (s: ToggleState): Style => (s.disabled ? DISABLED : {});
const TOGGLE_TRACK = (s: ToggleState): Style => ({
  ...TOGGLE_TRACK_BASE,
  borderWidth: 2,
  borderColor: s.checked ? "accent" : "borderStrong",
  background: s.checked ? "accent" : "sunken",
  ...(s.focused && FOCUS_RING),
});
const TOGGLE_THUMB = (s: ToggleState): Style => ({
  ...TOGGLE_THUMB_BASE,
  x: s.checked ? 18 : 0,
  scale: s.pressed ? 1.15 : 1,
  background: s.checked ? "onAccent" : "borderStrong",
});

/** A switch that takes effect at once. */
export function Toggle(props: ToggleProps, label?: UiChild): UiNode {
  const { value, onChange, skin, children, style, ...rest } = props;
  const on = useValue({ value, ...(onChange && { onChange }) });
  const interaction = rest.interaction ?? createInteraction();
  const state = (): ToggleState => ({
    checked: on.get(),
    focused: interaction.focused(),
    hovered: interaction.hovered(),
    pressed: interaction.pressed(),
    disabled: Boolean(read(rest.disabled)),
  });
  return control(
    {
      ...rest,
      style: [partStyle(["toggle.root"], skin?.root, TOGGLE_ROOT, state), style].flat(),
    },
    label ?? children,
    "switch",
    () => on.set(!on.get()),
    () => (on.get() ? "on" : "off"),
    () =>
      Box(
        {
          shrink: 0,
          style: [
            NO_RING,
            TOGGLE_TRACK_BASE,
            partStyle(["toggle.track"], skin?.track, TOGGLE_TRACK, state),
          ],
        },
        Box({
          style: [
            TOGGLE_THUMB_BASE,
            () => ({ x: on.get() ? 18 : 0 }),
            partStyle(["toggle.thumb"], skin?.thumb, TOGGLE_THUMB, state),
          ],
        }),
      ),
    interaction,
    undefined,
  );
}

/** A choice that is part of a form or list. */
export function Checkbox(props: CheckboxProps, label?: UiChild): UiNode {
  const { value, onChange, children, ...rest } = props;
  const on = useValue({ value, ...(onChange && { onChange }) });
  return control(
    rest,
    label ?? children,
    "checkbox",
    () => on.set(!on.get()),
    () => (on.get() ? "on" : "off"),
    (interaction) =>
      Box(
        {
          display: "stack",
          justify: "center",
          align: "center",
          width: 24,
          height: 24,
          shrink: 0,
          radius: "sm",
          borderWidth: 2,
          transition: "fast",
          borderColor: () => (on.get() ? "accent" : "borderStrong"),
          background: () => (on.get() ? "accent" : "sunken"),
          scale: () => (interaction.pressed() ? 0.92 : 1),
          style: ring(interaction),
        },
        Icon({
          name: "check",
          size: 18,
          color: "onAccent",
          transition: "fast",
          opacity: () => (on.get() ? 1 : 0),
          scale: () => (on.get() ? 1 : 0.4),
        }),
      ),
  );
}

interface RadioGroupValue {
  isOn(value: unknown): ReadSignal<boolean>;
  set(value: unknown): void;
}
const RadioContext = createContext<RadioGroupValue>("RadioGroup");

export interface RadioGroupProps<T> extends BoxProps, ValueProps<T> {}

/** Exactly one `Radio` made inside `content` is on. */
export function RadioGroup<T>(props: RadioGroupProps<T>, content?: Content | UiChild): UiNode {
  const { value, onChange, children, ...rest } = props;
  const chosen = useValue<T>({ value, ...(onChange && { onChange }) });
  const isSelected = createSelector(chosen.get);
  const body = content ?? children;
  const group: RadioGroupValue = { isOn: isSelected, set: (v: unknown) => chosen.set(v as T) };
  return Box(
    { role: "radiogroup", ...rest },
    Provide(RadioContext, group, typeof body === "function" ? body : () => body),
  );
}

export interface RadioProps<T> extends BoxProps {
  readonly value: T;
}

const RADIO_MARK_ON: Style = { borderWidth: 6, borderColor: "accent" };
const RADIO_MARK_OFF: Style = { borderWidth: 2, borderColor: "borderStrong" };

export function Radio<T>(props: RadioProps<T>, label?: UiChild): UiNode {
  const { value, children, ...rest } = props;
  const group = useContext(RadioContext);
  const on = group.isOn(value);
  return control(
    rest,
    label ?? children,
    "radio",
    () => group.set(value),
    () => (on() ? "on" : "off"),
    (interaction) =>
      Box({
        width: 24,
        height: 24,
        shrink: 0,
        radius: "full",
        transition: "fast",
        background: "sunken",
        style: [ring(interaction), () => (on() ? RADIO_MARK_ON : RADIO_MARK_OFF)],
      }),
  );
}
