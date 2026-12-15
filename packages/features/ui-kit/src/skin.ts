import {
  useTheme,
  type ControlSize,
  type PartState,
  type Style,
  type ThemeParts,
} from "@takten/ui";

import type { ButtonVariant } from "./button";
import type { Side } from "./place";
import type { PortraitFit, PrefabPortraitStatus } from "./prefabPortrait";
import type { Tone } from "./slider";

/** The look of a part: a style, or a function of its state. */
export type PartStyle<S> = Style | ((state: S) => Style);

/** The state of a button (`"button.root"`). */
export type ButtonState = {
  readonly variant: ButtonVariant;
  readonly size: ControlSize;
  readonly focused: boolean;
  readonly hovered: boolean;
  readonly pressed: boolean;
  readonly disabled: boolean;
};

/** The state of a toggle switch (`"toggle.root"`, `"toggle.track"`, `"toggle.thumb"`). */
export type ToggleState = {
  readonly checked: boolean;
  readonly focused: boolean;
  readonly hovered: boolean;
  readonly pressed: boolean;
  readonly disabled: boolean;
};

/** The state of a progress bar (`"progressbar.track"`, `"progressbar.fill"`, `"progressbar.trail"`). */
export type ProgressBarState = {
  /** Clamped progress from 0 to 1. */
  readonly value: number;
  readonly tone: Tone;
  readonly trail: boolean;
};

/** The state of the card of a tip (`"tooltip.card"`). */
export type TipCardState = {
  /** `main`, the `compare` card, or the `compareSummary` in its place. */
  readonly card: "main" | "compare" | "summary";
  /** It had to get narrower to fit beside its anchor. */
  readonly narrowed: boolean;
  /** In a corner of its area instead of beside its anchor. */
  readonly docked: boolean;
  readonly side: Side;
  /** Shown because its anchor has its seat's visible focus. */
  readonly focused: boolean;
};

/** The state of the panel of a popover (`"popover.panel"`) or menu (`"menu.panel"`). */
export type PanelState = {
  readonly side: Side;
  /** It had to get smaller than its content to fit; what is in it scrolls. */
  readonly narrowed: boolean;
};

/** The state of a row of a menu or select (`"menu.item"`). */
export type MenuItemState = {
  /** Has the visible focus of its seat (keyboard or gamepad). */
  readonly focused: boolean;
  readonly hovered: boolean;
  readonly pressed: boolean;
  /** Skipped and does nothing. */
  readonly disabled: boolean;
  /** Can be reached but refuses to be chosen, and says why. */
  readonly unavailable: boolean;
  readonly hasSubmenu: boolean;
  /** The side its submenu opens on. */
  readonly side: Side;
};

/** The state of a popup arrow (`"arrow.root"`, `"popover.arrow"`, `"tooltip.arrow"`). */
export type ArrowState = {
  /** Side of the anchor the popup sits on. */
  readonly side: Side;
  readonly docked: boolean;
  readonly narrowed: boolean;
};

/** The state of a tab button (`"tabs.tab"`). */
export type TabState = {
  readonly id: string;
  readonly index: number;
  readonly selected: boolean;
  readonly focused: boolean;
  readonly hovered: boolean;
  readonly pressed: boolean;
  readonly disabled: boolean;
};

/** The state of the active tab indicator (`"tabs.indicator"`). */
export type TabIndicatorState = {
  readonly id: string;
  readonly index: number;
};

/** The state of a prefab portrait (`"portrait.root"`, `"portrait.frame"`). */
export type PrefabPortraitState = {
  readonly status: PrefabPortraitStatus;
  readonly fit: PortraitFit;
};

/** The parts of the kit a theme can give a look to, with their states. */
export interface KitParts {
  readonly "tooltip.card"?: PartStyle<TipCardState>;
  readonly "tooltip.arrow"?: PartStyle<ArrowState>;
  readonly "popover.panel"?: PartStyle<PanelState>;
  readonly "popover.arrow"?: PartStyle<ArrowState>;
  readonly "arrow.root"?: PartStyle<ArrowState>;
  /** Default: the look of `"popover.panel"`. */
  readonly "menu.panel"?: PartStyle<PanelState>;
  /** Rows of menus and selects. */
  readonly "menu.item"?: PartStyle<MenuItemState>;
  readonly "button.root"?: PartStyle<ButtonState>;
  readonly "toggle.root"?: PartStyle<ToggleState>;
  readonly "toggle.track"?: PartStyle<ToggleState>;
  readonly "toggle.thumb"?: PartStyle<ToggleState>;
  readonly "progressbar.track"?: PartStyle<ProgressBarState>;
  readonly "progressbar.fill"?: PartStyle<ProgressBarState>;
  readonly "progressbar.trail"?: PartStyle<ProgressBarState>;
  readonly "tabs.tab"?: PartStyle<TabState>;
  readonly "tabs.indicator"?: PartStyle<TabIndicatorState>;
  readonly "portrait.root"?: PartStyle<PrefabPortraitState>;
  readonly "portrait.frame"?: PartStyle<PrefabPortraitState>;
}

/**
 * The kit's parts for `Theme.parts`, typed: `createTheme(darkTheme, { parts: kitParts({ "tooltip.card": ... }) })`.
 * The kit gives each part only the state named for it in `KitParts`.
 */
export const kitParts = (parts: KitParts): ThemeParts => parts as ThemeParts;

const apply = <S>(part: PartStyle<S>, state: () => S): Style =>
  typeof part === "function" ? part(state()) : part;

/**
 * A style input for a part: the instance's own look if it has one, else the first of `names` the theme has, else
 * `fallback`. It follows the theme and whatever `state` reads, without calling `state` when the part is static.
 */
export function partStyle<S extends PartState>(
  names: readonly string[],
  own: PartStyle<S> | undefined,
  fallback: PartStyle<S>,
  state: () => S,
): () => Style {
  const theme = useTheme();
  return () => {
    if (own !== undefined) return apply(own, state);
    const parts = theme().parts;
    for (const name of names) {
      const part = parts?.[name];
      if (part !== undefined) return apply(part as PartStyle<S>, state);
    }
    return apply(fallback, state);
  };
}
