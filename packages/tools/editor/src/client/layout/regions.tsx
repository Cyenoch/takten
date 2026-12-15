import * as stylex from "@stylexjs/stylex";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";

import {
  Button,
  ContextMenu,
  IconButton,
  Menu,
  MenuItems,
  PopupRoot,
  shared,
  Splitter,
  Tabs,
} from "../../ui";
import { color, motion, radius, size, space } from "../../ui/tokens.stylex";
import { PluginErrorBoundary } from "../errorBoundary";
import { useExtensions } from "../hooks";
import { t } from "../messages";
import { shortcutLabel } from "../shortcuts";
import { useStore } from "../store";
import { panelActions, REGION_SHORTCUT } from "./actions";
import { dragPanel } from "./dragPanel";
import { DEFAULT_PANE_SIZES, LIMITS, type ShownGroup, type Side } from "./model";
import { PRESETS, type PresetName } from "./presets";
import { attachAwake, type Workspace } from "./workspace";

const MIN_PART = 15;

const fromLeft = stylex.keyframes({ from: { opacity: 0, transform: "translateX(-8px)" } });
const fromRight = stylex.keyframes({ from: { opacity: 0, transform: "translateX(8px)" } });
const fromBottom = stylex.keyframes({ from: { opacity: 0, transform: "translateY(8px)" } });

const styles = stylex.create({
  region: {
    position: "relative",
    flexShrink: 0,
    display: "flex",
    gap: size.gap,
    minWidth: 0,
    minHeight: 0,
    borderRadius: radius.panel,
    animationDuration: motion.normal,
    animationTimingFunction: motion.ease,
  },
  left: { flexDirection: "column", animationName: fromLeft },
  right: { flexDirection: "column", animationName: fromRight },
  bottom: { flexDirection: "row", animationName: fromBottom },
  width: (width: number) => ({ width }),
  height: (height: number) => ({ height }),
  group: { position: "relative", display: "flex", flexBasis: 0, minWidth: 0, minHeight: 0 },
  share: (flexGrow: number) => ({ flexGrow }),
  strip: {
    flexShrink: 0,
    display: "flex",
    gap: space.xs,
    borderRadius: radius.control,
    animationDuration: motion.normal,
    animationTimingFunction: motion.ease,
  },
  side: { flexDirection: "column", paddingBlock: space.xs },
  status: { height: size.row, color: color.muted },
  statusButton: {
    gap: space.m,
    height: "100%",
    paddingInline: space.l,
    color: { default: color.muted, ":hover": color.ink, "[aria-expanded=true]": color.ink },
  },
  marked: { position: "relative" },
  mark: { position: "absolute", top: -2, insetInlineEnd: -2, pointerEvents: "none" },
  /** Above the canvas, with the space between them open to it. */
  floats: {
    position: "absolute",
    inset: 0,
    zIndex: 3,
    display: "flex",
    gap: size.gap,
    // Their shadows fall on the canvas only.
    overflow: "hidden",
    pointerEvents: "none",
  },
  floatsMiddle: { flexGrow: 1 },
  float: {
    maxWidth: "100%",
    maxHeight: "100%",
    pointerEvents: "auto",
    borderRadius: radius.panel,
    backgroundColor: color.frame,
    boxShadow: color.shadow,
  },
  // Square where it ends with the canvas, whose dark corners would shine through otherwise.
  floatEnds: {
    borderEndStartRadius: 0,
    borderEndEndRadius: 0,
  },
  floatLeft: { borderStartStartRadius: 0 },
  floatRight: { borderStartEndRadius: 0 },
  away: { display: "flex", height: "100vh", padding: size.gap },
});

function PanelMenu({ workspace, id }: { readonly workspace: Workspace; readonly id: string }) {
  return <MenuItems items={panelActions(workspace, id)} />;
}

