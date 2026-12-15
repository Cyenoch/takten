import type { Rect } from "@takten/math";

import {
  onCleanup,
  read,
  signal,
  untrack,
  watch,
  type Reactive,
  type ReadSignal,
  Box,
  FocusScope,
  For,
  Overlay,
  safeAreaPadding,
  Show,
  Text,
  useUi,
  type BoxProps,
  type Content,
  type Style,
  type Ui,
  type UiChild,
  type UiNode,
} from "@takten/ui";
import { isInside, keepClear, mouseOf, staticChildOf } from "@takten/ui/compose";

import { arrowPart, type ArrowProps } from "./arrow";
import { Positioner, type Align, type PositionerState, type Side } from "./positioner";
import { useTooltipGroup, type TooltipGroup } from "./tooltipGroup";
import {
  partStyle,
  type ArrowState,
  type PanelState,
  type PartStyle,
  type TipCardState,
} from "./skin";

export interface ModalProps extends Omit<BoxProps, "onBack" | "children"> {
  readonly open: Reactive<boolean>;
  /** Escape, the back button, or a press beside the dialog. Without it only the content can close it. */
  readonly onClose?: () => void;
  /** Default true: pressing beside the dialog calls `onClose`. */
  readonly closeOnOutside?: boolean;
  readonly children?: Content | UiChild;
}

/** A dialog over everything else. The game behind it goes on unless you pause it. */
export function Modal(props: ModalProps, content?: Content | UiChild): UiChild {
  const { open, onClose, closeOnOutside = true, children, ...box } = props;
  const body = content ?? children;
  const renderContent: Content = typeof body === "function" ? body : () => body;
  const ui = useUi();
  return Overlay(open, () => {
    const scrim = Box(
      {
        display: "stack",
        position: "absolute",
        inset: 0,
        justify: "center",
        align: "center",
        hit: "block",
        background: "scrim",
        transition: "normal",
        enter: { opacity: 0 },
        exit: { opacity: 0 },
        style: () => {
          const { top, right, bottom, left } = ui.viewport().safeArea;
          const gap = 16;
          return {
            paddingTop: top + gap,
            paddingRight: right + gap,
            paddingBottom: bottom + gap,
            paddingLeft: left + gap,
          };
        },
        ...(closeOnOutside && onClose && { onPress: onClose, focusable: false }),
      },
      FocusScope(
        {
          role: "dialog",
          hit: "block",
          padding: "lg",
          gap: "md",
          radius: "lg",
          background: "surface",
          borderWidth: 1,
          borderColor: "border",
          shadow: "lg",
          maxWidth: 560,
          maxHeight: "100%",
          transition: "bouncy",
          enter: { scale: 0.92, y: 12 },
          exit: { scale: 0.96 },
          onPress: undefined,
          ...box,
          // The scrim's own handler must not see presses on the dialog.
          onPressStart: () => {},
          onBack() {
            onClose?.();
            return true;
          },
        },
        renderContent,
      ),
    );
    onCleanup(keepClear(ui, scrim));
    return scrim;
  });
}

export type Placement = Side;
export type Alignment = Align;

