import { Popover as Base } from "@base-ui/react/popover";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import {
  createContext,
  useContext,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";

import { usePopupRoot } from "./popupRoot";
import { ScrollFade } from "./scrollFade";
import { shared } from "./shared";
import { OutsideToolbar } from "./toolbar";

const styles = stylex.create({
  popup: {
    display: "flex",
    flexDirection: "column",
    minWidth: "var(--anchor-width)",
    overflow: "hidden",
  },
  scroller: {
    flex: "1 1 auto",
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    overflow: "auto",
  },
});

const PopoverOpenContext = createContext(true);

/** Whether the enclosing `Popover` is currently open (becomes false immediately on close, before exit animations end). */
export const usePopoverOpen = (): boolean => useContext(PopoverOpenContext);

/** Something that a button opens next to itself. Escape and a press outside close it. */
export function Popover({
  label,
  trigger,
  disabled = false,
  ownScroll = false,
  align = "start",
  open: controlledOpen,
  onOpenChange,
  style,
  children,
}: {
  /** What the popup is called. */
  readonly label: string;
  readonly trigger: ReactElement;
  readonly disabled?: boolean;
  /** Content manages its own scrolling (e.g. Picker) so the popover must not wrap it in a scroller. */
  readonly ownScroll?: boolean;
  readonly align?: "start" | "center" | "end";
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly style?: StyleXStyles;
  /** Gets the function that closes this open instance. */
  readonly children: (close: () => void) => ReactNode;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const [mount, setMount] = useState<{
    readonly wasOpen: boolean;
    readonly key: number;
    readonly session: object;
  }>(() => ({ wasOpen: false, key: 0, session: {} }));
  if (open !== mount.wasOpen) {
    setMount(
      open ? { wasOpen: true, key: mount.key + 1, session: {} } : { ...mount, wasOpen: false },
    );
  }
  const activeSession = open ? mount.session : null;
  const latestSession = useRef<object | null>(activeSession);
  latestSession.current = activeSession;

  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const closeSession = mount.session;
  const close = () => {
    if (latestSession.current === closeSession) setOpen(false);
  };

  const root = usePopupRoot();
  const content = (
    <PopoverOpenContext value={open}>
      <OutsideToolbar key={mount.key}>{children(close)}</OutsideToolbar>
    </PopoverOpenContext>
  );
  return (
    <Base.Root open={open} onOpenChange={setOpen}>
      <Base.Trigger disabled={disabled} render={trigger} />
      <Base.Portal container={root}>
        <Base.Positioner
          align={align}
          sideOffset={4}
          collisionPadding={8}
          {...stylex.props(shared.layer)}
        >
          <Base.Popup aria-label={label} {...stylex.props(shared.popup, styles.popup, style)}>
            {ownScroll ? content : <ScrollFade style={styles.scroller}>{content}</ScrollFade>}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
