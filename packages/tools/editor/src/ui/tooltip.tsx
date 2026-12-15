import { Tooltip as Base } from "@base-ui/react/tooltip";
import * as stylex from "@stylexjs/stylex";
import type { ReactElement, ReactNode } from "react";

import { usePopupRoot } from "./popupRoot";
import { shared } from "./shared";
import { color, radius, size, space } from "./tokens.stylex";

const styles = stylex.create({
  popup: {
    display: "flex",
    alignItems: "baseline",
    gap: space.l,
    maxWidth: "min(320px, var(--available-width, 100vw), calc(100vw - 16px))",
    maxHeight: "min(280px, var(--available-height, 100vh), calc(100vh - 16px))",
    overflow: "hidden",
    paddingInline: space.l,
    paddingBlock: space.s,
    borderRadius: radius.control,
    fontSize: size.small,
    overflowWrap: "anywhere",
    pointerEvents: "none",
  },
  error: { color: color.error },
  hint: {
    flexShrink: 0,
    whiteSpace: "nowrap",
    color: color.muted,
  },
});

/** Once for the whole page, so that the next tooltip comes without a delay. */
export function TooltipProvider({ children }: { readonly children: ReactNode }) {
  return <Base.Provider delay={500}>{children}</Base.Provider>;
}

/** Says what its child is when the pointer or the focus stays on it. */
export function Tooltip({
  text,
  hint,
  open,
  error = false,
  children,
}: {
  readonly text: string;
  /** Such as a shortcut. */
  readonly hint?: string | undefined;
  /** Shown or not whatever the pointer does, as for what is wrong with a field while it is edited. */
  readonly open?: boolean;
  /** Says what is wrong, in the colour of errors. */
  readonly error?: boolean;
  readonly children: ReactElement;
}) {
  const root = usePopupRoot();
  return (
    <Base.Root disableHoverablePopup {...(open !== undefined && { open })}>
      <Base.Trigger render={children} />
      <Base.Portal container={root}>
        <Base.Positioner sideOffset={8} collisionPadding={8} {...stylex.props(shared.layer)}>
          <Base.Popup
            {...(error && { role: "alert" })}
            {...stylex.props(shared.popup, styles.popup, error && styles.error)}
          >
            {text}
            {hint !== undefined && <span {...stylex.props(styles.hint)}>{hint}</span>}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