/** One place with its tabs, wherever it is. */
function Group({
  workspace,
  tabs,
  shown,
  end,
  onTabDown,
}: {
  readonly workspace: Workspace;
  readonly tabs: readonly string[];
  readonly shown: string;
  readonly end?: ReactNode;
  onTabDown?(id: string, event: Parameters<typeof dragPanel>[2]): void;
}) {
  useExtensions((state) => state.panels);
  const panels = tabs.map((id) => workspace.panel(id));
  const { render: Content, title, ownScroll = false } = workspace.panel(shown);
  return (
    <Tabs
      label={panels.map((panel) => panel.title).join(" ")}
      tabs={panels.map(({ id, title: name, icon, badge: PanelBadge }) => ({
        id,
        title: name,
        icon,
        badge: PanelBadge && (
          <PluginErrorBoundary compact label={`${name} badge`} resetKey={id}>
            <PanelBadge />
          </PluginErrorBoundary>
        ),
      }))}
      shown={shown}
      ownScroll={ownScroll}
      style={shared.grow}
      onShow={(id) => workspace.show(id)}
      onTabDown={(id, event) => {
        onTabDown?.(id, event);
        dragPanel(workspace, id, event);
      }}
      menuOf={(id) => <PanelMenu workspace={workspace} id={id} />}
      end={
        <>
          <Menu trigger={<IconButton small icon="more" label={t.layout.panelMenu(title)} />}>
            <PanelMenu workspace={workspace} id={shown} />
          </Menu>
          {end}
        </>
      }
    >
      <PluginErrorBoundary label={title} resetKey={shown}>
        <Content />
      </PluginErrorBoundary>
    </Tabs>
  );
}

const DockedGroup = memo(function DockedGroup({
  workspace,
  side,
  group,
  isLast,
}: {
  readonly workspace: Workspace;
  readonly side: Side;
  readonly group: ShownGroup;
  readonly isLast: boolean;
}) {
  const downRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const onGroupClickCapture = (event: MouseEvent<HTMLElement>) => {
    if (side !== "bottom") return;
    const target = event.target;
    const tab =
      target instanceof Element ? target.closest<HTMLElement>('[role="tab"][data-tab]') : null;
    if (!tab || tab.dataset.tab !== group.shown) {
      downRef.current = null;
      return;
    }
    const down = downRef.current;
    downRef.current = null;
    if (
      down &&
      event.detail > 0 &&
      Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    workspace.toggle("bottom");
  };
  return (
    <div
      style={{ display: "contents" }}
      onClickCapture={side === "bottom" ? onGroupClickCapture : undefined}
    >
      <Group
        workspace={workspace}
        tabs={group.tabs}
        shown={group.shown}
        onTabDown={
          side === "bottom"
            ? (_id, event) => {
                downRef.current =
                  event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
              }
            : undefined
        }
        {...(isLast && {
          end: (
            <IconButton
              small
              icon="minus"
              label={t.layout.fold}
              shortcut={shortcutLabel(REGION_SHORTCUT[side])}
              onClick={() => workspace.toggle(side)}
            />
          ),
        })}
      />
    </div>
  );
});

function useAwake(workspace: Workspace, section: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const element = section.current;
    return element ? attachAwake(workspace, element) : undefined;
  }, [workspace, section]);
}

interface Fit {
  readonly most: number;
  /** Otherwise it takes all of `most`. */
  readonly fits: boolean;
  /** Changes with the panels that are shown. */
  readonly shown: string;
}

/**
 * The height that the panels need, if that is less than they can have. Measured when they come, not while they change:
 * the canvas must not move while somebody works.
 */
function useFit(section: RefObject<HTMLElement | null>, { most, fits, shown }: Fit): number {
  const [fit, setFit] = useState(most);
  useLayoutEffect(() => {
    const element = section.current;
    if (!element || !fits) return;
    element.style.height = `${most}px`;
    const { top } = element.getBoundingClientRect();
    const needs = [...element.querySelectorAll<HTMLElement>("[data-panel]")].map(
      (body) => (body.lastElementChild?.getBoundingClientRect().bottom ?? 0) + body.scrollTop - top,
    );
    element.style.height = "";
    setFit(Math.max(LIMITS.bottom[0], Math.ceil(Math.max(...needs))));
  }, [section, most, fits, shown]);
  return fits ? Math.min(fit, most) : most;
}

