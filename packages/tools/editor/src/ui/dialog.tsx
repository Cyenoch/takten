import { Dialog as Base } from "@base-ui/react/dialog";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode, RefObject } from "react";

import { IconButton } from "./button";
import { usePopupRoot } from "./popupRoot";
import { shared } from "./shared";
import { OutsideToolbar } from "./toolbar";
import { color, font, motion, space } from "./tokens.stylex";

const styles = stylex.create({
  backdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 10,
    backgroundColor: color.scrim,
    transitionProperty: "opacity",
    transitionDuration: motion.fast,
    opacity: { default: 1, "[data-starting-style]": 0, "[data-ending-style]": 0 },
  },
  popup: {
    position: "fixed",
    zIndex: 10,
    insetInline: 0,
    marginInline: "auto",
    overflow: "hidden",
  },
  popupDefault: {
    top: "12vh",
    width: "min(560px, 90vw)",
    maxHeight: "70vh",
  },
  popupCommand: {
    top: "11vh",
    width: "min(640px, 92vw)",
    maxWidth: 640,
    maxHeight: "min(68vh, 560px)",
  },
  title: {
    display: "flex",
    alignItems: "center",
    minHeight: 40,
    paddingInlineStart: space.xl,
    paddingInlineEnd: 36,
    paddingBlock: space.l,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    fontWeight: font.strong,
    overflowWrap: "anywhere",
  },
  close: {
    position: "absolute",
    top: 10,
    insetInlineEnd: space.l,
    zIndex: 1,
  },
});

/** Above everything else, which cannot be used until it is closed. */
export function Dialog({
  label,
  titled = false,
  closeLabel = "Close",
  closeDisabled = false,
  size = "default",
  open,
  focus,
  onClose,
  children,
}: {
  readonly label: string;
  /** The label is also there to read. */
  readonly titled?: boolean;
  readonly closeLabel?: string;
  readonly closeDisabled?: boolean;
  readonly size?: "default" | "command";
  readonly open: boolean;
  /** What has the focus first. Default the first control. */
  readonly focus?: RefObject<HTMLElement | null>;
  onClose(): void;
  readonly children: ReactNode;
}) {
  return (
    <Base.Root open={open} onOpenChange={(next) => !next && !closeDisabled && onClose()}>
      <Base.Portal container={usePopupRoot()}>
        <Base.Backdrop {...stylex.props(styles.backdrop)} />
        <Base.Popup
          aria-modal
          {...(!titled && { "aria-label": label })}
          {...(focus && { initialFocus: focus })}
          {...stylex.props(
            shared.popup,
            styles.popup,
            size === "command" ? styles.popupCommand : styles.popupDefault,
          )}
        >
          {titled && (
            <>
              <Base.Title {...stylex.props(styles.title)}>{label}</Base.Title>
              <Base.Close
                disabled={closeDisabled}
                render={
                  <IconButton
                    icon="close"
                    label={closeLabel}
                    small
                    disabled={closeDisabled}
                    style={styles.close}
                  />
                }
              />
            </>
          )}
          <OutsideToolbar>{children}</OutsideToolbar>
        </Base.Popup>
      </Base.Portal>
    </Base.Root>
  );
}