export interface PopoverProps extends Omit<BoxProps, "children"> {
  readonly open: Reactive<boolean>;
  readonly onClose: () => void;
  /** The node it belongs to. */
  readonly anchor: UiNode;
  /** Default "bottom". It moves to the other side when there is no room, and shrinks when neither has enough. */
  readonly placement?: Placement;
  /** Along the edge of the anchor. Default "start". */
  readonly alignment?: Alignment;
  readonly offset?: number;
  /** At least as wide as the anchor. */
  readonly matchWidth?: boolean;
  /**
   * Takes keyboard and gamepad while open. Default true. When the anchor belongs to a seat, only that seat's: the
   * other seats go on navigating.
   */
  readonly trapFocus?: boolean;
  /** Default true: a press elsewhere calls `onClose`, and with `trapFocus` does nothing else. */
  readonly dismiss?: boolean;
  /**
   * Whether the press that closes it does nothing else. Default `trapFocus`. False for a popover opened from another
   * one, so that a press on the other one both closes it and acts; a press outside both is kept by the outer one.
   */
  readonly swallowOutside?: boolean;
  /** The least room it needs on the side it shrinks on; with less it does not open and calls `onNoRoom`. */
  readonly minRoom?: Reactive<number>;
  /** Going past the last item leads back to the first. Default: the UI's `wrapFocus`. */
  readonly wrapFocus?: boolean;
  /** Default: `onClose`. */
  readonly onNoRoom?: () => void;
  /** Optional directional arrow attached to the panel edge facing the anchor. */
  readonly arrow?: boolean | ArrowProps;
  /** The look of its panel and optional arrow here, instead of the theme's `"popover.*"` parts. */
  readonly skin?: {
    readonly panel?: PartStyle<PanelState>;
    readonly arrow?: PartStyle<ArrowState>;
  };
  readonly children?: PopoverContent;
}

/** What a popover shows; a function also gets where it was placed and the room it has. */
export type PopoverContent = ((state: PositionerState) => UiChild) | UiChild;

const PANEL: Style = {
  background: "surface",
  borderWidth: 1,
  borderColor: "border",
  radius: "md",
  shadow: "md",
};

/** The kit's own looks, used where neither the instance nor the theme gives one. */
const POPOVER_PANEL: Style = { ...PANEL, padding: "sm" };
const TIP_CARD: Style = { ...PANEL, paddingX: 10, paddingY: 6, fontSize: "sm" };
const RICH_CARD: Style = { ...PANEL, padding: "md" };
/** A menu's list has padding of its own. */
export const MENU_PANEL: Style = PANEL;

/**
 * A small panel next to something. It closes (`onClose`) when its anchor goes away or scrolls out of view, and never
 * covers its anchor, a focused control of any seat or another popup.
 */
export function Popover(props: PopoverProps, content?: PopoverContent): UiChild {
  return popover(props, content, ["popover.panel"], POPOVER_PANEL);
}

/** `Popover` whose panel takes the first of `parts` the theme has, else `fallback`. */
export function popover(
  props: PopoverProps,
  content: PopoverContent | undefined,
  parts: readonly string[],
  fallback: PartStyle<PanelState>,
): UiChild {
  const {
    open,
    onClose,
    anchor,
    placement = "bottom",
    alignment = "start",
    offset = 6,
    matchWidth = false,
    trapFocus = true,
    dismiss = true,
    swallowOutside = trapFocus,
    minRoom,
    wrapFocus,
    onNoRoom,
    arrow,
    skin,
    style,
    children,
    ...box
  } = props;
  const body = content ?? children;
  const outerUi = useUi();
  const showArrow = arrow !== false && (Boolean(arrow) || skin?.arrow !== undefined);
  onCleanup(() => {
    // If the owner (e.g. a VirtualList row) unmounts while `open` is still true, close cleanly so
    // external open state does not stay stuck open and re-open when scrolled back.
    if (!outerUi.disposing && untrack(() => Boolean(read(open)))) {
      onClose();
    }
  });
  return Overlay(open, () => {
    const ui = useUi();
    const seat = ui.focusChannelFor(anchor);
    const node = Positioner(
      {
        anchor,
        side: placement,
        align: alignment,
        offset,
        matchWidth,
        onLost: onClose,
        onNoRoom: onNoRoom ?? onClose,
        ...(minRoom !== undefined && { minRoom }),
      },
      (state) => {
        const look = partStyle(parts, skin?.panel, fallback, () => ({
          side: state.side(),
          narrowed: state.narrowed(),
        }));
        const panel: BoxProps = {
          hit: "block",
          maxHeight: state.maxHeight,
          transition: "fast",
          enter: { opacity: 0, y: placement === "top" ? 6 : -6 },
          exit: { opacity: 0 },
          ...box,
          style: [look, style].flat(),
          onBack() {
            onClose();
            return true;
          },
        };
        const resolved = typeof body === "function" ? body(state) : body;
        const panelChildren = showArrow
          ? [
              resolved,
              arrowPart(
                {
                  ...(typeof arrow === "object" ? arrow : {}),
                  ...(skin?.arrow !== undefined && { skin: { arrow: skin.arrow } }),
                },
                ["popover.arrow", "arrow.root"],
              ),
            ]
          : resolved;
        if (!trapFocus) return Box(panel, panelChildren);
        if (!seat) return FocusScope({ ...panel, wrapFocus }, panelChildren);
        const scoped = Box(panel, panelChildren);
        onCleanup(seat.openScope(scoped, { wrapFocus }));
        return scoped;
      },
    );
    if (dismiss)
      onCleanup(ui.dismissable({ node, anchor, dismiss: onClose, swallow: swallowOutside }));
    return node;
  });
}

