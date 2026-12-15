import { ContextMenu as BaseContext } from "@base-ui/react/context-menu";
import { Menu as Base } from "@base-ui/react/menu";
import * as stylex from "@stylexjs/stylex";
import type { ReactElement, ReactNode } from "react";

import { Icon, type IconSource } from "./icon";
import { usePopupRoot } from "./popupRoot";
import { ScrollFade } from "./scrollFade";
import { shared } from "./shared";
import { color, space } from "./tokens.stylex";

const styles = stylex.create({
  popup: {
    display: "flex",
    flexDirection: "column",
    minWidth: 180,
    overflow: "hidden",
  },
  scroller: {
    flex: "1 1 auto",
    minHeight: 0,
    padding: space.s,
    overflow: "auto",
  },
  separator: {
    height: 1,
    marginBlock: space.s,
    marginInline: space.l,
    backgroundColor: color.line,
  },
  // Titles start in one column, as in menus of the system.
  noIcon: { width: 16, flexShrink: 0 },
  choice: {
    backgroundColor: {
      default: "transparent",
      "[data-highlighted]": color.hover,
      "[data-checked]": color.accentSoft,
      "[data-checked][data-highlighted]": color.accentSoft,
    },
  },
});

export interface MenuEntry {
  readonly id: string;
  readonly title: string;
  readonly icon?: IconSource;
  /** Such as a shortcut. */
  readonly hint?: string | undefined;
  readonly disabled?: boolean;
  run(): void;
}

function Popup({ children }: { readonly children: ReactNode }) {
  return (
    <Base.Portal container={usePopupRoot()}>
      <Base.Positioner
        align="start"
        sideOffset={4}
        collisionPadding={8}
        {...stylex.props(shared.layer)}
      >
        <Base.Popup
          // After a click the button would look as if the keyboard were on it.
          finalFocus={(how) => how === "keyboard"}
          {...stylex.props(shared.popup, styles.popup)}
        >
          <ScrollFade style={styles.scroller}>{children}</ScrollFade>
        </Base.Popup>
      </Base.Positioner>
    </Base.Portal>
  );
}

export function MenuItems({ items }: { readonly items: readonly MenuEntry[] }) {
  const withIcons = items.some((item) => item.icon);
  return items.map(({ id, title, icon, hint, disabled = false, run }) => (
    <Base.Item key={id} disabled={disabled} onClick={run} {...stylex.props(shared.item)}>
      {icon ? <Icon name={icon} /> : withIcons && <span {...stylex.props(styles.noIcon)} />}
      <span {...stylex.props(shared.grow)}>{title}</span>
      {hint !== undefined && <span {...stylex.props(shared.muted)}>{hint}</span>}
    </Base.Item>
  ));
}

/** One of a few values, inside of a menu. The menu stays open to compare them, unless it `closes`. */
export function MenuChoice<T extends string>({
  title,
  value,
  items,
  closes = false,
  disabled = false,
  onChange,
}: {
  readonly title?: string;
  readonly value: T;
  readonly items: readonly { readonly value: T; readonly title: string }[];
  readonly closes?: boolean;
  readonly disabled?: boolean;
  onChange(value: T): void;
}) {
  return (
    <Base.Group>
      {title !== undefined && (
        <Base.GroupLabel {...stylex.props(shared.groupLabel)}>{title}</Base.GroupLabel>
      )}
      <Base.RadioGroup
        value={value}
        disabled={disabled}
        onValueChange={(next) => onChange(next as T)}
      >
        {items.map((item) => (
          <Base.RadioItem
            key={item.value}
            value={item.value}
            closeOnClick={closes}
            disabled={disabled}
            {...stylex.props(shared.item, styles.choice)}
          >
            <span {...stylex.props(shared.grow)}>{item.title}</span>
            <Base.RadioItemIndicator>
              <Icon name="check" size={14} />
            </Base.RadioItemIndicator>
          </Base.RadioItem>
        ))}
      </Base.RadioGroup>
    </Base.Group>
  );
}

export function MenuSeparator() {
  return <Base.Separator {...stylex.props(styles.separator)} />;
}

export function Menu({
  trigger,
  children,
}: {
  readonly trigger: ReactElement;
  readonly children: ReactNode;
}) {
  return (
    // The press that closes it also does what it is on.
    <Base.Root modal={false}>
      <Base.Trigger render={trigger} />
      <Popup>{children}</Popup>
    </Base.Root>
  );
}

/** A menu that opens at a place instead of at a button; `at` is in pixels of the window, null while it is closed. */
export function MenuAt({
  at,
  onClose,
  children,
}: {
  readonly at: { readonly x: number; readonly y: number } | null;
  onClose(): void;
  readonly children: ReactNode;
}) {
  return (
    <Base.Root open={at !== null} onOpenChange={(open) => !open && onClose()}>
      <Base.Portal container={usePopupRoot()}>
        <Base.Positioner
          anchor={{ getBoundingClientRect: () => DOMRect.fromRect({ ...at, width: 0, height: 0 }) }}
          align="start"
          sideOffset={8}
          collisionPadding={8}
          {...stylex.props(shared.layer)}
        >
          <Base.Popup {...stylex.props(shared.popup, styles.popup)}>
            <ScrollFade style={styles.scroller}>{children}</ScrollFade>
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}

/**
 * Opens at the pointer, after a secondary click or a long press on `trigger`. Something inside of it can keep it
 * closed with `event.stopPropagation()`.
 */
export function ContextMenu({
  trigger,
  children,
}: {
  readonly trigger: ReactElement;
  readonly children: ReactNode;
}) {
  return (
    <BaseContext.Root>
      <BaseContext.Trigger render={trigger} />
      <Popup>{children}</Popup>
    </BaseContext.Root>
  );
}
