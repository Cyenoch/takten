import {
  Box,
  createInteraction,
  Column,
  For,
  Icon,
  read,
  Row,
  Scroll,
  shake,
  Show,
  signal,
  Text,
  onCleanup,
  useTouchSize,
  useUi,
  untrack,
  watch,
  type ScrollNode,
  type Ui,
  type IconName,
  type IconShape,
  type Reactive,
  type ReadSignal,
  type Signal,
  type Style,
  type UiChild,
  type UiNode,
  type BoxProps,
} from "@takten/ui";

import { isInside } from "@takten/ui/compose";

import { DISABLED } from "./button";
import { MENU_PANEL, popover, type Alignment, type Placement } from "./overlay";
import { partStyle, type MenuItemState, type PanelState, type PartStyle } from "./skin";
import type { Side } from "./positioner";

export interface MenuItem {
  /** Tells the item apart from the others of its menu, also when the list changes. */
  readonly id: string;
  readonly label: Reactive<string>;
  readonly icon?: IconName | IconShape;
  /** Skipped by navigation and does nothing. */
  readonly disabled?: Reactive<boolean>;
  /** Can be reached, but refuses to be chosen: says why, and shakes when pressed. */
  readonly unavailable?: Reactive<string | undefined>;
  /** Chosen: the whole menu closes after. */
  readonly onSelect?: () => void;
  /** Pressed while unavailable, after it shakes: for a sound of its own. */
  readonly onUnavailable?: () => void;
  /** Heard when it is chosen, in place of the theme's press sound; `false` for none, when `onSelect` makes its own. */
  readonly pressSound?: BoxProps["pressSound"];
  /** A menu of its own, beside this item. */
  readonly items?: Reactive<readonly MenuEntry[]>;
}

export interface MenuSeparator {
  readonly id: string;
  readonly separator: true;
}

export type MenuEntry = MenuItem | MenuSeparator;

export interface MenuProps {
  readonly open: Reactive<boolean>;
  readonly onClose: () => void;
  /** The node it opens from: it closes when that goes, and shakes when there is no room for the menu. */
  readonly anchor: UiNode;
  readonly items: Reactive<readonly MenuEntry[]>;
  /** Default "bottom"; submenus "right". */
  readonly placement?: Placement;
  readonly alignment?: Alignment;
  /** At least as wide as the anchor. */
  readonly matchWidth?: boolean;
  /** The item that has the focus when it opens; default the first one that can be chosen. */
  readonly initialId?: Reactive<string | undefined>;
  /**
   * Instead of the label, e.g. with a check mark; it goes in a row that handles focus and presses. `item` follows
   * the newest version of the item with that id.
   */
  readonly renderItem?: (item: ReadSignal<MenuItem>) => UiChild;
  /** Default "menu", and "menuitem" for its items. */
  readonly role?: string;
  readonly itemRole?: string;
  /**
   * The look of its panel here, instead of the theme's `"menu.panel"` part (else its `"popover.panel"`). Its submenus
   * take it too.
   */
  readonly skin?: {
    readonly panel?: PartStyle<PanelState>;
    readonly item?: PartStyle<MenuItemState>;
  };
}

/** The kit's look of a row, used where neither the menu nor the theme gives one. */
const ITEM = (s: MenuItemState): Style => ({
  paddingX: 10,
  radius: "sm",
  background: s.pressed ? "neutralPressed" : s.focused || s.hovered ? "neutral" : "neutral/0",
  ...(s.focused && { outlineWidth: 2, outlineColor: "focus" }),
  ...(s.disabled && DISABLED),
});

/** Height of a row, which is also the least room a menu needs to open. */
const ROW = 40;
const PADDING = 4;

const isSeparator = (entry: MenuEntry): entry is MenuSeparator => "separator" in entry;

/** Scrolls `list` so that the item in it that has its seat's focus is in view. */
function revealFocused(ui: Ui, list: ScrollNode): void {
  if (list.disposed) return;
  const { focused } = ui.focusChannelFor(list)?.focus ?? ui.focus;
  if (!focused || !isInside(focused, list)) return;
  const item = ui.rectOf(focused);
  const view = ui.rectOf(list);
  list.scroll.reveal(
    item.x - view.x + list.scroll.x(),
    item.y - view.y + list.scroll.y(),
    item.width,
    item.height,
    false,
  );
}

/** The first item that can be chosen gets the focus when nothing else asks for it. */
function firstChoosable(entries: readonly MenuEntry[]): string | undefined {
  for (const entry of entries) {
    if (!isSeparator(entry) && !read(entry.disabled ?? false)) return entry.id;
  }
  return undefined;
}

/**
 * A list of actions next to the node it opens from, for keyboard, gamepad, pointer and touch. It takes the input of
 * the seat it belongs to while open; Back closes it and gives the focus back. An item with `items` opens a menu
 * beside it (also with the direction toward it); choosing any item closes them all. When there is no room for one
 * row it does not open: the anchor shakes and keeps the focus.
 */
export function Menu(props: MenuProps): UiChild {
  return menu(props, props.onClose, undefined);
}

