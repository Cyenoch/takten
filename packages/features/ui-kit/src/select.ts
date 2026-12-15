import {
  computed,
  read,
  signal,
  type Reactive,
  createInteraction,
  Row,
  type BoxProps,
  useTouchSize,
  type UiChild,
  Icon,
  type UiNode,
  Text,
} from "@takten/ui";
import { FOCUS_RING, NO_RING } from "@takten/ui/compose";
import { DISABLED } from "./button";
import { Menu, type MenuItem } from "./menu";
import { useValue, type ValueProps } from "./value";

export interface SelectOption<T> {
  readonly value: T;
  readonly label: Reactive<string>;
  readonly disabled?: boolean;
}

export interface SelectProps<T> extends BoxProps, ValueProps<T> {
  readonly options: Reactive<readonly SelectOption<T>[]>;
  /** Shown while no option has the value. */
  readonly placeholder?: Reactive<string>;
  /** Default: the label. */
  readonly renderOption?: (option: SelectOption<T>) => UiChild;
}

/** One of several options, in a list that opens. */
export function Select<T>(props: SelectProps<T>): UiNode {
  const { value, onChange, options, placeholder = "", renderOption, ...rest } = props;
  const current = useValue<T>({ value, ...(onChange && { onChange }) });
  const open = signal(false);
  const interaction = createInteraction();
  const touch = useTouchSize();
  const chosen = () => read(options).find((o) => Object.is(o.value, current.get()));
  const shown = () => read(chosen()?.label ?? placeholder);

  const node = Row(
    {
      role: "combobox",
      minHeight: 44,
      leastSize: () => touch(0),
      minWidth: 140,
      paddingX: 14,
      gap: "sm",
      justify: "between",
      radius: "md",
      background: "sunken",
      borderWidth: 1,
      borderColor: () => (interaction.hovered() || open() ? "text" : "borderStrong"),
      transition: "fast",
      focusStyle: FOCUS_RING,
      disabledStyle: DISABLED,
      ...rest,
      style: [NO_RING, rest.style].flat(),
      interaction,
      onPress() {
        open.update((v) => !v);
        rest.onPress?.();
      },
    },
    [
      Text(shown, {
        textOverflow: "ellipsis",
        maxLines: 1,
        color: () => (chosen() ? "text" : "textMuted"),
      }),
      Icon({
        name: "chevronDown",
        color: "textMuted",
        transition: "fast",
        rotate: () => (open() ? Math.PI : 0),
      }),
    ],
  );
  node.valueText = shown;

  // Each value keeps one id while it is an option, so its row stays when the options change; values that are no
  // longer options are forgotten.
  let nextId = 0;
  let ids = new Map<T, string>();
  let byId = new Map<string, SelectOption<T>>();
  const items = computed((): readonly MenuItem[] => {
    const nextIds = new Map<T, string>();
    const nextById = new Map<string, SelectOption<T>>();
    const list = read(options).map((option): MenuItem => {
      const id = nextIds.get(option.value) ?? ids.get(option.value) ?? String(nextId++);
      nextIds.set(option.value, id);
      nextById.set(id, option);
      return {
        id,
        label: option.label,
        disabled: option.disabled ?? false,
        onSelect: () => current.set(option.value),
      };
    });
    ids = nextIds;
    byId = nextById;
    return list;
  });
  Menu({
    open,
    onClose: () => open.set(false),
    anchor: node,
    items,
    matchWidth: true,
    role: "listbox",
    itemRole: "option",
    initialId: () => {
      items();
      const option = chosen();
      return option === undefined ? undefined : ids.get(option.value);
    },
    renderItem: (item) => {
      const option = () => byId.get(item().id)!;
      return Row({ gap: "sm", grow: 1 }, [
        Icon({
          name: "check",
          size: 18,
          color: "accent",
          opacity: () => (Object.is(option().value, current.get()) ? 1 : 0),
        }),
        renderOption ? () => renderOption(option()) : Text(() => read(option().label)),
      ]);
    },
  });
  return node;
}
