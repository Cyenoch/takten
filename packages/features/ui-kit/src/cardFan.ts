import {
  computed,
  onCleanup,
  read,
  signal,
  type Reactive,
  type ReadSignal,
  Box,
  createInteraction,
  type BoxProps,
  For,
  type UiChild,
  pan,
  type UiNode,
} from "@takten/ui";
import { FOCUS_RING, NO_RING } from "@takten/ui/compose";

export interface CardState {
  readonly index: ReadSignal<number>;
  readonly hovered: ReadSignal<boolean>;
  readonly focused: ReadSignal<boolean>;
  readonly dragging: ReadSignal<boolean>;
  readonly playReady: ReadSignal<boolean>;
}

export interface CardFanProps<T> extends Omit<BoxProps, "children"> {
  readonly cards: Reactive<readonly T[]>;
  readonly by?: (card: T, index: number) => unknown;
  /** Card width in UI units. Default 96. */
  readonly cardWidth?: number;
  /** Card height in UI units. Default 136. */
  readonly cardHeight?: number;
  /** Total fan spread angle in radians. Default 0.55. */
  readonly maxArc?: number;
  /** Vertical arc drop at the outer edges in UI units. Default 20. */
  readonly arcDrop?: number;
  /** Horizontal center-to-center spacing between adjacent cards. Default 64. */
  readonly spacing?: number;
  /** Vertical lift when hovered or focused in UI units. Default 24. */
  readonly hoverLift?: number;
  /** Upward drag distance (in UI units) required to play a card on release. Default 70. */
  readonly playThreshold?: number;
  readonly onPlay?: (card: T, index: number) => void;
  readonly onSelect?: (card: T, index: number) => void;
  readonly renderCard?: (card: ReadSignal<T>, state: CardState) => UiChild;
  readonly children?: (card: ReadSignal<T>, state: CardState) => UiChild;
}

/**
 * Arc/fan hand-of-cards layout supporting hover/focus lift, drag-to-play threshold with spring snap-back
 * cancel, and keyboard/gamepad navigation.
 */
export function CardFan<T>(
  props: CardFanProps<T>,
  render?: (card: ReadSignal<T>, state: CardState) => UiChild,
): UiNode {
  const {
    cards,
    by,
    cardWidth = 96,
    cardHeight = 136,
    maxArc = 0.55,
    arcDrop = 20,
    spacing = 64,
    hoverLift = 24,
    playThreshold = 70,
    onPlay,
    onSelect,
    renderCard,
    children,
    style,
    ...rest
  } = props;
  const body = render ?? renderCard ?? children;
  if (!body) throw new Error("[ui] CardFan requires a card renderer");

  const cardSlots = new Set<{ readonly node: UiNode; readonly index: ReadSignal<number> }>();
  const list = computed(() => read(cards));
  const count = () => list().length;
  const fanWidth = () => Math.max(cardWidth, (Math.max(1, count()) - 1) * spacing + cardWidth);

  const renderSlot = (card: ReadSignal<T>, index: ReadSignal<number>): UiNode => {
    const interaction = createInteraction();
    const dragging = signal(false);
    const playReady = signal(false);
    let canceled = false;

    const pose = computed(() => {
      const n = count();
      const i = index();
      const t = n <= 1 ? 0 : (i / (n - 1)) * 2 - 1;
      const spread = Math.min(maxArc, Math.max(0, n - 1) * 0.14);
      const angle = t * spread * 0.5;
      const centerOffset = (i - (n - 1) * 0.5) * spacing;
      const x = (fanWidth() - cardWidth) * 0.5 + centerOffset;
      const y = t * t * arcDrop;
      return { x, y, angle };
    });

    const active = () => interaction.hovered() || interaction.focused();

    const inner = Box(
      {
        width: cardWidth,
        height: cardHeight,
        radius: "md",
        background: "surface",
        borderWidth: 1,
        borderColor: () => (playReady() ? "accent" : active() ? "borderStrong" : "border"),
        shadow: () => (dragging() ? "lg" : active() ? "md" : "sm"),
        focusable: true,
        focusStyle: FOCUS_RING,
        style: NO_RING,
        interaction,
        onPress() {
          if (onSelect) onSelect(card(), index());
          else if (interaction.focused.peek()) onPlay?.(card(), index());
        },
        onPointerCancel() {
          canceled = true;
          dragging.set(false);
          playReady.set(false);
        },
        onNavigate(dir) {
          if (dir !== "left" && dir !== "right") return false;
          const nextIdx = index() + (dir === "right" ? 1 : -1);
          for (const slot of cardSlots) {
            if (slot.index() === nextIdx && !slot.node.disposed) {
              slot.node.ui.focus.set(slot.node);
              return true;
            }
          }
          return true;
        },
      },
      body(card, {
        index,
        hovered: interaction.hovered,
        focused: interaction.focused,
        dragging,
        playReady,
      }),
    );

    pan(inner, {
      transition: "spring",
      onStart() {
        canceled = false;
        dragging.set(true);
      },
      onMove(_x, _y, _totalX, totalY) {
        playReady.set(-totalY >= playThreshold);
      },
      settle(release) {
        const shouldPlay = !canceled && -release.totalY >= playThreshold;
        canceled = false;
        dragging.set(false);
        playReady.set(false);
        if (shouldPlay) onPlay?.(card(), index());
        return { x: 0, y: 0 };
      },
    });

    const entry = { node: inner, index };
    cardSlots.add(entry);
    onCleanup(() => cardSlots.delete(entry));

    return Box(
      {
        position: "absolute",
        left: () => pose().x,
        top: () => pose().y - (!dragging() && active() ? hoverLift : 0),
        width: cardWidth,
        height: cardHeight,
        rotate: () => (dragging() ? 0 : pose().angle),
        scale: () => (!dragging() && active() ? 1.08 : 1),
        zIndex: () => (dragging() ? 200 : active() ? 100 + index() : index()),
        transition: "spring",
        hit: "ignoreSelf",
      },
      inner,
    );
  };

  return Box(
    {
      role: "group",
      width: fanWidth,
      height: cardHeight + arcDrop + hoverLift,
      hit: "ignoreSelf",
      ...rest,
      style,
    },
    For(list, (card, index) => renderSlot(card, index), {
      by: by ? (item) => by(item, list().indexOf(item)) : (item) => item,
      animate: false,
    }),
  );
}
