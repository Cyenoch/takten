import {
  computed,
  read,
  type Reactive,
  type ReadSignal,
  Row,
  type BoxProps,
  useTouchSize,
  type UiChild,
  Icon,
  VirtualList,
  type ScrollNode,
  type ScrollProps,
  type Style,
} from "@takten/ui";
import { useValue, type Bindable } from "./value";

type ListBase = Omit<ScrollProps, "scroll" | "children">;

const ROW: Style = {
  paddingX: 10,
  gap: "sm",
  radius: "sm",
  background: "neutral/0",
  height: "100%",
};
const ROW_STATES = {
  hoverStyle: { background: "neutral" },
  focusStyle: { outlineWidth: 2, outlineOffset: -2, outlineColor: "focus" },
  pressStyle: { background: "neutralPressed" },
} as const satisfies BoxProps;

const selectedStyle = (on: boolean): Style => (on ? { background: "accent/25" } : {});

export interface ListBoxProps<T> extends ListBase {
  readonly items: Reactive<readonly T[]>;
  /** Identifies an item; what the selection consists of. */
  readonly by: (item: T) => string | number;
  readonly selected: Bindable<ReadonlySet<string | number>>;
  readonly onSelectionChange?: (selected: ReadonlySet<string | number>) => void;
  /** Pressing toggles items instead of moving the selection. Default false. */
  readonly multiple?: boolean;
  /** Default 40. */
  readonly rowHeight?: number;
  readonly lanes?: Reactive<number>;
  /** An item that was already selected was pressed again. */
  readonly onActivate?: (item: T) => void;
  readonly children?: (item: ReadSignal<T>) => UiChild;
}

/** A long list, or with `lanes` a grid, whose items can be selected. */
export function ListBox<T>(
  props: ListBoxProps<T> & { readonly children: (item: ReadSignal<T>) => UiChild },
): ScrollNode;
export function ListBox<T>(
  props: ListBoxProps<T>,
  row: (item: ReadSignal<T>) => UiChild,
): ScrollNode;
export function ListBox<T>(
  props: ListBoxProps<T>,
  row?: (item: ReadSignal<T>) => UiChild,
): ScrollNode {
  const {
    items,
    by,
    selected,
    onSelectionChange,
    multiple,
    rowHeight,
    lanes,
    onActivate,
    children,
    ...rest
  } = props;
  const renderRow = row ?? children;
  if (!renderRow) throw new Error("[ui] ListBox requires a row render callback");
  const touch = useTouchSize();
  const selection = useValue<ReadonlySet<string | number>>({
    value: selected,
    ...(onSelectionChange && { onChange: onSelectionChange }),
  });
  const press = (item: T) => {
    const key = by(item);
    const before = selection.get();
    if (before.has(key)) onActivate?.(item);
    if (!multiple) {
      if (!before.has(key) || before.size > 1) selection.set(new Set([key]));
      return;
    }
    const next = new Set(before);
    if (!next.delete(key)) next.add(key);
    selection.set(next);
  };
  return VirtualList<T>(
    {
      role: "listbox",
      ...rest,
      each: items,
      by,
      itemHeight: rowHeight ?? (() => touch(40)),
      itemGap: 2,
      ...(lanes !== undefined && { lanes }),
    },
    (item) =>
      Row(
        {
          role: "option",
          ...ROW_STATES,
          style: [ROW, () => selectedStyle(selection.get().has(by(item())))],
          onPress: () => press(item()),
        },
        renderRow(item),
      ),
  );
}

export interface TreeProps<T> extends ListBase {
  readonly roots: Reactive<readonly T[]>;
  readonly by: (item: T) => string | number;
  readonly childrenOf: (item: T) => readonly T[];
  readonly expanded: Bindable<ReadonlySet<string | number>>;
  readonly onExpandedChange?: (expanded: ReadonlySet<string | number>) => void;
  readonly selected?: Bindable<string | number | undefined>;
  readonly onSelect?: (item: T) => void;
  readonly rowHeight?: number;
  /** Width of one level. Default 18. */
  readonly indent?: number;
  readonly children?: (item: ReadSignal<T>) => UiChild;
}

/** Of the arrow that opens a row. */
const ARROW = 18;

interface TreeRow<T> {
  readonly item: T;
  readonly depth: number;
  readonly parent: boolean;
}

/** Nested items that open and close. Left and right do the same on the focused row. */
export function Tree<T>(
  props: TreeProps<T> & { readonly children: (item: ReadSignal<T>) => UiChild },
): ScrollNode;
export function Tree<T>(props: TreeProps<T>, row: (item: ReadSignal<T>) => UiChild): ScrollNode;
export function Tree<T>(props: TreeProps<T>, row?: (item: ReadSignal<T>) => UiChild): ScrollNode {
  const {
    roots,
    by,
    childrenOf,
    expanded,
    onExpandedChange,
    selected,
    onSelect,
    rowHeight,
    indent = 18,
    children,
    ...rest
  } = props;
  const renderRow = row ?? children;
  if (!renderRow) throw new Error("[ui] Tree requires a row render callback");
  const touch = useTouchSize();
  const arrowSlop = () => (touch(34) - ARROW) / 2;
  const open = useValue<ReadonlySet<string | number>>({
    value: expanded,
    ...(onExpandedChange && { onChange: onExpandedChange }),
  });
  const choice = useValue<string | number | undefined>({ value: selected });
  const rows = computed(() => {
    const out: TreeRow<T>[] = [];
    const visit = (list: readonly T[], depth: number) => {
      for (const item of list) {
        const below = childrenOf(item);
        out.push({ item, depth, parent: below.length > 0 });
        if (open.get().has(by(item))) visit(below, depth + 1);
      }
    };
    visit(read(roots), 0);
    return out;
  });
  const setOpen = (key: string | number, on: boolean) => {
    const next = new Set(open.get());
    if (on) next.add(key);
    else next.delete(key);
    open.set(next);
  };
  return VirtualList<TreeRow<T>>(
    {
      role: "tree",
      ...rest,
      each: rows,
      by: (entry) => by(entry.item),
      itemHeight: rowHeight ?? (() => touch(36)),
    },
    (entry) => {
      const key = () => by(entry().item);
      const isOpen = () => open.get().has(key());
      return Row(
        {
          role: "treeitem",
          ...ROW_STATES,
          style: [ROW, () => selectedStyle(choice.get() === key())],
          paddingLeft: () => Math.max(6, (touch(0) - ARROW) / 2) + entry().depth * indent,
          onNavigate(direction) {
            if (direction === "right" && entry().parent && !isOpen()) setOpen(key(), true);
            else if (direction === "left" && isOpen()) setOpen(key(), false);
            else return false;
            return true;
          },
          onPress() {
            choice.set(key());
            onSelect?.(entry().item);
          },
        },
        [
          Icon({
            name: "chevronRight",
            size: ARROW,
            color: "textMuted",
            transition: "fast",
            hitSlop: arrowSlop,
            hit: () => (entry().parent ? "auto" : "ignoreAll"),
            opacity: () => (entry().parent ? 1 : 0),
            rotate: () => (isOpen() ? Math.PI / 2 : 0),
            onPress: () => setOpen(key(), !isOpen()),
            focusable: false,
          }),
          renderRow(() => entry().item),
        ],
      );
    },
  );
}