/** `side`, for a submenu: where it was placed, so its parent item opens it with that direction. */
function menu(props: MenuProps, closeAll: () => void, side: Signal<Side> | undefined): UiChild {
  const {
    open,
    onClose,
    anchor,
    items,
    placement = "bottom",
    alignment = "start",
    matchWidth = false,
    initialId,
    renderItem,
    role = "menu",
    itemRole = "menuitem",
    skin,
  } = props;
  const ui = useUi();
  const touch = useTouchSize();
  const rowHeight = () => touch(ROW);
  const sub = signal<string | undefined>(undefined);
  const towardSub: Side = placement === "left" ? "left" : "right";
  // However it closes (a choice, Back, a press outside, its owner), it opens again without its submenu.
  watch(() => {
    if (!read(open)) sub.set(undefined);
  });
  /** The item that gets the focus when it opens, taken by the first row with that id. */
  let firstFocus: string | undefined;

  const row = (entry: ReadSignal<MenuEntry>): UiChild => {
    if (isSeparator(untrack(entry))) {
      return Box({ height: 1, marginY: PADDING, background: "border", shrink: 0 });
    }
    // The newest version of the item with this id: label, state and actions may change while it is open.
    const item = entry as ReadSignal<MenuItem>;
    const { id } = untrack(item);
    const reason = () => {
      const unavailable = item().unavailable;
      return unavailable === undefined ? undefined : read(unavailable);
    };
    const hasSub = () => item().items !== undefined;
    const subSide = signal<Side>(towardSub);
    const openSub = () => {
      sub.set(id);
      return true;
    };
    const autoFocus = id === firstFocus;
    const interaction = createInteraction();
    if (autoFocus) firstFocus = undefined;
    let node!: UiNode;
    node = Row(
      {
        role: itemRole,
        label: () => read(item().label),
        minHeight: rowHeight,
        gap: "sm",
        shrink: 0,
        disabled: () => read(item().disabled ?? false),
        autoFocus,
        interaction,
        ...(untrack(item).pressSound !== undefined && { pressSound: untrack(item).pressSound }),
        style: partStyle(["menu.item"], skin?.item, ITEM, () => ({
          focused: interaction.focused(),
          hovered: interaction.hovered(),
          pressed: interaction.pressed(),
          disabled: read(item().disabled ?? false),
          unavailable: reason() !== undefined,
          hasSubmenu: hasSub(),
          side: subSide(),
        })),
        onPress() {
          const now = item();
          if (read(now.disabled ?? false)) return;
          if (reason() !== undefined) {
            shake(node);
            now.onUnavailable?.();
            return;
          }
          if (now.items !== undefined) {
            openSub();
            return;
          }
          now.onSelect?.();
          closeAll();
        },
        onNavigate: (direction) =>
          hasSub() && direction === subSide() && reason() === undefined && openSub(),
      },
      [
        ...(untrack(item).icon !== undefined ? [Icon({ name: () => item().icon!, size: 18 })] : []),
        renderItem
          ? renderItem(item)
          : Column({ grow: 1, shrink: 1 }, [
              Text(() => read(item().label)),
              Text(() => reason() ?? "", {
                fontSize: "xs",
                color: "textMuted",
                display: () => (reason() === undefined ? "none" : "flex"),
              }),
            ]),
        Show(hasSub, () =>
          Icon({
            name: () => (subSide() === "left" ? "chevronLeft" : "chevronRight"),
            size: 16,
            color: "textMuted",
          }),
        ),
      ],
    );
    // Beside the row, once the row exists to be its anchor; it draws nothing in the list.
    const submenu = Show(hasSub, () =>
      menu(
        {
          open: () => read(open) && sub() === id && hasSub(),
          onClose: () => sub.set(undefined),
          anchor: node,
          items: () => read(item().items ?? []),
          placement: towardSub,
          role,
          itemRole,
          ...(renderItem && { renderItem }),
          ...(skin && { skin }),
        },
        closeAll,
        subSide,
      ),
    );
    return [node, submenu];
  };

  return popover(
    {
      open,
      onClose,
      onNoRoom() {
        onClose();
        shake(anchor);
      },
      anchor,
      placement,
      alignment,
      matchWidth,
      wrapFocus: true,
      // A submenu lets the press that closes it act on its parent menu; its root keeps presses outside them all.
      swallowOutside: side === undefined,
      minRoom: () => rowHeight() + 2 * PADDING + 2,
      role,
      ...(skin?.panel !== undefined && { skin: { panel: skin.panel } }),
    },
    (state) => {
      // Worked out once each time it opens, so rows that come later do not take the focus.
      firstFocus = untrack(
        () =>
          (initialId === undefined ? undefined : read(initialId)) ?? firstChoosable(read(items)),
      );
      const forget = ui.after(0, () => (firstFocus = undefined));
      onCleanup(forget);
      if (side) watch(() => side.set(state.side()));
      const list = Scroll(
        {
          // Shrinks to the room its panel has inside its own border and padding, whatever the panel's look.
          shrink: 1,
          minHeight: 0,
          padding: PADDING,
          gap: 2,
        },
        For(items, row, { by: (entry) => entry.id }),
      );
      // When it gets less room than it had, the focused item stays in view; the next frame it has its new size.
      let cancel: (() => void) | undefined;
      watch(() => {
        state.maxHeight();
        cancel?.();
        cancel = ui.after(0, () => revealFocused(ui, list));
      });
      onCleanup(() => cancel?.());
      return list;
    },
    ["menu.panel", "popover.panel"],
    MENU_PANEL,
  );
}
