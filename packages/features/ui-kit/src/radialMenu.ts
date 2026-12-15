import {
  computed,
  createSelector,
  onCleanup,
  read,
  signal,
  watch,
  type Reactive,
  type ReadSignal,
  Box,
  Column,
  type BoxProps,
  For,
  Show,
  useUi,
  type UiChild,
  Icon,
  type IconName,
  type IconShape,
  type Direction,
  Text,
  FocusScope,
} from "@takten/ui";
import { FOCUS_RING, NO_RING } from "@takten/ui/compose";

export interface RadialMenuItem<T = string> {
  readonly id: T;
  readonly label: Reactive<string>;
  readonly icon?: IconName | IconShape;
  readonly disabled?: boolean;
}

export interface RadialMenuProps<T = string> extends Omit<BoxProps, "onSelect" | "children"> {
  /** Whether the wheel is open. Default true. */
  readonly open?: Reactive<boolean>;
  readonly items: Reactive<readonly RadialMenuItem<T>[]>;
  /** Outer radius in UI units. Default 120. */
  readonly radius?: number;
  /** Inner pointer deadzone radius in UI units. Default 28. */
  readonly deadzone?: number;
  /** Gamepad stick deadzone (0..1). Default 0.35. */
  readonly stickDeadzone?: number;
  /** Angle of sector 0 in radians (`-Math.PI / 2` = top). Default `-Math.PI / 2`. */
  readonly startAngle?: number;
  readonly onSelect: (item: RadialMenuItem<T>, index: number) => void;
  readonly onCancel?: () => void;
  readonly onHighlight?: (index: number | undefined) => void;
  readonly centerLabel?: Reactive<string | undefined>;
}

const TAU = 6.283185307179586;
const SECTOR_W = 68;
const SECTOR_H = 52;

type HighlightOwner = "none" | "stick" | "pointer" | "keyboard";
type PointerPressState =
  { readonly kind: "idle" } | { readonly kind: "pressed"; readonly pointerId: number };

/** Returns the sector index for vector `(dx, dy)` outside `deadzone`, or undefined when inside deadzone. */
export function sectorAtVector(
  dx: number,
  dy: number,
  deadzone: number,
  count: number,
  startAngle: number,
): number | undefined {
  if (count <= 0) return undefined;
  const dist = Math.hypot(dx, dy);
  if (dist < deadzone) return undefined;
  const sector = TAU / count;
  const angle = Math.atan2(dy, dx);
  const offset = (((angle - (startAngle - sector * 0.5)) % TAU) + TAU) % TAU;
  return Math.min(count - 1, Math.floor(offset / sector));
}

const DIR_VEC: Readonly<Record<Direction, readonly [number, number]>> = {
  up: [0, -1],
  right: [1, 0],
  down: [0, 1],
  left: [-1, 0],
};

/**
 * Polar radial selection menu supporting pointer angle + deadzone, gamepad stick vector + deadzone,
 * keyboard directional navigation, and spring highlight/selection feel.
 */
