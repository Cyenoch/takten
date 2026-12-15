import { Autocomplete } from "@base-ui/react/autocomplete";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";

import { IconButton } from "./button";
import { FieldButton } from "./fieldButton";
import { FileIcon } from "./fileIcon";
import { isComposing } from "./formValidation";
import { Icon } from "./icon";
import {
  chunkGridRows,
  clampThumbnailZoom,
  createPickerActivator,
  createPickerScrollController,
  findItems,
  gridColumnCount,
  isBrowseQuery,
  orderPickerItems,
  readPickerMemory,
  THUMBNAIL_DEFAULT_ZOOM,
  THUMBNAIL_MAX_ZOOM,
  THUMBNAIL_MIN_ZOOM,
  THUMBNAIL_ZOOM_STEP,
  writePickerMemory,
  type PickerActivator,
  type PickerItem,
  type PickerScrollController,
  type PickerTab,
} from "./pickerModel";
import { Popover } from "./popover";
import { shared } from "./shared";
import { color, font, radius, size, space } from "./tokens.stylex";

export { findItems, type PickerItem, type PickerTab };

const styles = stylex.create({
  picker: {
    display: "flex",
    flexDirection: "column",
    flex: "1 1 auto",
    minHeight: 0,
    minWidth: 260,
    maxHeight: "inherit",
  },
  pickerGrid: {
    minWidth: 340,
    maxWidth: 460,
  },
  search: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.l,
    height: 40,
    paddingInline: space.xl,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    color: color.muted,
  },
  input: { flexGrow: 1, minWidth: 0, color: color.ink, outline: "none" },
  controls: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s,
    minHeight: 30,
    paddingInline: space.l,
    paddingBlock: space.xs,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: color.raised,
  },
  tabs: {
    display: "flex",
    alignItems: "center",
    gap: 2,
    minWidth: 0,
  },
  tab: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    height: 22,
    paddingInline: space.m,
    borderRadius: radius.sm,
    fontSize: size.small,
    cursor: "default",
    userSelect: "none",
    color: { default: color.muted, ":hover": color.ink },
    backgroundColor: { default: "transparent", ":hover": color.hover },
  },
  tabActive: {
    backgroundColor: { default: color.accentSoft, ":hover": color.accentSoft },
    color: color.ink,
    fontWeight: font.strong,
  },
  tabSearchAll: {
    backgroundColor: { default: color.field, ":hover": color.field },
    color: color.inkSecondary,
    fontWeight: font.regular,
  },
  tabCount: {
    color: color.muted,
    fontSize: "10.5px",
    fontVariantNumeric: "tabular-nums",
  },
  searchAllHint: {
    marginInlineStart: space.xs,
    color: color.muted,
    fontSize: size.small,
    whiteSpace: "nowrap",
  },
  viewControls: {
    display: "flex",
    alignItems: "center",
    gap: 2,
    marginInlineStart: "auto",
    flexShrink: 0,
  },
  zoomReadout: {
    minWidth: 34,
    textAlign: "center",
    color: color.muted,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
    userSelect: "none",
  },
  list: {
    flexShrink: 1,
    minHeight: 0,
    maxHeight: 340,
    paddingInline: space.s,
    paddingBottom: space.l,
    overflowX: "hidden",
    overflowY: "auto",
  },
  long: { maxHeight: "min(64vh, 520px)" },
  section: { display: "flex", flexDirection: "column" },
  heading: {
    position: "sticky",
    top: 0,
    zIndex: 2,
    display: "flex",
    alignItems: "center",
    height: 26,
    paddingInline: space.l,
    backgroundColor: color.raised,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
    lineHeight: 1.2,
  },
  nextGroup: { marginTop: space.xs },
  item: {
    scrollMarginTop: 32,
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
      "[data-highlighted]": color.accentSoft,
    },
    opacity: 1,
  },
  current: {
    backgroundColor: {
      default: color.accentSoft,
      ":hover": color.accentSoft,
      "[data-highlighted]": color.accentSoft,
    },
    boxShadow: {
      default: "none",
      "[data-highlighted]": `inset 0 0 0 1px ${color.accent}`,
    },
  },
  checkIcon: { flexShrink: 0, color: color.accent },
  tag: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    height: 16,
    paddingInline: 5,
    borderRadius: radius.sm,
    backgroundColor: color.field,
    color: color.inkSecondary,
    fontSize: "10.5px",
    lineHeight: 1,
  },
  noIcon: { flexShrink: 0, width: 16 },
  picture: {
    flexShrink: 0,
    width: 28,
    height: 28,
    marginBlock: space.xs,
    objectFit: "contain",
    imageRendering: "pixelated",
    borderRadius: radius.sm,
  },
  gridSection: {
    display: "flex",
    flexDirection: "column",
    gap: space.s,
    paddingBlock: space.s,
  },
  gridRow: {
    display: "grid",
    gap: space.s,
    paddingInline: space.xs,
  },
  tile: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    alignItems: "stretch",
    gap: space.xs,
    minWidth: 0,
    padding: space.s,
    borderRadius: radius.control,
    scrollMarginTop: 32,
    outline: "none",
    cursor: "default",
    userSelect: "none",
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
      "[data-highlighted]": color.accentSoft,
    },
    color: { default: "inherit", "[data-disabled]": color.muted },
    opacity: { default: 1, "[data-disabled]": 0.6 },
  },
  tileThumb: {
    display: "grid",
    placeItems: "center",
    width: "100%",
    borderRadius: radius.sm,
    overflow: "hidden",
    backgroundColor: color.field,
  },
  tileImg: {
    width: "100%",
    height: "100%",
    objectFit: "contain",
    imageRendering: "pixelated",
  },
  tileCheck: {
    position: "absolute",
    top: 6,
    insetInlineEnd: 6,
    display: "grid",
    placeItems: "center",
    width: 16,
    height: 16,
    borderRadius: radius.sm,
    backgroundColor: color.raised,
    color: color.accent,
    boxShadow: color.shadow,
  },
  tileTag: {
    position: "absolute",
    top: 6,
    insetInlineStart: 6,
  },
  tileLabel: {
    width: "100%",
    textAlign: "center",
    fontSize: size.small,
  },
  off: { opacity: 0.6 },
  note: { paddingInline: space.xl, paddingBlock: space.l, color: color.muted },
});