export interface TooltipProps {
  /** A line of text with markup (icons, key prompts), or anything else. */
  readonly content: string | Content | UiChild;
  readonly placement?: Placement;
  /** Seconds the mouse has to rest. Default 0.4. */
  readonly delay?: number;
  /** Default: the group of `TooltipGroupProvider` around it, if any. */
  readonly group?: TooltipGroup;
  /** Optional directional arrow attached to the tooltip card edge facing the anchor. */
  readonly arrow?: boolean | ArrowProps;
  /** The look of its card and optional arrow here, instead of the theme's `"tooltip.*"` parts. */
  readonly skin?: {
    readonly card?: PartStyle<TipCardState>;
    readonly arrow?: PartStyle<ArrowState>;
  };
  readonly children?: UiChild;
}

/**
 * Opens `open` while the mouse rests on `children`, while a finger holds them, or while the focus of the seat they
 * belong to (or the single focus, without seats) is on them and visible.
 */
/**
 * What a tip is placed beside and shown for: the single static child when there is one (including single JSX
 * elements), so that a child narrower than the wrapper (which may be stretched by what it is in) is not taken for the
 * wrapper's whole width; else the wrapper.
 */
function anchorOf(wrapper: UiNode): UiNode {
  return staticChildOf(wrapper) ?? wrapper;
}

const within = (r: Rect, x: number, y: number) =>
  x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;

/**
 * Opens `open` while the mouse rests on the anchor, while a finger holds it, or while the focus of the seat it
 * belongs to (or the single focus, without seats) is in it and visible, after `delay`; at once while another tip of
 * its `group` and seat was just open. Focus opens it only while the group's details are on for that seat.
 */
function bindTooltipTriggers(
  ui: Ui,
  delay: number,
  open: ReturnType<typeof signal<boolean>>,
  children: UiChild,
  group: TooltipGroup | undefined,
): { readonly node: UiNode; readonly anchor: UiNode; readonly focused: ReadSignal<boolean> } {
  // The wrapper is hovered whenever the mouse is over it or anything in it; the tip is for the anchor only.
  let overWrapper = false;
  const overAnchor = signal(false);
  const touching = signal(false);
  // A click on the anchor closes the tip until the mouse leaves it: it should not stay over what was just pressed.
  const pressed = signal(false);
  const node = Box(
    {
      onHoverChange: (hovered) => {
        overWrapper = hovered;
        if (!hovered || anchor === node) overAnchor.set(hovered);
      },
      onPointerDown(e) {
        const onAnchor = within(ui.rectOf(anchor), e.x, e.y);
        // Only the mouse hovers, so only a mouse press on the anchor is cleared again by leaving it.
        if (e.pointerType === "mouse") pressed.set(onAnchor);
        else if (e.pointerType === "touch" && onAnchor) touching.set(true);
      },
      onPointerUp: () => touching.set(false),
      onPointerCancel: () => touching.set(false),
    },
    children,
  );
  const anchor = anchorOf(node);
  if (anchor !== node) {
    onCleanup(
      ui.onFrame(() => {
        if (!overWrapper) return;
        const mouse = mouseOf(ui);
        overAnchor.set(mouse !== undefined && within(ui.rectOf(anchor), mouse.x, mouse.y));
      }),
    );
  }
  const focused = followFocus(ui, node);
  const seat = () => ui.focusChannelFor(node)?.playerSlot;
  watch(() => {
    if (!overAnchor()) pressed.set(false);
  });
  const wanted = () =>
    !pressed() &&
    (overAnchor() || touching() || (focused() && (group === undefined || group.details(seat()))));
  let cancel: (() => void) | undefined;
  onCleanup(() => cancel?.());
  watch(() => {
    const now = wanted();
    cancel?.();
    cancel = undefined;
    if (!now) open.set(false);
    else if (group?.warm(untrack(seat))) open.set(true);
    else cancel = ui.after(delay, () => open.set(true));
  });
  if (group) {
    // Released against the seat it was held for, whatever seat the anchor has by then.
    let release: (() => void) | undefined;
    watch(() => {
      if (open()) release ??= group.hold(untrack(seat));
      else {
        release?.();
        release = undefined;
      }
    });
    onCleanup(() => release?.());
  }
  return { node, anchor, focused };
}