export function RadialMenu<T = string>(props: RadialMenuProps<T>): UiChild {
  const {
    open = true,
    items,
    radius = 120,
    deadzone = 28,
    stickDeadzone = 0.35,
    startAngle = -Math.PI / 2,
    onSelect,
    onCancel,
    onHighlight,
    centerLabel,
    style,
    ...rest
  } = props;
  if (!(radius > 0 && Number.isFinite(radius))) {
    throw new RangeError(`[ui] RadialMenu radius must be > 0, got ${radius}`);
  }
  if (!(deadzone >= 0 && Number.isFinite(deadzone))) {
    throw new RangeError(`[ui] RadialMenu deadzone must be >= 0, got ${deadzone}`);
  }

  return Show(open, () => {
    const ui = useUi();
    const highlighted = signal<number | undefined>(undefined);
    const isHighlighted = createSelector(highlighted);
    const diameter = radius * 2;
    const itemRadius = Math.max(deadzone + 20, radius * 0.68);
    let highlightOwner: HighlightOwner = "none";
    let pointerState: PointerPressState = { kind: "idle" };

    const setHighlight = (next: number | undefined, owner: HighlightOwner) => {
      const list = read(items);
      const valid =
        next !== undefined && next >= 0 && next < list.length && !list[next]?.disabled
          ? next
          : undefined;
      highlightOwner = valid === undefined ? "none" : owner;
      if (highlighted.peek() === valid) return;
      highlighted.set(valid);
      onHighlight?.(valid);
    };

    const confirmSelection = () => {
      const idx = highlighted.peek();
      if (idx === undefined) return;
      const item = read(items)[idx];
      if (item && !item.disabled) onSelect(item, idx);
    };

    watch(() => {
      const list = read(items);
      const cur = highlighted.peek();
      if (cur !== undefined && (cur >= list.length || list[cur]?.disabled)) {
        setHighlight(undefined, "none");
      }
    });

    onCleanup(() => {
      pointerState = { kind: "idle" };
    });

    onCleanup(
      ui.onFrame(() => {
        const pads = ui.input.allGamepads();
        if (pads.length === 0) {
          if (highlightOwner === "stick") setHighlight(undefined, "none");
          return;
        }
        const pad = pads[0]!;
        const ax = pad.axes[0] ?? 0;
        const ay = pad.axes[1] ?? 0;
        const count = read(items).length;
        const idx = sectorAtVector(ax, ay, stickDeadzone, count, startAngle);
        if (idx !== undefined) {
          setHighlight(idx, "stick");
        } else if (highlightOwner === "stick") {
          setHighlight(undefined, "none");
        }
      }),
    );

    const indexed = computed(() => read(items).map((item, index) => ({ item, index })));

    const updateFromLocal = (lx: number, ly: number): boolean => {
      const dx = lx - radius;
      const dy = ly - radius;
      if (Math.hypot(dx, dy) > radius) {
        setHighlight(undefined, "none");
        return false;
      }
      const count = read(items).length;
      setHighlight(sectorAtVector(dx, dy, deadzone, count, startAngle), "pointer");
      return true;
    };

    const sectorNode = (
      entry: ReadSignal<{ readonly item: RadialMenuItem<T>; readonly index: number }>,
    ) => {
      const active = (): boolean => isHighlighted(entry().index)();
      const pos = () => {
        const count = Math.max(1, read(items).length);
        const angle = startAngle + (entry().index * TAU) / count;
        return {
          x: radius + Math.cos(angle) * itemRadius - SECTOR_W * 0.5,
          y: radius + Math.sin(angle) * itemRadius - SECTOR_H * 0.5,
        };
      };
      return Column(
        {
          role: "menuitem",
          position: "absolute",
          left: () => pos().x,
          top: () => pos().y,
          width: SECTOR_W,
          height: SECTOR_H,
          justify: "center",
          align: "center",
          gap: 2,
          paddingX: "xs",
          radius: "md",
          borderWidth: 1,
          hit: "ignoreAll",
          transition: "bouncy",
          disabled: () => entry().item.disabled,
          scale: () => (active() ? 1.14 : 1),
          background: () => (active() ? "accent/25" : "surface"),
          borderColor: () => (active() ? "accent" : "border"),
        },
        [
          () => {
            const icon = entry().item.icon;
            return icon !== undefined
              ? Icon({
                  name: icon,
                  size: 18,
                  color: () => (active() ? "accent" : "text"),
                })
              : undefined;
          },
          Text(() => read(entry().item.label), {
            fontSize: "xs",
            fontWeight: "bold",
            textWrap: "none",
            textOverflow: "ellipsis",
            maxLines: 1,
            color: () => (active() ? "text" : "textMuted"),
          }),
        ],
      );
    };

    const centerText = computed(() => {
      const idx = highlighted();
      if (idx !== undefined) {
        const item = read(items)[idx];
        if (item) return read(item.label);
      }
      return centerLabel !== undefined ? read(centerLabel) : undefined;
    });

    const dial = Box(
      {
        role: "menuitem",
        position: "absolute",
        left: 0,
        top: 0,
        width: diameter,
        height: diameter,
        radius: "full",
        hit: "block",
        autoFocus: true,
        focusable: true,
        focusStyle: FOCUS_RING,
        style: NO_RING,
        onPointerDown(e) {
          if (pointerState.kind === "pressed") {
            e.capture();
            return;
          }
          const at = e.local();
          if (Math.hypot(at.x - radius, at.y - radius) > radius) {
            e.capture();
            return;
          }
          pointerState = { kind: "pressed", pointerId: e.id };
          e.capture();
          updateFromLocal(at.x, at.y);
          rest.onPointerDown?.(e);
        },
        onPointerMove(e) {
          const at = e.local();
          if (pointerState.kind === "pressed") {
            if (pointerState.pointerId !== e.id) return;
            updateFromLocal(at.x, at.y);
          } else {
            updateFromLocal(at.x, at.y);
          }
          rest.onPointerMove?.(e);
        },
        onPointerUp(e) {
          if (pointerState.kind !== "pressed" || pointerState.pointerId !== e.id) {
            rest.onPointerUp?.(e);
            return;
          }
          pointerState = { kind: "idle" };
          const at = e.local();
          const inside = updateFromLocal(at.x, at.y);
          if (!inside) {
            onCancel?.();
          } else if (highlighted.peek() !== undefined) {
            confirmSelection();
          } else if (
            Math.hypot(at.x - radius, at.y - radius) < deadzone &&
            read(items).length > 0
          ) {
            onCancel?.();
          }
          rest.onPointerUp?.(e);
        },
        onPointerCancel(e) {
          if (pointerState.kind === "pressed" && pointerState.pointerId !== e.id) return;
          pointerState = { kind: "idle" };
          setHighlight(undefined, "none");
          rest.onPointerCancel?.(e);
        },
        onNavigate(dir) {
          const pads = ui.input.allGamepads();
          const pad = pads[0];
          if (pad && Math.hypot(pad.axes[0] ?? 0, pad.axes[1] ?? 0) >= stickDeadzone) {
            return true;
          }
          const list = read(items);
          const count = list.length;
          if (count === 0) return true;
          const [vx, vy] = DIR_VEC[dir];
          const idx = sectorAtVector(vx, vy, 0, count, startAngle);
          if (idx !== undefined && !list[idx]?.disabled) {
            setHighlight(idx, "keyboard");
          } else {
            const cur = highlighted.peek() ?? -1;
            const step = dir === "right" || dir === "down" ? 1 : -1;
            for (let k = 1; k <= count; k++) {
              const cand = (cur + step * k + count) % count;
              if (!list[cand]?.disabled) {
                setHighlight(cand, "keyboard");
                break;
              }
            }
          }
          return true;
        },
        onPress() {
          confirmSelection();
          rest.onPress?.();
        },
      },
      [
        For(indexed, sectorNode, { by: (e) => e.item.id, animate: false }),
        Box(
          {
            position: "absolute",
            left: radius - deadzone,
            top: radius - deadzone,
            width: deadzone * 2,
            height: deadzone * 2,
            radius: "full",
            background: "sunken",
            borderWidth: 1,
            borderColor: () => (highlighted() === undefined ? "borderStrong" : "border"),
            justify: "center",
            align: "center",
            hit: "ignoreAll",
          },
          Show(centerText, (text) =>
            Text(text, {
              fontSize: "xs",
              fontWeight: "bold",
              color: "text",
              textWrap: "none",
              textOverflow: "ellipsis",
              maxLines: 1,
              paddingX: "xs",
            }),
          ),
        ),
      ],
    );

    return FocusScope(
      {
        role: "menu",
        width: diameter,
        height: diameter,
        radius: "full",
        background: "surface/85",
        borderWidth: 1,
        borderColor: "border",
        shadow: "lg",
        ...rest,
        style: [NO_RING, style].flat(),
        onBack() {
          onCancel?.();
          return true;
        },
      },
      dial,
    );
  });
}
