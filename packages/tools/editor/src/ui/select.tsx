import { Select as Base } from "@base-ui/react/select";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";

import { Icon } from "./icon";
import { usePopupRoot } from "./popupRoot";
import { useScrollFade } from "./scrollFade";
import { shared } from "./shared";
import { useButtonBase, useInToolbar } from "./toolbar";
import { color, space } from "./tokens.stylex";

const styles = stylex.create({
  trigger: {
    flexShrink: 0,
    maxWidth: "100%",
  },
  inToolbar: {
    width: "auto",
    minWidth: 60,
  },
  popup: {
    display: "flex",
    flexDirection: "column",
    minWidth: "var(--anchor-width)",
    overflow: "hidden",
  },
  list: {
    flex: "1 1 auto",
    minHeight: 0,
    padding: space.s,
    overflow: "auto",
  },
  item: {
    backgroundColor: {
      default: "transparent",
      "[data-highlighted]": color.hover,
      "[data-selected]": color.accentSoft,
      "[data-selected][data-highlighted]": color.accentSoft,
    },
  },
});

/** One of a few fixed values. For many, or for what people search by name, there is `Choice`. */
export function Select<T extends string | number>({
  label,
  value,
  items,
  disabled = false,
  style,
  onChange,
}: {
  readonly label: string;
  readonly value: T;
  readonly items: readonly {
    readonly value: T;
    readonly title: string;
    readonly disabled?: boolean;
  }[];
  readonly disabled?: boolean;
  readonly style?: StyleXStyles;
  onChange(value: NoInfer<T>): void;
}) {
  const Trigger = useButtonBase();
  const inToolbar = useInToolbar();
  const root = usePopupRoot();
  const listRef = useScrollFade<HTMLDivElement>();
  return (
    <Base.Root
      value={value}
      items={items.map((item) => ({ value: item.value, label: item.title }))}
      disabled={disabled}
      onValueChange={(next) => next !== null && onChange(next)}
    >
      <Base.Trigger
        aria-label={label}
        render={<Trigger />}
        {...stylex.props(
          shared.field,
          shared.trigger,
          styles.trigger,
          inToolbar && styles.inToolbar,
          style,
        )}
      >
        <span {...stylex.props(shared.grow, shared.ellipsis)}>
          <Base.Value />
        </span>
        <Icon name="down" size={12} />
      </Base.Trigger>
      <Base.Portal container={root}>
        <Base.Positioner
          alignItemWithTrigger={false}
          align="start"
          sideOffset={4}
          collisionPadding={8}
          {...stylex.props(shared.layer)}
        >
          <Base.Popup {...stylex.props(shared.popup, styles.popup)}>
            <Base.List ref={listRef} {...stylex.props(styles.list)}>
              {items.map((item) => (
                <Base.Item
                  key={item.value}
                  value={item.value}
                  disabled={item.disabled ?? false}
                  {...stylex.props(shared.item, styles.item)}
                >
                  <Base.ItemText {...stylex.props(shared.grow)}>{item.title}</Base.ItemText>
                  <Base.ItemIndicator>
                    <Icon name="check" size={14} />
                  </Base.ItemIndicator>
                </Base.Item>
              ))}
            </Base.List>
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