/** Whether the visible focus of `node`'s seat (or the single focus, without seats) is in it. */
function followFocus(ui: Ui, node: UiNode): ReadSignal<boolean> {
  const here = signal(false);
  onCleanup(
    ui.onFrame(() => {
      const { focused, visible } = ui.focusChannelFor(node)?.focus ?? ui.focus;
      const now = visible && focused !== undefined && isInside(focused, node);
      here.set(now);
    }),
  );
  return here;
}

/** A tip in the overlay layer next to `anchor`: takes no input, one per seat, docked or hidden when there is no room. */
function tip(
  open: Reactive<boolean>,
  anchor: UiNode,
  side: Placement,
  align: Alignment,
  content: (state: PositionerState) => UiChild,
  arrangements?: Reactive<number>,
): void {
  Overlay(open, () =>
    Positioner(
      {
        anchor,
        side,
        align,
        interactive: false,
        role: "tooltip",
        ...(arrangements && { arrangements }),
      },
      content,
    ),
  );
}

const asChild = (content: string | Content | UiChild): UiChild =>
  typeof content === "string"
    ? Text(content, { markup: true })
    : typeof content === "function"
      ? content()
      : content;

/**
 * Explains `children`: shown while the mouse rests on them, while they have the visible focus of their seat, or while
 * a finger holds them. Returns a wrapper that does not change the layout of a single child.
 */
export function Tooltip(props: TooltipProps, children?: UiChild): UiNode {
  const { content, placement = "top", delay = 0.4, arrow, skin, children: propChildren } = props;
  const ui = useUi();
  const open = signal(false);
  const showArrow = arrow !== false && (Boolean(arrow) || skin?.arrow !== undefined);
  const { node, anchor, focused } = bindTooltipTriggers(
    ui,
    delay,
    open,
    children ?? propChildren,
    props.group ?? useTooltipGroup(),
  );
  tip(open, anchor, placement, "center", (state) => {
    const body = asChild(content);
    return Box(
      {
        hit: "ignoreAll",
        maxWidth: () => Math.min(280, state.maxWidth() ?? 280),
        transition: "fast",
        enter: { opacity: 0 },
        exit: { opacity: 0 },
        style: cardLook(skin?.card, TIP_CARD, "main", state, focused),
      },
      showArrow
        ? [
            body,
            arrowPart(
              {
                ...(typeof arrow === "object" ? arrow : {}),
                ...(skin?.arrow !== undefined && { skin: { arrow: skin.arrow } }),
              },
              ["tooltip.arrow", "arrow.root"],
            ),
          ]
        : body,
    );
  });
  return node;
}

