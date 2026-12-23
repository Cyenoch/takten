import { Tabs as Base } from "@base-ui/react/tabs";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";

import { IconButton } from "./button";
import { Icon, type IconSource } from "./icon";
import { ContextMenu, Menu, MenuItems } from "./menu";
import { useScrollFade } from "./scrollFade";
import { shared } from "./shared";
import { attachTabListWheel, hasHorizontalOverflow, scrollActiveTabIntoView } from "./tabsModel";
import { color, font, motion, radius, size, space } from "./tokens.stylex";

const ALL_TABS_LABEL = "All tabs";
const ACTIVE_TAB_HINT = "Active";

const styles = stylex.create({
  root: { display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 },
  head: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
    height: size.tab,
  },
  dockHead: { containerType: "inline-size" },
  dockTab: {
    paddingInline: { default: space.l, "@container (max-width: 300px)": 3 },
    gap: { default: space.s, "@container (max-width: 300px)": space.xs },
  },
  list: {
    flex: "1 1 0",
    display: "flex",
    alignItems: "stretch",
    height: "100%",
    minWidth: 0,
    paddingInlineEnd: space.s,
    overflowX: "auto",
    scrollbarWidth: "none",
  },
  listNear: { flex: "0 1 auto" },
  tab: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
    // Wide enough for every panel's name; only longer labels end in an ellipsis.
    maxWidth: 200,
    overflow: "hidden",
    paddingInline: space.l,
    borderStartStartRadius: radius.panel,
    borderStartEndRadius: radius.panel,
    whiteSpace: "nowrap",
    cursor: "default",
    userSelect: "none",
    color: { default: color.muted, ":hover": color.ink, "[data-active]": color.ink },
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
      "[data-active]": color.panel,
    },
    transitionProperty: "color, background-color",
    transitionDuration: motion.fast,
  },
  tabLabel: { minWidth: 0 },
  title: { paddingInline: space.l, fontWeight: font.strong },
  end: {
    position: "relative",
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    marginInlineStart: "auto",
    paddingInlineEnd: space.xs,
    backgroundColor: color.frame,
  },
  endDivider: {
    flexShrink: 0,
    width: 1,
    height: 14,
    marginInlineStart: space.xs,
    marginInlineEnd: space.s,
    backgroundColor: color.line,
  },
  /** In a wide panel the other end is far from what it is about. */
  near: { marginInlineStart: 24, paddingInlineEnd: 0, backgroundColor: color.panel },
  surface: {
    flex: "1 1 0",
    display: "flex",
    flexDirection: "column",
    minWidth: 0,
    minHeight: 0,
    overflow: "hidden",
    borderRadius: radius.panel,
    backgroundColor: color.panel,
  },
  body: {
    flex: "1 1 0",
    minWidth: 0,
    minHeight: 0,
    // What gets the focus must not end up below a head that stays at the top.
    scrollPaddingTop: `calc(${size.control} + 2 * ${size.inset})`,
    outline: "none",
  },
  scroll: {
    overflow: "auto",
    /** A scrollbar that comes must not move what is in it. */
    scrollbarGutter: "stable",
  },
  own: { overflow: "hidden" },
  /** The tab above it goes into it without a corner. */
  first: { borderStartStartRadius: 0 },
  onPanel: { boxShadow: `inset 0 -1px 0 ${color.line}` },
  onPanelTab: {
    borderStartStartRadius: 0,
    borderStartEndRadius: 0,
    backgroundColor: { default: "transparent", ":hover": color.hover },
    fontWeight: { default: font.regular, "[data-active]": font.strong },
    boxShadow: { default: "none", "[data-active]": `inset 0 -2px 0 ${color.accent}` },
  },
  square: { borderRadius: 0 },
});

export interface TabItem {
  readonly id: string;
  readonly title: string;
  readonly icon?: IconSource;
  readonly badge?: ReactNode;
}

