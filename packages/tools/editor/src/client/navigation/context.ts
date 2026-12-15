import { createContext, useContext } from "react";

import type { NavigationController } from "./controller";

const NavigationContext = createContext<NavigationController | null>(null);

export const NavigationProvider = NavigationContext.Provider;

export function useNavigation(): NavigationController {
  const nav = useContext(NavigationContext);
  if (nav === null) {
    throw new Error("[editor] useNavigation must be called inside NavigationProvider");
  }
  return nav;
}

export function useOptionalNavigation(): NavigationController | null {
  return useContext(NavigationContext);
}