/** The look of a tip's card from its instance's skin, the theme's `"tooltip.card"` part, or `fallback`. */
const cardLook = (
  own: PartStyle<TipCardState> | undefined,
  fallback: Style,
  card: TipCardState["card"],
  state: PositionerState,
  focused: ReadSignal<boolean>,
) =>
  partStyle(["tooltip.card"], own, fallback, () => ({
    card,
    narrowed: state.narrowed(),
    docked: state.docked(),
    side: state.side(),
    focused: focused(),
  }));

export interface RichTooltipProps {
  /** Primary tooltip card content. */
  readonly content: string | Content | UiChild;
  /**
   * A second card that goes with the first, e.g. the item it would replace. Below the first card if that fits beside
   * the anchor, else beside it, else replaced by `compareSummary`, else left out so that the first card still shows.
   */
  readonly compare?: string | Content | UiChild;
  /** A short form of `compare` for when both cards find no room. */
  readonly compareSummary?: string | Content | UiChild;
  /**
   * While true, `compare` is shown whole even if that means docking or hiding, never summarized or left out: bind it
   * to a named shortcut of the screen's focus scope so the player can open it.
   */
  readonly compareExpanded?: Reactive<boolean>;
  /** Preferred side relative to anchor. Default "right". */
  readonly placement?: Placement;
  /** Hover/focus delay in seconds. Default 0.35. */
  readonly delay?: number;
  /** Gap between primary and comparison cards in UI units. Default 8. */
  readonly gap?: number;
  /** Optional external open state; overrides hover/focus triggers when provided. */
  readonly open?: Reactive<boolean>;
  /** Default: the group of `TooltipGroupProvider` around it, if any. Not used with `open`. */
  readonly group?: TooltipGroup;
  /** Maximum width per card in UI units. Default 280. */
  readonly cardMaxWidth?: number;
  /** Optional directional arrow attached to the main card edge facing the anchor. */
  readonly arrow?: boolean | ArrowProps;
  /**
   * The look of its cards and optional arrow here, instead of the theme's `"tooltip.*"` parts: one frame per card,
   * so content passed in should not draw its own.
   */
  readonly skin?: {
    readonly card?: PartStyle<TipCardState>;
    readonly arrow?: PartStyle<ArrowState>;
  };
  readonly children?: UiChild;
}

/**
 * A tip of one or two cards, e.g. an item and the one it would replace, placed together as one: the second below the
 * first, else beside it, else (with `compareSummary`) its summary below the first, else the first alone.
 */
export function RichTooltip(props: RichTooltipProps, children?: UiChild): UiNode {
  const {
    content,
    compare,
    compareSummary,
    compareExpanded,
    placement = "right",
    delay = 0.35,
    gap = 8,
    open: controlledOpen,
    cardMaxWidth = 280,
    arrow,
    skin,
    children: propChildren,
  } = props;
  const showArrow = arrow !== false && (Boolean(arrow) || skin?.arrow !== undefined);
  const ui = useUi();
  const localOpen = signal(false);
  const body = children ?? propChildren;
  let node: UiNode;
  let anchor: UiNode;
  let focused: ReadSignal<boolean>;
  if (controlledOpen === undefined)
    ({ node, anchor, focused } = bindTooltipTriggers(
      ui,
      delay,
      localOpen,
      body,
      props.group ?? useTooltipGroup(),
    ));
  else {
    node = Box({}, body);
    anchor = anchorOf(node);
    focused = followFocus(ui, node);
  }
  const isOpen: Reactive<boolean> =
    controlledOpen !== undefined ? () => read(controlledOpen) : localOpen;

  const renderCard = (
    card: string | Content | UiChild,
    kind: TipCardState["card"],
    state: PositionerState,
    avail: () => number,
  ): UiNode => {
    const body = asChild(card);
    return Box(
      {
        hit: "ignoreAll",
        maxWidth: () => Math.min(cardMaxWidth, avail()),
        style: cardLook(skin?.card, RICH_CARD, kind, state, focused),
      },
      showArrow && kind === "main"
        ? [
            body,
            arrowPart(
              {
                ...(typeof arrow === "object" ? arrow : {}),
                ...(skin?.arrow !== undefined && { skin: { arrow: skin.arrow } }),
              },
              ["tooltip.arrow", "arrow.root"],
            ),
          ]
        : body,
    );
  };
  if (compare === undefined) {
    tip(isOpen, anchor, placement, "start", (state) =>
      renderCard(content, "main", state, () => state.maxWidth() ?? ui.viewport().width),
    );
    return node;
  }

  // Stacked, side by side, (with a summary) the summary in place of the second card, and the first card alone;
  // expanded, only the first two.
  const summaryAt = compareSummary === undefined ? -1 : 2;
  const arrangements = () =>
    compareExpanded !== undefined && read(compareExpanded) ? 2 : summaryAt < 0 ? 3 : 4;

  tip(
    isOpen,
    anchor,
    placement,
    "start",
    (state) => {
      const avail = () => state.maxWidth() ?? ui.viewport().width;
      return Box(
        {
          direction: () => (state.arrangement() === 1 ? "row" : "column"),
          gap,
          align: "start",
          maxWidth: avail,
        },
        [
          renderCard(content, "main", state, avail),
          Show(
            () => state.arrangement() < 2,
            () => renderCard(compare, "compare", state, avail),
          ),
          Show(
            () => state.arrangement() === summaryAt,
            () => renderCard(compareSummary ?? "", "summary", state, avail),
          ),
        ],
      );
    },
    arrangements,
  );
  return node;
}

