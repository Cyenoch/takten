import {
  createContext,
  Provide,
  signal,
  tryUseContext,
  type Content,
  type FocusShortcutBinding,
  type FocusShortcuts,
  type PlayerSlot,
  type Signal,
  type Ui,
  type UiChild,
} from "@takten/ui";

/** Tips of one screen that open one after another without waiting, and whose detail tips can be turned off. */
export interface TooltipGroup {
  /** Whether tips opened by focus show for `seat` (default: the tips of no seat). */
  details(seat?: PlayerSlot): boolean;
  setDetails(shown: boolean, seat?: PlayerSlot): void;
  toggleDetails(seat?: PlayerSlot): void;
  /**
   * A named shortcut that toggles the details of `seat`, to put among the shortcuts of the screen's focus scope or
   * seat: `ui.focus.bindShortcuts({ details: group.shortcut({ keys: ["KeyT"], gamepadButtons: [3] }) })`.
   */
  shortcut(binding: FocusShortcutBinding, seat?: PlayerSlot): FocusShortcuts[string];
  /** @internal Whether a tip of `seat` is open or was just now, so the next one opens at once. */
  warm(seat: PlayerSlot | undefined): boolean;
  /** @internal A tip of `seat` opened; returns what to call when it closes. */
  hold(seat: PlayerSlot | undefined): () => void;
}

export interface TooltipGroupOptions {
  /** Seconds after the last tip of a seat closed during which the next one still opens at once. Default 0.3. */
  readonly skipDelay?: number;
  /** Whether tips opened by focus show at first. Default true. */
  readonly details?: boolean;
}

/** Seat key of tips whose anchor belongs to no seat. */
const NO_SEAT = -1;

interface SeatState {
  readonly details: Signal<boolean>;
  warm: boolean;
  open: number;
  cool: (() => void) | undefined;
}

/**
 * A group for the tips of a screen: give it to them with `TooltipGroupProvider` or their `group` prop. Once a tip
 * of a seat is open, the next one of that seat opens without its delay, as players move along a row of items.
 */
export function createTooltipGroup(ui: Ui, options: TooltipGroupOptions = {}): TooltipGroup {
  const { skipDelay = 0.3, details = true } = options;
  const seats = new Map<number, SeatState>();
  const of = (seat: number): SeatState => {
    let state = seats.get(seat);
    if (!state) {
      state = { details: signal(details), warm: false, open: 0, cool: undefined };
      seats.set(seat, state);
    }
    return state;
  };
  const group: TooltipGroup = {
    details: (seat) => of(seat ?? NO_SEAT).details(),
    setDetails: (shown, seat) => of(seat ?? NO_SEAT).details.set(shown),
    toggleDetails: (seat) => {
      const state = of(seat ?? NO_SEAT).details;
      state.set(!state.peek());
    },
    shortcut: (binding, seat) => ({ ...binding, onPress: () => group.toggleDetails(seat) }),
    warm: (seat) => of(seat ?? NO_SEAT).warm,
    hold(seat) {
      const state = of(seat ?? NO_SEAT);
      state.cool?.();
      state.cool = undefined;
      state.open++;
      state.warm = true;
      return () => {
        state.open--;
        if (state.open > 0) return;
        state.cool = ui.after(skipDelay, () => (state.warm = false));
      };
    },
  };
  return group;
}

const GroupContext = createContext<TooltipGroup>("tooltip group");

/** Gives the tips made inside `content` the group `group`. */
export const TooltipGroupProvider = (group: TooltipGroup, content: Content | UiChild): UiChild =>
  Provide(GroupContext, group, content);

/** The group of the tips made here, if any. */
export const useTooltipGroup = (): TooltipGroup | undefined => tryUseContext(GroupContext);
