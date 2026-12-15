import { markStyle, type UiNode } from "./node";
import { createContext, read, untrack, useContext, watch, type Reactive } from "@takten/signals";
import type { Theme } from "./theme";

/** The nodes that follow one theme. */
export interface ThemeScope {
  theme(): Theme;
  /** Without subscribing. */
  current(): Theme;
  readonly nodes: Set<UiNode>;
}

export const ThemeContext = createContext<ThemeScope>("theme");

/** Restyles its nodes when the theme changes. Lives as long as the current component. */
export function createThemeScope(theme: Reactive<Theme>): ThemeScope {
  const nodes = new Set<UiNode>();
  watch(() => {
    read(theme);
    for (const node of nodes) markStyle(node);
  });
  return { theme: () => read(theme), current: () => untrack(() => read(theme)), nodes };
}

/** The theme at this place of the tree; read it in a binding to follow changes. */
export function useTheme(): () => Theme {
  return useContext(ThemeContext).theme;
}
