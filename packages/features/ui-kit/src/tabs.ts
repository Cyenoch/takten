import {
  createInteraction,
  createSelector,
  onCleanup,
  read,
  type Reactive,
  type ReadSignal,
  Box,
  Row,
  type BoxProps,
  type Style,
  Switch,
  useTouchSize,
  type Content,
  type FocusShortcutNavigation,
  type FocusShortcuts,
  type UiChild,
  type UiNode,
  Text,
} from "@takten/ui";
import { attachNodeShortcuts, FOCUS_RING, NO_RING, onLayout, setPlaced } from "@takten/ui/compose";
import { DISABLED } from "./button";
import { partStyle, type PartStyle, type TabIndicatorState, type TabState } from "./skin";
import { useValue, type ValueProps } from "./value";

export interface TabItem {
  readonly id: string;
  readonly label: Reactive<string>;
  readonly content: Content | UiChild;
  readonly disabled?: Reactive<boolean>;
}

export interface TabRenderState {
  readonly id: string;
  readonly index: number;
  readonly selected: ReadSignal<boolean>;
  readonly focused: ReadSignal<boolean>;
  readonly hovered: ReadSignal<boolean>;
  readonly pressed: ReadSignal<boolean>;
  readonly disabled: ReadSignal<boolean>;
}

export interface TabsPagingOptions {
  /** Physical key codes (`KeyboardEvent.code`) to switch to the previous tab. */
  readonly previousKeys?: readonly string[];
  /** Physical key codes (`KeyboardEvent.code`) to switch to the next tab. */
  readonly nextKeys?: readonly string[];
  /** Gamepad button indices (in addition to default shoulder buttons when `shoulder` is true). */
  readonly previousButtons?: readonly number[];
  /** Gamepad button indices (in addition to default shoulder buttons when `shoulder` is true). */
  readonly nextButtons?: readonly number[];
  /** Whether gamepad shoulder buttons (`onShoulder`) page tabs. Default true. */
  readonly shoulder?: boolean;
  /** Whether paging wraps past the first/last tab or clamps at ends. Default true. */
  readonly wrap?: boolean;
  /** Whether paging keys/buttons declare navigation intent (switches to focus-visible). Default true. */
  readonly navigation?: FocusShortcutNavigation;
}

export interface TabsProps extends BoxProps, ValueProps<string> {
  readonly tabs: readonly TabItem[];
  /** Custom content renderer for each tab button, preserving tab role, press, focus, and indicator behavior. */
  readonly renderTab?: (item: TabItem, state: TabRenderState) => UiChild;
  /** Optional paging keys, gamepad buttons, and wrap/clamp behavior. */
  readonly paging?: TabsPagingOptions;
  /** Instance skin overrides for `"tabs.tab"` and `"tabs.indicator"`. */
  readonly skin?: {
    readonly tab?: PartStyle<TabState>;
    readonly indicator?: PartStyle<TabIndicatorState>;
  };
}

const TAB_ROOT = (s: TabState): Style => ({
  minHeight: 44,
  justify: "center",
  paddingX: 16,
  radius: "sm",
  fontWeight: "bold",
  color: s.selected || (s.hovered && !s.disabled) ? "text" : "textMuted",
  ...(s.focused && FOCUS_RING),
  ...(s.disabled && DISABLED),
});

const TAB_INDICATOR: Style = {
  height: 3,
  radius: "full",
  background: "accent",
};