function Docked({ workspace, side }: { readonly workspace: Workspace; readonly side: Side }) {
  const region = useStore(workspace, (state) => state.regions[side]);
  const sizing = useStore(workspace, (state) =>
    state.sizing?.side === side ? state.sizing : null,
  );
  const { groups } = region;
  const section = useRef<HTMLElement>(null);
  useAwake(workspace, section);
  const isSized = useStore(workspace, (state) => state.layout.regions[side].sized === true);
  const fit = useFit(section, {
    most: region.size,
    fits: side === "bottom" && !isSized && !groups.some((g) => workspace.panel(g.shown).ownScroll),
    shown: groups.map((group) => group.shown).join(" "),
  });
  const width = sizing && "size" in sizing ? sizing.size : fit;
  const [min, max] = workspace.limits(side);
  const currentLayout = useStore(workspace, (state) => state.current);
  const defaultSize = Object.hasOwn(PRESETS, currentLayout)
    ? PRESETS[currentLayout as PresetName].regions[side].size
    : DEFAULT_PANE_SIZES[side];
  const shareOf = (group: ShownGroup): number => {
    if (!sizing || !("part" in sizing)) return group.share;
    const both = groups
      .filter(({ index }) => index === sizing.first || index === sizing.second)
      .reduce((sum, { share }) => sum + share, 0);
    if (group.index === sizing.first) return both * (1 - sizing.part);
    return group.index === sizing.second ? both * sizing.part : group.share;
  };
  const name = t.layout.side[side];
  return (
    <section
      ref={section}
      data-region={side}
      tabIndex={-1}
      aria-label={name}
      {...stylex.props(
        styles.region,
        styles[side],
        side === "bottom" ? styles.height(width) : styles.width(width),
        shared.focus,
      )}
    >
      <Splitter
        side={side}
        label={t.app.resize(name)}
        value={width}
        min={min}
        max={max}
        defaultValue={defaultSize}
        onDrag={(next) => workspace.set({ sizing: next === null ? null : { side, size: next } })}
        onChange={(next) => workspace.resize(side, next)}
      />
      {groups.map((group, i) => {
        const before = groups[i - 1];
        const both = before ? shareOf(before) + shareOf(group) : 1;
        const change = (percent: number) => ({
          side,
          first: before?.index ?? 0,
          second: group.index,
          part: percent / 100,
        });
        return (
          <div
            key={group.index}
            data-group={`${side} ${group.index}`}
            {...stylex.props(styles.group, styles.share(shareOf(group)))}
          >
            {before && (
              <Splitter
                side={side === "bottom" ? "right" : "bottom"}
                label={t.app.resize(workspace.panel(group.shown).title)}
                value={(100 * shareOf(group)) / both}
                min={MIN_PART}
                max={100 - MIN_PART}
                step={5}
                defaultValue={50}
                perPixel={(splitter) => {
                  const own = splitter.parentElement as HTMLElement;
                  const other = own.previousElementSibling as HTMLElement;
                  const length = side === "bottom" ? "offsetWidth" : "offsetHeight";
                  return 100 / (own[length] + other[length]);
                }}
                onDrag={(percent) =>
                  workspace.set({ sizing: percent === null ? null : change(percent) })
                }
                onChange={(percent) => workspace.split(change(percent))}
              />
            )}
            <DockedGroup
              workspace={workspace}
              side={side}
              group={group}
              isLast={i === groups.length - 1}
            />
          </div>
        );
      })}
    </section>
  );
}

/** The edge of a folded region. At the bottom it is the status bar, with the same names as the tabs. */
function Strip({ workspace, side }: { readonly workspace: Workspace; readonly side: Side }) {
  const strip = useStore(workspace, (state) => state.regions[side].strip) ?? [];
  const float = useStore(workspace, (state) => state.floats[side]);
  const toggle = (id: string) => (float === id ? workspace.hideFloat(side) : workspace.show(id));
  return (
    <nav
      data-region={side}
      data-strip={side}
      tabIndex={-1}
      aria-label={t.layout.side[side]}
      {...stylex.props(
        styles.strip,
        side === "bottom" ? styles.status : styles.side,
        styles[side],
        shared.focus,
      )}
    >
      {side !== "bottom" && (
        <IconButton
          icon={DOCK_ICON[side]}
          label={t.layout.openSide[side]}
          shortcut={shortcutLabel(REGION_SHORTCUT[side])}
          onClick={() => workspace.expand(side)}
        />
      )}
      {strip.map((id) => {
        const { title, icon, badge: PanelBadge } = workspace.panel(id);
        const badge = PanelBadge && (
          <PluginErrorBoundary compact label={`${title} badge`} resetKey={id}>
            <PanelBadge />
          </PluginErrorBoundary>
        );
        if (side === "bottom") {
          return (
            <ContextMenu
              key={id}
              trigger={
                <Button
                  look="quiet"
                  icon={icon}
                  data-opens={id}
                  style={styles.statusButton}
                  onClick={() => workspace.show(id)}
                >
                  {title}
                  {badge}
                </Button>
              }
            >
              <PanelMenu workspace={workspace} id={id} />
            </ContextMenu>
          );
        }
        return (
          <ContextMenu
            key={id}
            trigger={
              <span {...stylex.props(styles.marked)}>
                <IconButton
                  data-opens={id}
                  icon={icon}
                  label={title}
                  aria-expanded={float === id}
                  onClick={() => toggle(id)}
                />
                {badge && <span {...stylex.props(styles.mark)}>{badge}</span>}
              </span>
            }
          >
            <PanelMenu workspace={workspace} id={id} />
          </ContextMenu>
        );
      })}
    </nav>
  );
}

