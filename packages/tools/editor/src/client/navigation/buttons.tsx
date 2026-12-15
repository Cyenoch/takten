import * as stylex from "@stylexjs/stylex";

import { IconButton } from "../../ui";
import { space } from "../../ui/tokens.stylex";
import { t } from "../messages";
import { shortcutLabel } from "../shortcuts";
import { Store, useStore } from "../store";
import type { NavigationSnapshot } from "./controller";
import { useOptionalNavigation } from "./context";
import { describeNavigationLocation } from "./model";
import { navigationBackShortcut, navigationForwardShortcut } from "./plugin";

const FALLBACK_NAV_STORE = new Store<NavigationSnapshot>({
  entries: [],
  cursor: -1,
  canGoBack: false,
  canGoForward: false,
  peekBack: null,
  peekForward: null,
});

const styles = stylex.create({
  group: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    flexShrink: 0,
    WebkitAppRegion: "no-drag",
  },
});

export function NavigationButtons() {
  const nav = useOptionalNavigation();
  const snapshot = useStore(nav?.store ?? FALLBACK_NAV_STORE, (state) => state);
  if (!nav) return null;

  const backTarget = snapshot.peekBack;
  const forwardTarget = snapshot.peekForward;
  const backLabel = backTarget
    ? t.navigate.backTo(describeNavigationLocation(backTarget.location))
    : t.navigate.back;
  const forwardLabel = forwardTarget
    ? t.navigate.forwardTo(describeNavigationLocation(forwardTarget.location))
    : t.navigate.forward;

  return (
    <div data-window-no-drag="" {...stylex.props(styles.group)}>
      <IconButton
        icon="back"
        label={backLabel}
        shortcut={shortcutLabel(navigationBackShortcut())}
        disabled={!snapshot.canGoBack}
        onClick={() => void nav.back()}
      />
      <IconButton
        icon="forward"
        label={forwardLabel}
        shortcut={shortcutLabel(navigationForwardShortcut())}
        disabled={!snapshot.canGoForward}
        onClick={() => void nav.forward()}
      />
    </div>
  );
}