/** Tabs that belong to the surface below them. A single one is only the title of that surface. */
export function Tabs({
  label,
  tabs,
  shown,
  end,
  onPanel = false,
  ownScroll = false,
  style,
  onShow,
  onTabDown,
  menuOf,
  children,
}: {
  readonly label: string;
  readonly tabs: readonly TabItem[];
  readonly shown: string;
  /** In the row with the tabs: at its other end, or with `onPanel` right behind them. */
  readonly end?: ReactNode;
  /** They are inside of a panel instead of being its head. */
  readonly onPanel?: boolean;
  /** Its content has scrollbars of its own. */
  readonly ownScroll?: boolean;
  readonly style?: StyleXStyles;
  onShow(id: string): void;
  /** Where dragging a tab starts. */
  onTabDown?(id: string, event: PointerEvent<HTMLElement>): void;
  /** What a secondary click on a tab opens. */
  menuOf?(id: string): ReactNode;
  /** The content of the tab that is shown. */
  readonly children: ReactNode;
}) {
  const [only] = tabs;
  const single = tabs.length === 1 && only !== undefined;
  const fadeRef = useScrollFade<HTMLDivElement>();
  const listRef = useRef<HTMLDivElement | null>(null);
  const listFadeRef = useScrollFade<HTMLDivElement>(listRef, "x");
  const [overflowing, setOverflowing] = useState(false);
  const tabOrderKey = tabs.map((tab) => tab.id).join("\0");

  useLayoutEffect(() => {
    if (single) {
      setOverflowing(false);
      return;
    }
    const list = listRef.current;
    if (!list) return;
    const sync = () => setOverflowing(hasHorizontalOverflow(list));
    sync();
    const Resize = list.ownerDocument?.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
    if (typeof Resize !== "function") return;
    const observer = new Resize(sync);
    observer.observe(list);
    return () => observer.disconnect();
  }, [single, tabOrderKey]);

  useEffect(() => {
    if (!single) scrollActiveTabIntoView(listRef.current);
  }, [single, shown, tabOrderKey, overflowing]);

  useEffect(() => {
    if (single) return;
    return attachTabListWheel(listRef.current);
  }, [single]);

  const withMenu = (id: string, tab: ReactElement) =>
    menuOf ? (
      <ContextMenu key={id} trigger={tab}>
        {menuOf(id)}
      </ContextMenu>
    ) : (
      tab
    );
  return (
    <Base.Root
      value={shown}
      onValueChange={(id: string) => onShow(id)}
      {...stylex.props(styles.root, style)}
    >
      <div
        data-tabs={onPanel ? undefined : ""}
        {...stylex.props(styles.head, onPanel && styles.onPanel, !onPanel && styles.dockHead)}
      >
        {single ? (
          withMenu(
            only.id,
            <h2
              data-tab={onPanel ? undefined : only.id}
              onPointerDown={(event) => onTabDown?.(only.id, event)}
              {...stylex.props(styles.title, shared.ellipsis)}
            >
              {only.title}
            </h2>,
          )
        ) : (
          <Base.List
            ref={listFadeRef}
            aria-label={label}
            {...stylex.props(styles.list, onPanel && styles.listNear)}
          >
            {tabs.map(({ id, title, icon, badge }) =>
              withMenu(
                id,
                <Base.Tab
                  key={id}
                  value={id}
                  title={title}
                  data-tab={onPanel ? undefined : id}
                  onPointerDown={(event) => onTabDown?.(id, event)}

                  {...stylex.props(
                    styles.tab,
                    !onPanel && styles.dockTab,
                    onPanel && styles.onPanelTab,
                    shared.focus,
                  )}
                >
                  {icon && <Icon name={icon} size={14} />}
                  <span {...stylex.props(styles.tabLabel, shared.ellipsis)}>{title}</span>
                  {badge}
                </Base.Tab>,
              ),
            )}
          </Base.List>
        )}
        {(overflowing || end) && (
          <div
            data-tabs-end={onPanel ? undefined : ""}
            {...stylex.props(styles.end, onPanel && styles.near)}
          >
            {!single && (
              <span aria-hidden data-tabs-divider="" {...stylex.props(styles.endDivider)} />
            )}
            {overflowing && (
              <Menu trigger={<IconButton small icon="down" label={ALL_TABS_LABEL} />}>
                <MenuItems
                  items={tabs.map(({ id, title, icon }) => ({
                    id,
                    title,
                    ...(icon !== undefined && { icon }),
                    ...(id === shown && { hint: ACTIVE_TAB_HINT }),
                    run: () => onShow(id),
                  }))}
                />
              </Menu>
            )}
            {end}
          </div>
        )}
      </div>
      <div
        {...stylex.props(
          styles.surface,
          !single && shown === only?.id && styles.first,
          onPanel && styles.square,
        )}
      >
        {single ? (
          <div
            ref={ownScroll ? undefined : fadeRef}
            data-panel={only.id}
            tabIndex={-1}
            {...stylex.props(styles.body, ownScroll ? styles.own : styles.scroll)}
          >
            {children}
          </div>
        ) : (
          <Base.Panel
            key={shown}
            value={shown}
            ref={ownScroll ? undefined : fadeRef}
            data-panel={shown}
            tabIndex={-1}
            {...stylex.props(styles.body, ownScroll ? styles.own : styles.scroll)}
          >
            {children}
          </Base.Panel>
        )}
      </div>
    </Base.Root>
  );
}
