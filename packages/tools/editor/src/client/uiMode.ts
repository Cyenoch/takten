import { Store } from "./store";

/** Active center-stage UI workspace mode flag (`Scene | UI | Code`). */
export const uiPreviewModeStore = new Store<{ readonly active: boolean }>({
  active: false,
});

/** Enters or exits the center-stage `UI` preview workspace mode. */
export function setUiPreviewWorkspaceActive(active: boolean): void {
  if (uiPreviewModeStore.state.active !== active) {
    uiPreviewModeStore.set({ active });
  }
}
