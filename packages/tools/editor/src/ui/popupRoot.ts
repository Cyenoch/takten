import { createContext, use } from "react";

/** The page that popups open in. Panels in a browser window of their own give the body of that window. */
export const PopupRoot = createContext<HTMLElement | null>(null);

/** For the `container` of portals; undefined is the page of the editor. */
export const usePopupRoot = (): HTMLElement | undefined => use(PopupRoot) ?? undefined;
