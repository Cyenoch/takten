import * as stylex from "@stylexjs/stylex";
import { useMemo, useRef, useState, type RefObject } from "react";

import { Dialog, Empty, SearchInput, shared } from "../ui";
import { color, font, radius, size, space } from "../ui/tokens.stylex";
import type { Action } from "./editor";
import { useExtensions } from "./hooks";
import { actionTitle } from "./messages";
import { shortcutLabel } from "./shortcuts";
import { Store, useStore } from "./store";

export type ShortcutGuideCategory =
  | "General"
  | "Code & Navigation"
  | "Layout & Panels"
  | "Play & Debug"
  | "Viewport & Editing"
  | "Tools";

export const SHORTCUT_GUIDE_CATEGORY_ORDER: readonly ShortcutGuideCategory[] = [
  "General",
  "Code & Navigation",
  "Layout & Panels",
  "Play & Debug",
  "Viewport & Editing",
  "Tools",
];

const GENERAL_ACTION_IDS: ReadonlySet<string> = new Set([
  "save",
  "saveAll",
  "undo",
  "redo",
  "find",
  "palette",
  "view.toggleCode",
  "help.shortcuts",
]);

export interface ShortcutGuideItem {
  readonly id: string;
  readonly title: string;
  readonly shortcuts: readonly string[];
  readonly category: ShortcutGuideCategory;
  readonly tool?: string;
  readonly keywords: string;
}

export interface ShortcutGuideGroup {
  readonly category: ShortcutGuideCategory;
  readonly items: readonly ShortcutGuideItem[];
}

export const createShortcutGuide = () => new Store<{ readonly open: boolean }>({ open: false });
export type ShortcutGuideStore = ReturnType<typeof createShortcutGuide>;

function classifyActionCategory(action: Action): ShortcutGuideCategory {
  if (action.tool !== undefined) return "Tools";
  if (action.id.startsWith("code.") || action.id.startsWith("navigate.")) {
    return "Code & Navigation";
  }
  if (action.id.startsWith("layout.")) return "Layout & Panels";
  if (action.id.startsWith("play.")) return "Play & Debug";
  if (GENERAL_ACTION_IDS.has(action.id)) return "General";
  return "Viewport & Editing";
}

