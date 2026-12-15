import {
  createSelector,
  read,
  type Reactive,
  type ReadSignal,
  Box,
  Grid,
  type BoxProps,
  Index,
  Show,
  useTouchSize,
  type UiChild,
  type UiNode,
  repeat,
  type Style,
  Draggable,
  DropTarget,
  useDragged,
} from "@takten/ui";

import { halfOf, type ItemStack } from "./stacks";

export interface SlotRef {
  /** The `name` of its grid. */
  readonly grid: string;
  readonly index: number;
}

export interface SlotMove {
  readonly from: SlotRef;
  readonly to: SlotRef;
  readonly count: number;
}

export interface ItemGridProps<T> extends Omit<BoxProps, "columns" | "children"> {
  readonly slots: Reactive<readonly (ItemStack<T> | undefined)[]>;
  readonly columns: number;
  /** Side of a slot. Default 56. */
  readonly slotSize?: number;
  /** Tells grids in one `DragArea` apart, such as a bag and a chest. Default "". */
  readonly name?: string;
  /** Currently selected slot index. Uses O(1) `createSelector` updates when changed. */
  readonly selected?: Reactive<number | undefined>;
  /** Something was put down. `transfer` says what becomes of both slots; the grid itself changes nothing. */
  readonly onMove: (move: SlotMove) => void;
  /** Tapped or clicked without moving it. */
  readonly onSelect?: (index: number) => void;
  readonly children?: (stack: ReadSignal<ItemStack<T>>, selected: ReadSignal<boolean>) => UiChild;
}

/** What a grid carries. */
class Carried {
  constructor(
    readonly from: SlotRef,
    readonly half: boolean,
    readonly all: () => number,
  ) {}

  get count(): number {
    return this.half ? halfOf(this.all()) : this.all();
  }
}

const NOT_SELECTED: ReadSignal<boolean> = () => false;
const SLOT_SELECTED: Style = { borderWidth: 2, borderColor: "accent" };
const SLOT_UNSELECTED: Style = { borderWidth: 0, borderColor: "transparent" };

/**
 * Slots for an inventory, inside a `DragArea`. A drag, or confirm on a gamepad, picks up a stack; a long press, the right
 * mouse button or the gamepad's west button picks up half of it.
 */
export function ItemGrid<T>(
  props: ItemGridProps<T>,
  item?: (stack: ReadSignal<ItemStack<T>>, selected: ReadSignal<boolean>) => UiChild,
): UiNode {
  const {
    slots,
    columns,
    slotSize,
    name = "",
    selected,
    onMove,
    onSelect,
    children,
    ...box
  } = props;
  const renderItem = item ?? children;
  if (!renderItem) throw new Error("[ui] ItemGrid requires an item renderer");
  const dragged = useDragged();
  const touch = useTouchSize();
  const side = () => slotSize ?? touch(56);
  const isSelected = selected !== undefined ? createSelector(() => read(selected)) : undefined;

  const slot = (stack: ReadSignal<ItemStack<T> | undefined>, index: number): UiNode => {
    const ref: SlotRef = { grid: name, index };
    const slotSelected = isSelected ? isSelected(index) : NOT_SELECTED;
    const all = () => stack()?.count ?? 0;
    const [whole, half] = [new Carried(ref, false, all), new Carried(ref, true, all)];
    return DropTarget(
      {
        width: side,
        height: side,
        radius: "md",
        background: "sunken",
        ...(isSelected && {
          style: () => (slotSelected() ? SLOT_SELECTED : SLOT_UNSELECTED),
        }),
        accepts: (data) => data instanceof Carried && data !== whole && data !== half,
        onDrop(data) {
          const { from, count } = data as Carried;
          onMove({ from, to: ref, count });
        },
      },
      Show(stack, (shown) =>
        Draggable(
          {
            width: "100%",
            height: "100%",
            radius: "md",
            data: whole,
            longPressData: half,
            preview: (data) =>
              renderItem(() => ({ ...shown(), count: (data as Carried).count }), slotSelected),
            ...(onSelect && { onPress: () => onSelect(index) }),
          },
          // While half of it is carried, the rest is still there. Of a single one nothing is.
          Box(
            { grow: 1, opacity: () => (dragged() === half && all() === 1 ? 0.4 : 1) },
            renderItem(() => {
              const there = shown();
              const left = dragged() === half ? there.count - half.count : there.count;
              return { ...there, count: left || there.count };
            }, slotSelected),
          ),
        ),
      ),
    );
  };
  return Grid({ columns: () => repeat(columns, side()), gap: "xs", ...box }, Index(slots, slot));
}