export interface ToastOptions {
  readonly tone?: "neutral" | "success" | "warning" | "danger";
  /** Seconds. Default 3. */
  readonly duration?: number;
}

interface Toast extends ToastOptions {
  readonly id: number;
  readonly content: string | Content;
}

/** Short messages that go away by themselves. Mount its `Toasts(queue)` once. */
export interface ToastQueue {
  readonly items: ReadSignal<readonly Toast[]>;
  show(content: string | Content, options?: ToastOptions): () => void;
}

export function createToasts(ui: Ui): ToastQueue {
  const items = signal<readonly Toast[]>([]);
  let nextId = 1;
  return {
    items,
    show(content, options = {}) {
      const id = nextId++;
      const remove = () => items.update((list) => list.filter((t) => t.id !== id));
      items.update((list) => [...list, { ...options, id, content }]);
      const cancel = ui.after(options.duration ?? 3, remove);
      return () => {
        cancel();
        remove();
      };
    },
  };
}

const TONES = {
  neutral: { background: "surface", color: "text", borderColor: "border" },
  success: { background: "success", color: "onSuccess", borderColor: "success" },
  warning: { background: "warning", color: "onWarning", borderColor: "warning" },
  danger: { background: "danger", color: "onDanger", borderColor: "danger" },
} as const satisfies Record<string, Style>;

export function Toasts(queue: ToastQueue): UiChild {
  const ui = useUi();
  const toast = (item: ReadSignal<Toast>) => {
    const { content, tone = "neutral" } = item();
    return Box(
      {
        role: "status",
        paddingX: 16,
        paddingY: 10,
        maxWidth: "90%",
        radius: "md",
        borderWidth: 1,
        shadow: "md",
        transition: { duration: "normal", layout: true },
        enter: { opacity: 0, y: 24 },
        exit: { opacity: 0, scale: 0.95 },
        style: TONES[tone],
      },
      typeof content === "string" ? Text(content) : content(),
    );
  };
  return Overlay(true, () =>
    Box(
      {
        position: "absolute",
        inset: 0,
        hit: "ignoreSelf",
        justify: "end",
        align: "center",
        gap: "sm",
        style: () => {
          const { paddingBottom, ...safe } = safeAreaPadding(ui.viewport());
          return { ...safe, paddingBottom: Number(paddingBottom) + 24 };
        },
      },
      For(queue.items, toast, { by: (item) => item.id }),
    ),
  );
}