export function Region({
  workspace,
  side,
}: {
  readonly workspace: Workspace;
  readonly side: Side;
}) {
  const isOpen = useStore(workspace, (state) => state.regions[side].groups.length > 0);
  const hasStrip = useStore(workspace, (state) => state.regions[side].strip !== null);
  if (isOpen) return <Docked workspace={workspace} side={side} />;
  return hasStrip ? <Strip workspace={workspace} side={side} /> : null;
}

function Float({
  workspace,
  side,
}: {
  readonly workspace: Workspace;
  readonly side: "left" | "right";
}) {
  const id = useStore(workspace, (state) => state.floats[side]);
  const length = useStore(workspace, (state) => state.regions[side].size);
  const squeezed = useStore(workspace, (state) => state.regions[side].squeezed);
  if (id === undefined) return null;
  const hide = () => {
    workspace.hideFloat(side);
    document.querySelector<HTMLElement>(`[data-opens="${id}"]`)?.focus();
  };
  const keyDown = (event: KeyboardEvent<HTMLElement>) => {
    const { target, currentTarget } = event;
    // Not for a popup or a field that uses the key itself.
    const own = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    if (event.key !== "Escape" || own || !currentTarget.contains(target as Node)) return;
    event.stopPropagation();
    hide();
  };
  return (
    <section
      data-float={side}
      tabIndex={-1}
      aria-label={workspace.panel(id).title}
      onKeyDown={keyDown}
      {...stylex.props(
        styles.region,
        styles[side],
        styles.float,
        styles.floatEnds,
        side === "left" && styles.floatLeft,
        side === "right" && styles.floatRight,
        styles.width(length),
        shared.focus,
      )}
    >
      <Group
        workspace={workspace}
        tabs={[id]}
        shown={id}
        end={
          <>
            {!squeezed && (
              <IconButton
                small
                icon={DOCK_ICON[side]}
                label={t.layout.dock}
                onClick={() => workspace.dock(id)}
              />
            )}
            <IconButton small icon="close" label={t.app.close} onClick={hide} />
          </>
        }
      />
    </section>
  );
}

const DOCK_ICON = { left: "dockLeft", right: "dockRight" } as const;

/** Panels that were opened from an edge. They lie over the canvas, so that it keeps its size. */
export function Floats({ workspace }: { readonly workspace: Workspace }) {
  return (
    <div {...stylex.props(styles.floats)}>
      <Float workspace={workspace} side="left" />
      <div {...stylex.props(styles.floatsMiddle)} />
      <Float workspace={workspace} side="right" />
    </div>
  );
}

function Away({
  workspace,
  id,
  page,
  onPage,
}: {
  readonly workspace: Workspace;
  readonly id: string;
  readonly page: Window;
  /** The window has a page now, with what its look and its keys need. */
  onPage(page: Document): () => void;
}) {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setRoot(page.document.body);
    return onPage(page.document);
  }, [page, onPage]);
  if (!root) return null;
  return createPortal(
    <PopupRoot value={root}>
      <div {...stylex.props(styles.away)}>
        <Group workspace={workspace} tabs={[id]} shown={id} />
      </div>
    </PopupRoot>,
    root,
  );
}

/** Panels in browser windows of their own. */
export function AwayPanels({
  workspace,
  onPage,
}: {
  readonly workspace: Workspace;
  onPage(page: Document): () => void;
}) {
  const away = useStore(workspace, (state) => state.away);
  return [...away].map(([id, page]) => (
    <Away key={id} workspace={workspace} id={id} page={page} onPage={onPage} />
  ));
}