/** Pages of which one is shown. The gamepad's shoulder buttons switch between them from anywhere inside. */
export function Tabs(props: TabsProps): UiNode {
  const { tabs, value, onChange, renderTab, paging, skin, ...rest } = props;
  const current = useValue({ value, ...(onChange && { onChange }) });
  const touch = useTouchSize();
  const isSelected = createSelector(current.get);
  const isOn = (id: string) => isSelected(id)();
  const wrap = paging?.wrap ?? true;
  const useShoulder = paging?.shoulder ?? true;

  const step = (by: -1 | 1): boolean => {
    const open = tabs.filter((t) => !read(t.disabled));
    if (open.length === 0) return false;
    const at = open.findIndex((t) => t.id === current.get());
    let nextIndex: number;
    if (at < 0) {
      nextIndex = by > 0 ? 0 : open.length - 1;
    } else if (wrap) {
      nextIndex = (at + by + open.length) % open.length;
    } else {
      nextIndex = Math.max(0, Math.min(open.length - 1, at + by));
      if (nextIndex === at) return false;
    }
    const next = open[nextIndex];
    if (!next) return false;
    current.set(next.id);
    return true;
  };

  const tab = (item: TabItem, index: number): UiNode => {
    const interaction = createInteraction();
    const isDisabled = () => Boolean(read(item.disabled));
    const renderState: TabRenderState = {
      id: item.id,
      index,
      selected: () => isOn(item.id),
      focused: interaction.focused,
      hovered: interaction.hovered,
      pressed: interaction.pressed,
      disabled: isDisabled,
    };
    return Row(
      {
        role: "tab",
        leastSize: () => touch(0),
        disabled: isDisabled,
        interaction,
        style: [
          NO_RING,
          partStyle(["tabs.tab"], skin?.tab, TAB_ROOT, () => ({
            id: item.id,
            index,
            selected: isOn(item.id),
            focused: interaction.focused(),
            hovered: interaction.hovered(),
            pressed: interaction.pressed(),
            disabled: isDisabled(),
          })),
        ],
        onPress: () => current.set(item.id),
      },
      renderTab ? renderTab(item, renderState) : Text(item.label),
    );
  };

  const buttons = new Map(tabs.map((item, index) => [item.id, tab(item, index)]));
  const indicator = Box({
    position: "absolute",
    bottom: 0,
    transition: { duration: "normal", layout: true },
    style: partStyle(["tabs.indicator"], skin?.indicator, TAB_INDICATOR, () => {
      const id = current.get();
      return {
        id,
        index: Math.max(
          0,
          tabs.findIndex((t) => t.id === id),
        ),
      };
    }),
  });
  onCleanup(
    onLayout(indicator.ui, () => {
      const active = buttons.get(current.get());
      if (active) setPlaced(indicator, { left: active.box.x, width: active.box.width });
    }),
  );

  const root = Box(
    {
      ...rest,
      ...(useShoulder && {
        onShoulder: (by: -1 | 1) => step(by) || (rest.onShoulder?.(by) ?? false),
      }),
    },
    [
      Row({ role: "tablist", gap: "xs", shrink: 0 }, [...buttons.values(), indicator]),
      Box({ height: 1, shrink: 0, background: "border", marginBottom: "md" }),
      Box(
        { display: "stack", grow: 1, role: "tabpanel" },
        Switch(
          current.get,
          Object.fromEntries(
            tabs.map((t) => [
              t.id,
              () => Box({}, typeof t.content === "function" ? t.content() : t.content),
            ]),
          ),
        ),
      ),
    ],
  );

  const hasPrev = Boolean(paging?.previousKeys?.length || paging?.previousButtons?.length);
  const hasNext = Boolean(paging?.nextKeys?.length || paging?.nextButtons?.length);
  if (hasPrev || hasNext) {
    const navigation = paging?.navigation ?? true;
    const shortcuts: Record<string, FocusShortcuts[string]> = {};
    const hasEnabledTab = () => tabs.some((t) => !read(t.disabled));
    if (hasPrev) {
      shortcuts.previousTab = {
        ...(paging?.previousKeys && { keys: paging.previousKeys }),
        ...(paging?.previousButtons && { gamepadButtons: paging.previousButtons }),
        navigation,
        onPress: () => step(-1) || hasEnabledTab(),
      };
    }
    if (hasNext) {
      shortcuts.nextTab = {
        ...(paging?.nextKeys && { keys: paging.nextKeys }),
        ...(paging?.nextButtons && { gamepadButtons: paging.nextButtons }),
        navigation,
        onPress: () => step(1) || hasEnabledTab(),
      };
    }
    onCleanup(attachNodeShortcuts(root, shortcuts));
  }

  return root;
}