export interface PickerProps {
  readonly items: readonly PickerItem[];
  /** In their place until something is typed. */
  readonly first?: readonly PickerItem[];
  readonly placeholder: string;
  readonly empty: string;
  readonly current?: string;
  /** As high as the window has room for. */
  readonly long?: boolean;
  readonly style?: StyleXStyles;
  /** Optional source/category filter tabs; typing in search combines results across all tabs. */
  readonly tabs?: readonly PickerTab[];
  readonly defaultTab?: string;
  /** Key used to persist scroll position, tab selection, view mode, and thumbnail zoom in memory. */
  readonly scrollMemoryKey?: string;
  readonly defaultViewMode?: "list" | "grid";
  readonly allowGrid?: boolean;
  readonly onSearchChange?: (text: string) => void;
  onPick(id: string): void;
}

/** A searchable list or grid: type to filter, arrows to move, Enter to choose. */
export function Picker({
  items,
  first = items,
  placeholder,
  empty,
  current,
  long = false,
  style,
  tabs,
  defaultTab,
  scrollMemoryKey,
  defaultViewMode = "list",
  allowGrid = false,
  onSearchChange,
  onPick,
}: PickerProps) {
  const initialMemory = scrollMemoryKey ? readPickerMemory(scrollMemoryKey) : undefined;
  const [text, setText] = useState("");
  const [activeTab, setActiveTab] = useState<string>(() => {
    const remembered = initialMemory?.activeTab;
    if (remembered !== undefined && tabs?.some((tab) => tab.id === remembered)) return remembered;
    return defaultTab ?? tabs?.[0]?.id ?? "all";
  });
  const hasPictures = useMemo(
    () => [...first, ...items].some((item) => item.picture !== undefined),
    [first, items],
  );
  const supportsGrid = allowGrid || hasPictures;
  const [viewMode, setViewMode] = useState<"list" | "grid">(() => {
    if (!supportsGrid) return "list";
    return initialMemory?.viewMode ?? defaultViewMode;
  });
  const [zoom, setZoom] = useState<number>(() =>
    clampThumbnailZoom(initialMemory?.zoom ?? THUMBNAIL_DEFAULT_ZOOM),
  );
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);

  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const activatorRef = useRef<PickerActivator | null>(null);
  activatorRef.current ??= createPickerActivator((id) => onPickRef.current(id));
  const activator = activatorRef.current;

  const hasIcons = useMemo(
    () => [...first, ...items].some((item) => item.icon ?? item.fileIconPath ?? item.picture),
    [first, items],
  );
  const isSearching = !isBrowseQuery(text);
  const { order, sections, safe } = useMemo(
    () => orderPickerItems(items, first, text, current, tabs ? activeTab : undefined),
    [items, first, text, current, tabs, activeTab],
  );

  const scrollEl = useRef<HTMLDivElement>(null);
  const itemElementsRef = useRef(new Map<number, HTMLElement>());
  const liveQueryRef = useRef(text);
  liveQueryRef.current = text;
  const scrollCtrlRef = useRef<PickerScrollController | null>(null);
  scrollCtrlRef.current ??= createPickerScrollController(scrollMemoryKey);
  const scrollCtrl = scrollCtrlRef.current;

  const isGrid = supportsGrid && viewMode === "grid";
  const hasSections = sections.length > 0;
  const columns = isGrid ? gridColumnCount((measuredWidth ?? 340) - 16, zoom, 4) : 1;

  useEffect(() => {
    const el = scrollEl.current;
    if (!el || !hasSections) {
      setMeasuredWidth(null);
      return;
    }
    const syncWidth = () => {
      if (el.clientWidth > 0) setMeasuredWidth(el.clientWidth);
    };
    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [hasSections, isGrid]);

  useLayoutEffect(() => {
    const el = scrollEl.current;
    if (isGrid && el && el.clientWidth > 0 && el.clientWidth !== measuredWidth) {
      setMeasuredWidth(el.clientWidth);
      return;
    }
    const status = scrollCtrl.tryRestore(el, {
      query: text,
      hasSections,
      isGrid,
      gridMeasured: measuredWidth !== null && measuredWidth > 0,
    });
    if (status === "initial" && el && current !== undefined) {
      const idx = order.findIndex((item) => item.id === current);
      if (idx >= 0) itemElementsRef.current.get(idx)?.scrollIntoView({ block: "nearest" });
      scrollCtrl.recordInitialScroll(el.scrollTop);
    }
  }, [text, hasSections, isGrid, measuredWidth, current, order, scrollCtrl]);

  const setItemRef = (itemIndex: number) => (node: HTMLElement | null) => {
    if (node) itemElementsRef.current.set(itemIndex, node);
    else itemElementsRef.current.delete(itemIndex);
  };

  const applyQuery = (next: string) => {
    const prev = liveQueryRef.current;
    liveQueryRef.current = next;
    scrollCtrl.onQueryChange(prev, next, scrollEl.current?.scrollTop ?? null);
    activator.onTextChange(next);
    setText(next);
    onSearchChange?.(next);
  };

  const switchTab = (tabId: string) => {
    setActiveTab(tabId);
    if (scrollCtrl.onTabSelect(tabId, liveQueryRef.current) && scrollEl.current) {
      scrollEl.current.scrollTop = 0;
    }
  };

  const switchView = (nextMode: "list" | "grid") => {
    setViewMode(nextMode);
    if (scrollMemoryKey) writePickerMemory(scrollMemoryKey, { viewMode: nextMode });
  };

  const changeZoom = (delta: number) => {
    const nextZoom = clampThumbnailZoom(zoom + delta);
    setZoom(nextZoom);
    if (scrollMemoryKey) writePickerMemory(scrollMemoryKey, { zoom: nextZoom });
  };

  const renderListItem = (item: PickerItem, itemIndex: number) => {
    const isCurrent = item.id === current;
    return (
      <Autocomplete.Item
        key={item.id}
        ref={setItemRef(itemIndex)}
        index={itemIndex}
        aria-setsize={order.length}
        aria-posinset={itemIndex + 1}
        data-current={isCurrent || undefined}
        value={item}
        disabled={item.disabled === true}
        onPointerDown={() => activator.onPointerDown(item)}
        onClick={() => {
          activator.activate(item);
        }}
        {...stylex.props(shared.item, styles.item, isCurrent && styles.current)}
      >
        {item.picture !== undefined ? (
          <img
            src={item.picture}
            alt=""
            loading="lazy"
            {...stylex.props(shared.checker, styles.picture)}
          />
        ) : item.fileIconPath !== undefined ? (
          <FileIcon
            path={item.fileIconPath}
            fallbackIcon={item.icon}
            size={16}
            style={item.disabled && styles.off}
          />
        ) : item.icon ? (
          <Icon name={item.icon} style={item.disabled && styles.off} />
        ) : hasIcons ? (
          <span {...stylex.props(styles.noIcon)} />
        ) : null}
        <span {...stylex.props(shared.grow, shared.ellipsis, item.disabled && styles.off)}>
          {item.title}
        </span>
        {isSearching && item.tag !== undefined && (
          <span {...stylex.props(styles.tag)}>{item.tag}</span>
        )}
        {item.hint !== undefined && <span {...stylex.props(shared.muted)}>{item.hint}</span>}
        {isCurrent && <Icon name="check" size={14} style={styles.checkIcon} />}
      </Autocomplete.Item>
    );
  };

  const renderGridItem = (item: PickerItem, itemIndex: number) => {
    const isCurrent = item.id === current;
    const tooltip = item.keywords && item.keywords !== item.title ? item.keywords : item.title;
    return (
      <Autocomplete.Item
        key={item.id}
        ref={setItemRef(itemIndex)}
        index={itemIndex}
        aria-setsize={order.length}
        aria-posinset={itemIndex + 1}
        data-current={isCurrent || undefined}
        title={tooltip}
        value={item}
        disabled={item.disabled === true}
        onPointerDown={() => activator.onPointerDown(item)}
        onClick={() => {
          activator.activate(item);
        }}
        {...stylex.props(styles.tile, isCurrent && styles.current)}
      >
        <div
          {...stylex.props(styles.tileThumb, item.picture !== undefined && shared.checker)}
          style={{ height: zoom }}
        >
          {item.picture !== undefined ? (
            <img src={item.picture} alt="" loading="lazy" {...stylex.props(styles.tileImg)} />
          ) : item.fileIconPath !== undefined ? (
            <FileIcon
              path={item.fileIconPath}
              fallbackIcon={item.icon}
              size={Math.min(28, Math.round(zoom * 0.4))}
              style={item.disabled && styles.off}
            />
          ) : (
            <Icon name={item.icon ?? "components"} size={Math.min(28, Math.round(zoom * 0.4))} />
          )}
        </div>
        {isSearching && item.tag !== undefined && (
          <span {...stylex.props(styles.tag, styles.tileTag)}>{item.tag}</span>
        )}
        {isCurrent && (
          <span {...stylex.props(styles.tileCheck)}>
            <Icon name="check" size={12} />
          </span>
        )}
        <span {...stylex.props(shared.ellipsis, styles.tileLabel, item.disabled && styles.off)}>
          {item.title}
        </span>
      </Autocomplete.Item>
    );
  };

  const showControls = (tabs !== undefined && tabs.length > 0) || supportsGrid;

  return (
    <div {...stylex.props(styles.picker, supportsGrid && styles.pickerGrid, style)}>
      <Autocomplete.Root
        inline
        open
        grid={isGrid}
        items={order}
        filter={null}
        autoHighlight={safe && "always"}
        keepHighlight={safe}
        value={text}
        onValueChange={(next, { reason }) => {
          if (reason !== "item-press") applyQuery(next);
        }}
        itemToStringValue={(item: PickerItem) => item.title}
        onItemHighlighted={(item, { reason, index }) => {
          activator.onHighlight(item, reason);
          if (!item || reason !== "keyboard") return;
          queueMicrotask(() => {
            itemElementsRef.current.get(index)?.scrollIntoView({ block: "nearest" });
          });
        }}
      >
        <label {...stylex.props(styles.search)}>
          <Icon name="search" size={14} />
          <Autocomplete.Input
            aria-label={placeholder}
            placeholder={placeholder}
            onKeyDown={(event) => {
              if (isComposing(event)) {
                event.preventBaseUIHandler();
                if (event.key === "Escape") event.stopPropagation();
                return;
              }
              if (
                event.key === "ArrowDown" ||
                event.key === "ArrowUp" ||
                (isGrid && (event.key === "ArrowLeft" || event.key === "ArrowRight"))
              ) {
                activator.onArrowKey(order);
              }
            }}
            {...stylex.props(styles.input)}
          />
          {text !== "" && (
            <IconButton small icon="close" label="Clear search" onClick={() => applyQuery("")} />
          )}
        </label>
        {showControls && (
          <div {...stylex.props(styles.controls)}>
            {tabs && tabs.length > 0 && (
              <div role="tablist" aria-label="Source filter" {...stylex.props(styles.tabs)}>
                {tabs.map((tab) => {
                  const isActive = !isSearching && activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => switchTab(tab.id)}
                      {...stylex.props(
                        styles.tab,
                        shared.focus,
                        isActive && styles.tabActive,
                        isSearching && activeTab === tab.id && styles.tabSearchAll,
                      )}
                    >
                      <span>{tab.label}</span>
                      {tab.count !== undefined && (
                        <span {...stylex.props(styles.tabCount)}>{tab.count}</span>
                      )}
                    </button>
                  );
                })}
                {isSearching && (
                  <span data-cross-tab-search="" {...stylex.props(styles.searchAllHint)}>
                    Searching all categories
                  </span>
                )}
              </div>
            )}
            {supportsGrid && (
              <div {...stylex.props(styles.viewControls)}>
                {isGrid && (
                  <>
                    <IconButton
                      small
                      icon="minus"
                      label="Zoom out thumbnails"
                      disabled={zoom <= THUMBNAIL_MIN_ZOOM}
                      onClick={() => changeZoom(-THUMBNAIL_ZOOM_STEP)}
                    />
                    <span {...stylex.props(styles.zoomReadout)}>{zoom}px</span>
                    <IconButton
                      small
                      icon="plus"
                      label="Zoom in thumbnails"
                      disabled={zoom >= THUMBNAIL_MAX_ZOOM}
                      onClick={() => changeZoom(THUMBNAIL_ZOOM_STEP)}
                    />
                  </>
                )}
                <IconButton
                  small
                  icon="components"
                  label="List view"
                  pressed={viewMode === "list"}
                  onClick={() => switchView("list")}
                />
                <IconButton
                  small
                  icon="tileLayer"
                  label="Grid view"
                  pressed={viewMode === "grid"}
                  onClick={() => switchView("grid")}
                />
              </div>
            )}
          </div>
        )}
        <Autocomplete.Empty>
          {order.length === 0 && <div {...stylex.props(styles.note)}>{empty}</div>}
        </Autocomplete.Empty>
        {sections.length > 0 && (
          <Autocomplete.List
            ref={scrollEl}
            onScroll={(event) => {
              scrollCtrl.onScroll(event.currentTarget.scrollTop, liveQueryRef.current);
            }}
            {...stylex.props(styles.list, long && styles.long)}
          >
            {sections.map((section, sectionIndex) => (
              <section key={section.key} {...stylex.props(styles.section)}>
                {section.title !== null && (
                  <div
                    role="presentation"
                    data-picker-sticky-heading=""
                    {...stylex.props(styles.heading, sectionIndex > 0 && styles.nextGroup)}
                  >
                    {section.title}
                  </div>
                )}
                {isGrid ? (
                  <div {...stylex.props(styles.gridSection)}>
                    {chunkGridRows(section.items, columns).map((rowItems, rowIndex) => (
                      <Autocomplete.Row
                        key={`${section.key}:r${rowIndex}`}
                        {...stylex.props(styles.gridRow)}
                        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
                      >
                        {rowItems.map(({ item, itemIndex }) => renderGridItem(item, itemIndex))}
                      </Autocomplete.Row>
                    ))}
                  </div>
                ) : (
                  section.items.map(({ item, itemIndex }) => renderListItem(item, itemIndex))
                )}
              </section>
            ))}
          </Autocomplete.List>
        )}
      </Autocomplete.Root>
    </div>
  );
}

/** A field whose value is one of many: it opens a picker. */
export function Choice({
  label,
  shown,
  title,
  picture,
  isPath,
  muted = false,
  disabled = false,
  trigger,
  ...picker
}: Omit<PickerProps, "placeholder" | "style"> & {
  readonly label: string;
  /** The current value, as people read it. */
  readonly shown: string;
  /** For the tooltip, if it is longer than what is shown. */
  readonly title?: string | undefined;
  readonly picture?: string | undefined;
  readonly isPath?: boolean;
  /** It stands for no value. */
  readonly muted?: boolean;
  readonly disabled?: boolean;
  readonly trigger?: ReactElement;
}) {
  return (
    <Popover
      label={label}
      disabled={disabled}
      ownScroll
      trigger={
        trigger ?? (
          <FieldButton
            label={label}
            shown={shown}
            title={title}
            picture={picture}
            isPath={isPath}
            muted={muted}
          />
        )
      }
    >
      {(close) => (
        <Picker
          {...picker}
          placeholder={label}
          onPick={(id) => {
            close();
            picker.onPick(id);
          }}
        />
      )}
    </Popover>
  );
}