function matchesGuideQuery(item: ShortcutGuideItem, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const formatted = item.shortcuts.map((sc) => shortcutLabel(sc)).join(" ");
  const haystack =
    `${item.title} ${item.id} ${item.category} ${item.tool ?? ""} ${item.keywords} ${item.shortcuts.join(" ")} ${formatted}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/**
 * Derives categorized, searchable keyboard shortcut groups from live registered editor actions,
 * folding secondary hidden aliases (e.g. `Backspace` for delete, `?` for shortcuts guide) onto
 * their primary entry.
 */
export function buildShortcutGuideGroups(
  actions: readonly Action[],
  query = "",
): readonly ShortcutGuideGroup[] {
  const entries: Array<{
    readonly id: string;
    readonly title: string;
    readonly shortcuts: string[];
    readonly category: ShortcutGuideCategory;
    readonly tool?: string;
    readonly keywords: string;
  }> = [];
  const byMergeKey = new Map<string, (typeof entries)[number]>();

  const primaryActions = actions.filter(
    (action) => action.shortcut !== undefined && (!action.hidden || action.id === "palette"),
  );
  for (const action of primaryActions) {
    const shortcut = action.shortcut!;
    const title = actionTitle(action);
    const mergeKey = `${action.tool ?? ""}::${title}`;
    const existing = byMergeKey.get(mergeKey);
    if (existing) {
      if (!existing.shortcuts.includes(shortcut)) existing.shortcuts.push(shortcut);
      continue;
    }
    const entry = {
      id: action.id,
      title,
      shortcuts: [shortcut],
      category: classifyActionCategory(action),
      ...(action.tool !== undefined ? { tool: action.tool } : {}),
      keywords: action.keywords ?? "",
    };
    entries.push(entry);
    byMergeKey.set(mergeKey, entry);
  }

  for (const action of actions) {
    if (!action.hidden || action.id === "palette" || action.shortcut === undefined) continue;
    const title = actionTitle(action);
    const mergeKey = `${action.tool ?? ""}::${title}`;
    const target = byMergeKey.get(mergeKey);
    if (target && !target.shortcuts.includes(action.shortcut)) {
      target.shortcuts.push(action.shortcut);
    }
  }

  const grouped = new Map<ShortcutGuideCategory, ShortcutGuideItem[]>();
  for (const cat of SHORTCUT_GUIDE_CATEGORY_ORDER) grouped.set(cat, []);
  for (const entry of entries) {
    if (!matchesGuideQuery(entry, query)) continue;
    grouped.get(entry.category)!.push(entry);
  }

  const groups: ShortcutGuideGroup[] = [];
  for (const category of SHORTCUT_GUIDE_CATEGORY_ORDER) {
    const items = grouped.get(category)!;
    if (items.length > 0) groups.push({ category, items });
  }
  return groups;
}

const styles = stylex.create({
  body: {
    display: "flex",
    flexDirection: "column",
    minHeight: 0,
    maxHeight: "calc(70vh - 40px)",
  },
  searchBar: {
    flexShrink: 0,
    paddingInline: space.l,
    paddingBlock: space.l,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  list: {
    flex: "1 1 auto",
    minHeight: 0,
    overflowY: "auto",
    paddingBottom: space.l,
  },
  section: {
    display: "flex",
    flexDirection: "column",
  },
  heading: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    display: "flex",
    alignItems: "center",
    height: 26,
    paddingInline: space.xl,
    backgroundColor: color.raised,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
  },
  row: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.l,
    minHeight: 28,
    paddingInline: space.xl,
    paddingBlock: space.xs,
    fontSize: size.text,
    color: color.ink,
    ":hover": {
      backgroundColor: color.hover,
    },
  },
  labelWrap: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
    flex: "1 1 0",
  },
  toolTag: {
    flexShrink: 0,
    paddingInline: 5,
    height: 16,
    display: "inline-flex",
    alignItems: "center",
    borderRadius: radius.sm,
    backgroundColor: color.field,
    color: color.muted,
    fontSize: "10.5px",
  },
  keys: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s,
    flexShrink: 0,
  },
  kbd: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: 22,
    height: 20,
    paddingInline: space.m,
    borderRadius: radius.sm,
    backgroundColor: color.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.line,
    color: color.ink,
    fontFamily: font.code,
    fontSize: size.small,
    lineHeight: 1,
    whiteSpace: "nowrap",
  },
  emptyWrap: {
    padding: space.xl,
  },
});

function ShortcutGuideContent({ inputRef }: { readonly inputRef: RefObject<HTMLElement | null> }) {
  const actions = useExtensions((state) => state.actions);
  const [query, setQuery] = useState("");
  const groups = useMemo(() => buildShortcutGuideGroups(actions, query), [actions, query]);

  return (
    <div {...stylex.props(styles.body)}>
      <div {...stylex.props(styles.searchBar)}>
        <SearchInput
          ref={(el) => {
            inputRef.current = el;
          }}
          label="Search shortcuts"
          placeholder="Search shortcuts or commands..."
          clearLabel="Clear search"
          value={query}
          onChange={setQuery}
        />
      </div>
      <div {...stylex.props(styles.list)}>
        {groups.length === 0 ? (
          <div {...stylex.props(styles.emptyWrap)}>
            <Empty>No matching shortcuts</Empty>
          </div>
        ) : (
          groups.map((group) => (
            <section key={group.category} {...stylex.props(styles.section)}>
              <div data-shortcut-guide-heading="" {...stylex.props(styles.heading)}>
                {group.category}
              </div>
              {group.items.map((item) => (
                <div key={item.id} data-shortcut-guide-item="" {...stylex.props(styles.row)}>
                  <div {...stylex.props(styles.labelWrap)}>
                    <span {...stylex.props(shared.ellipsis)}>{item.title}</span>
                    {item.tool !== undefined && (
                      <span {...stylex.props(styles.toolTag)}>{item.tool}</span>
                    )}
                  </div>
                  <div {...stylex.props(styles.keys)}>
                    {item.shortcuts.map((sc) => (
                      <kbd key={sc} {...stylex.props(styles.kbd)}>
                        {shortcutLabel(sc)}
                      </kbd>
                    ))}
                  </div>
                </div>
              ))}
            </section>
          ))
        )}
      </div>
    </div>
  );
}

/** Searchable `?` / `Mod+/` Keyboard Shortcuts Reference dialog. */
export function ShortcutGuide({ guide }: { readonly guide: ShortcutGuideStore }) {
  const open = useStore(guide, (s) => s.open);
  const inputRef = useRef<HTMLElement | null>(null);
  return (
    <Dialog
      label="Keyboard Shortcuts"
      titled
      open={open}
      focus={inputRef}
      onClose={() => guide.set({ open: false })}
    >
      <ShortcutGuideContent inputRef={inputRef} />
    </Dialog>
  );
}
