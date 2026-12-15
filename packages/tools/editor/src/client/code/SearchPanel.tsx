import * as stylex from "@stylexjs/stylex";
import { type Range, useVirtualizer } from "@tanstack/react-virtual";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  Badge,
  Button,
  FileIcon,
  Icon,
  isComposing,
  PanelToolbar,
  ScrollFade,
  SearchInput,
  shared,
} from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { openCodeLocation } from "../codeIntel";
import { useEditor } from "../hooks";
import {
  asElement,
  extractStickyRange,
  findActiveStickyIndex,
  revealFocusedUnderSticky,
} from "../panels/problems";
import { useCodeBridge } from "./context";
import type { CodeSearchMatch, CodeSearchResponse } from "./searchModel";

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
  },
  toggle: {
    minWidth: 26,
    paddingInline: space.s,
    fontSize: size.small,
    fontFamily: font.code,
  },
  summary: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s,
    paddingInline: space.l,
    paddingBlock: space.xs,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    fontSize: size.small,
    color: color.muted,
  },
  scroller: {
    flex: "1 1 0",
    minHeight: 0,
    overflowY: "auto",
    scrollPaddingTop: `calc(${size.row} + 2px)`,
    "--fade-top-inset": `calc(${size.row} + 1px)`,
  },
  list: { position: "relative" },
  item: { position: "absolute", top: 0, insetInline: 0 },
  fileItem: {
    zIndex: 2,
    backgroundColor: color.panel,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  stickyItem: {
    position: "sticky",
    top: 0,
    zIndex: 2,
    backgroundColor: color.panel,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  fileRow: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
    height: size.row,
    marginInline: space.s,
    paddingInline: space.m,
    borderRadius: radius.control,
    cursor: "default",
    userSelect: "none",
    fontSize: size.text,
    fontWeight: font.strong,
    color: color.ink,
    ":hover": {
      backgroundColor: color.hover,
    },
  },
  matchRow: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    height: size.row,
    marginInline: space.s,
    paddingLeft: 24,
    paddingRight: space.m,
    borderRadius: radius.control,
    cursor: "default",
    fontSize: "11.5px",
    color: color.ink,
    ":hover": {
      backgroundColor: color.hover,
    },
  },
  lineNum: {
    flexShrink: 0,
    minWidth: 28,
    textAlign: "right",
    color: color.muted,
    fontFamily: font.code,
  },
  codeText: {
    flex: "1 1 0",
    minWidth: 0,
    fontFamily: font.code,
    whiteSpace: "pre",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  hit: {
    backgroundColor: color.accentSoft,
    color: color.accent,
    fontWeight: font.strong,
    borderRadius: 2,
  },
  count: {
    flexShrink: 0,
    paddingInline: space.xs,
    borderRadius: radius.control,
    backgroundColor: color.field,
    color: color.muted,
    fontSize: "10px",
  },
  empty: {
    padding: space.l,
    color: color.muted,
    fontSize: size.small,
  },
  warn: {
    color: color.warning,
  },
});

type SearchTreeRow =
  | {
      readonly kind: "file";
      readonly key: string;
      readonly file: string;
      readonly count: number;
    }
  | {
      readonly kind: "match";
      readonly key: string;
      readonly match: CodeSearchMatch;
    };

function renderHighlightedLine(lineText: string, column1Based: number, matchLength: number) {
  const start = Math.max(0, column1Based - 1);
  const end = Math.min(lineText.length, start + matchLength);
  if (start >= lineText.length) {
    return lineText;
  }
  return (
    <>
      {lineText.slice(0, start)}
      <span {...stylex.props(styles.hit)}>{lineText.slice(start, end)}</span>
      {lineText.slice(end)}
    </>
  );
}

/** Literal full-project search panel (`Mod+Shift+F`). */
export function SearchPanel() {
  const editor = useEditor();
  const bridge = useCodeBridge();
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [response, setResponse] = useState<CodeSearchResponse | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const abortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);
  const lastDispatchedKeyRef = useRef<string | null>(null);

  const searchKeyOf = (q: string, cs: boolean, ww: boolean) =>
    `${cs ? "1" : "0"}:${ww ? "1" : "0"}:${q}`;

  const runSearch = (nextQuery: string, cs: boolean, ww: boolean, force = false) => {
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    const key = searchKeyOf(nextQuery, cs, ww);
    if (!force && lastDispatchedKeyRef.current === key) {
      return;
    }
    abortRef.current?.abort();
    const seq = ++seqRef.current;
    if (nextQuery === "") {
      lastDispatchedKeyRef.current = null;
      setLoading(false);
      setError(null);
      setResponse(null);
      return;
    }
    lastDispatchedKeyRef.current = key;
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    setError(null);
    setResponse(null);
    void bridge
      .searchCode({ query: nextQuery, caseSensitive: cs, wholeWord: ww }, ac.signal)
      .then((res) => {
        if (seq !== seqRef.current || ac.signal.aborted) return;
        setResponse(res);
        setLoading(false);
      })
      .catch((err) => {
        if (seq !== seqRef.current || ac.signal.aborted) return;
        lastDispatchedKeyRef.current = null;
        setLoading(false);
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  useEffect(() => {
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current);
    }
    if (query === "") {
      runSearch("", caseSensitive, wholeWord);
      return;
    }
    // Clear stale summary/results immediately when search criteria changes.
    setResponse(null);
    setError(null);
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      runSearch(query, caseSensitive, wholeWord);
    }, 180);
    return () => {
      if (debounceRef.current !== null) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, [query, caseSensitive, wholeWord]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) clearTimeout(debounceRef.current);
      abortRef.current?.abort();
    };
  }, []);

  const rows = useMemo<readonly SearchTreeRow[]>(() => {
    if (!response || response.results.length === 0) return [];
    const grouped = new Map<string, CodeSearchMatch[]>();
    for (const match of response.results) {
      const list = grouped.get(match.file);
      if (list) list.push(match);
      else grouped.set(match.file, [match]);
    }
    const out: SearchTreeRow[] = [];
    for (const [file, matches] of grouped) {
      out.push({ kind: "file", key: `f:${file}`, file, count: matches.length });
      if (!collapsed.has(file)) {
        for (let i = 0; i < matches.length; i++) {
          const m = matches[i]!;
          out.push({ kind: "match", key: `m:${file}:${m.line}:${m.column}:${i}`, match: m });
        }
      }
    }
    return out;
  }, [response, collapsed]);

  const fileIndices = useMemo(() => {
    const indices: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i]?.kind === "file") indices.push(i);
    }
    return indices;
  }, [rows]);
  const scroller = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLElement>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const pendingFocusKeyRef = useRef<string | null>(null);
  const treeHasFocusRef = useRef(false);

  const resolvedActiveKey = useMemo(() => {
    if (rows.length === 0) return null;
    if (activeKey !== null && rows.some((row) => row.key === activeKey)) return activeKey;
    return rows[0]?.key ?? null;
  }, [rows, activeKey]);

  const activeRowIndex = useMemo(
    () =>
      resolvedActiveKey !== null ? rows.findIndex((row) => row.key === resolvedActiveKey) : -1,
    [rows, resolvedActiveKey],
  );

  const activeStickyRef = useRef(-1);
  const rangeExtractor = useCallback(
    (range: Range) => {
      activeStickyRef.current = findActiveStickyIndex(fileIndices, range.startIndex);
      const base = extractStickyRange(range, fileIndices);
      if (activeRowIndex < 0 || base.includes(activeRowIndex)) return base;
      return [...base, activeRowIndex].sort((a, b) => a - b);
    },
    [fileIndices, activeRowIndex],
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 26,
    paddingEnd: 4,
    getItemKey: (index) => rows[index]?.key ?? index,
    rangeExtractor,
    overscan: 8,
  });
  const virtualItems = rows.length > 0 ? virtualizer.getVirtualItems() : [];

  const setFileCollapsed = useCallback(
    (file: string, collapse?: boolean) => {
      const shouldCollapse = collapse ?? !collapsed.has(file);
      if (shouldCollapse) {
        const current = activeRowIndex >= 0 ? rows[activeRowIndex] : undefined;
        if (current?.kind === "match" && current.match.file === file) {
          const parentKey = `f:${file}`;
          setActiveKey(parentKey);
          pendingFocusKeyRef.current = parentKey;
        }
      }
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (shouldCollapse) next.add(file);
        else next.delete(file);
        return next;
      });
    },
    [collapsed, activeRowIndex, rows],
  );

  const toggleFile = (file: string) => setFileCollapsed(file);

  const openMatch = (match: CodeSearchMatch) =>
    openCodeLocation(editor, {
      file: match.file,
      line: match.line,
      column: match.column,
    });

  const focusRowAt = useCallback(
    (index: number) => {
      if (rows.length === 0) return;
      const clamped = Math.max(0, Math.min(rows.length - 1, index));
      const nextRow = rows[clamped];
      if (!nextRow) return;
      setActiveKey(nextRow.key);
      const el = rowRefs.current.get(nextRow.key);
      const scrollerEl = scroller.current;
      const isSticky = nextRow.kind === "file" && clamped === activeStickyRef.current;
      if (isSticky && scrollerEl && scrollerEl.scrollTop > 1) {
        virtualizer.scrollToIndex(clamped, { align: "start" });
      }
      if (el && scrollerEl) {
        if (!isSticky) {
          const elRect = el.getBoundingClientRect();
          const scrollerRect = scrollerEl.getBoundingClientRect();
          if (elRect.top < scrollerRect.top + 28 || elRect.bottom > scrollerRect.bottom) {
            virtualizer.scrollToIndex(clamped, { align: "auto" });
          }
        }
        pendingFocusKeyRef.current = null;
        el.focus({ preventScroll: true });
        revealFocusedUnderSticky(scrollerEl, el);
        return;
      }
      pendingFocusKeyRef.current = nextRow.key;
      virtualizer.scrollToIndex(clamped, { align: "auto" });
    },
    [rows, virtualizer],
  );

  useLayoutEffect(() => {
    const scrollerEl = scroller.current;
    if (!scrollerEl) {
      if (treeHasFocusRef.current) {
        treeHasFocusRef.current = false;
        searchInputRef.current?.focus();
      }
      return;
    }
    const pendingKey = pendingFocusKeyRef.current;
    if (pendingKey !== null) {
      const el = rowRefs.current.get(pendingKey);
      if (el) {
        pendingFocusKeyRef.current = null;
        el.focus({ preventScroll: true });
        revealFocusedUnderSticky(scrollerEl, el);
      }
      return;
    }
    if (!treeHasFocusRef.current || resolvedActiveKey === null) return;
    const activeEl = scrollerEl.ownerDocument.activeElement;
    if (activeEl !== null && scrollerEl.contains(activeEl)) return;
    const fallbackEl = rowRefs.current.get(resolvedActiveKey);
    if (fallbackEl) {
      fallbackEl.focus({ preventScroll: true });
      revealFocusedUnderSticky(scrollerEl, fallbackEl);
    }
  }, [rows, resolvedActiveKey, virtualItems]);

  const handleTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isComposing(event) || rows.length === 0) return;
    const targetEl = asElement(event.target, event.currentTarget);
    const targetItem = targetEl?.closest<HTMLElement>("[data-row-key]") ?? null;
    const targetKey = targetItem?.dataset.rowKey ?? resolvedActiveKey;
    let currentIndex = targetKey ? rows.findIndex((row) => row.key === targetKey) : 0;
    if (currentIndex < 0) currentIndex = 0;
    const current = rows[currentIndex];
    if (!current) return;

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusRowAt(currentIndex + 1);
        return;
      case "ArrowUp":
        event.preventDefault();
        focusRowAt(currentIndex - 1);
        return;
      case "Home":
        event.preventDefault();
        focusRowAt(0);
        return;
      case "End":
        event.preventDefault();
        focusRowAt(rows.length - 1);
        return;
      case "ArrowRight":
        event.preventDefault();
        if (current.kind === "file") {
          if (collapsed.has(current.file)) setFileCollapsed(current.file, false);
          else if (rows[currentIndex + 1]?.kind === "match") focusRowAt(currentIndex + 1);
        }
        return;
      case "ArrowLeft":
        event.preventDefault();
        if (current.kind === "file") {
          if (!collapsed.has(current.file)) setFileCollapsed(current.file, true);
          return;
        }
        for (let i = currentIndex - 1; i >= 0; i--) {
          if (rows[i]?.kind === "file") {
            focusRowAt(i);
            return;
          }
        }
        return;
      case "Enter":
      case " ":
        event.preventDefault();
        if (current.kind === "file") toggleFile(current.file);
        else openMatch(current.match);
        return;
    }
  };

  return (
    <div {...stylex.props(styles.root)}>
      <PanelToolbar label="Search project" style={shared.panelBar}>
        <SearchInput
          ref={(el) => {
            searchInputRef.current = el;
          }}
          id="code-search-input"
          label="Search project"
          placeholder="Search source..."
          clearLabel="Clear"
          value={query}
          onChange={setQuery}
          onKeyDown={(ev) => {
            if (isComposing(ev)) return;
            if (ev.key === "Enter") {
              ev.preventDefault();
              runSearch(query, caseSensitive, wholeWord);
            } else if (ev.key === "ArrowDown" && rows.length > 0) {
              ev.preventDefault();
              focusRowAt(0);
            }
          }}
        />
        <Button
          look="quiet"
          title="Match case"
          pressed={caseSensitive}
          style={styles.toggle}
          onClick={() => setCaseSensitive((v) => !v)}
        >
          Aa
        </Button>
        <Button
          look="quiet"
          title="Match whole word"
          pressed={wholeWord}
          style={styles.toggle}
          onClick={() => setWholeWord((v) => !v)}
        >
          ab
        </Button>
      </PanelToolbar>

      {response && query !== "" && (
        <div {...stylex.props(styles.summary)}>
          <span>{`${response.totalMatches} ${response.totalMatches === 1 ? "match" : "matches"} · ${response.fileCount} ${response.fileCount === 1 ? "file" : "files"}`}</span>
          {response.truncated && <span {...stylex.props(styles.warn)}>Truncated</span>}
        </div>
      )}

      {error ? (
        <div {...stylex.props(styles.empty, styles.warn)}>{error}</div>
      ) : loading && rows.length === 0 ? (
        <div {...stylex.props(styles.empty)}>Searching...</div>
      ) : query === "" ? (
        <div {...stylex.props(styles.empty)}>Enter text to search project source and content</div>
      ) : rows.length === 0 ? (
        <div {...stylex.props(styles.empty)}>No results found</div>
      ) : (
        <ScrollFade
          ref={scroller}
          axis="y"
          inset
          role="tree"
          tabIndex={-1}
          aria-label="Search results"
          style={styles.scroller}
          onKeyDown={handleTreeKeyDown}
          onFocusCapture={(ev) => {
            treeHasFocusRef.current = true;
            revealFocusedUnderSticky(ev.currentTarget, ev.target);
          }}
          onBlurCapture={(ev) => {
            const next = asElement(ev.relatedTarget, ev.currentTarget);
            if (next === null || !ev.currentTarget.contains(next)) {
              treeHasFocusRef.current = false;
            }
          }}
        >
          <div {...stylex.props(styles.list)} style={{ height: virtualizer.getTotalSize() }}>
            {virtualItems.map((vRow) => {
              const row = rows[vRow.index];
              if (!row) return null;
              const isSticky = row.kind === "file" && vRow.index === activeStickyRef.current;
              const isSelected = resolvedActiveKey === row.key;
              const rowTabIndex = isSelected ? 0 : -1;
              return (
                <div
                  key={vRow.key}
                  data-index={vRow.index}
                  data-sticky-group={isSticky ? "true" : undefined}
                  ref={virtualizer.measureElement}
                  {...stylex.props(
                    styles.item,
                    row.kind === "file" && styles.fileItem,
                    isSticky && styles.stickyItem,
                  )}
                  style={isSticky ? undefined : { transform: `translateY(${vRow.start}px)` }}
                >
                  {row.kind === "file" ? (
                    <div
                      ref={(el) => {
                        if (el) rowRefs.current.set(row.key, el);
                        else rowRefs.current.delete(row.key);
                      }}
                      role="treeitem"
                      tabIndex={rowTabIndex}
                      data-row-key={row.key}
                      aria-level={1}
                      aria-expanded={!collapsed.has(row.file)}
                      aria-selected={isSelected}
                      title={row.file}
                      onFocus={() => setActiveKey(row.key)}
                      onClick={() => {
                        setActiveKey(row.key);
                        toggleFile(row.file);
                      }}
                      {...stylex.props(styles.fileRow, shared.focus)}
                    >
                      <Icon name={collapsed.has(row.file) ? "chevron" : "down"} size={12} />
                      <FileIcon path={row.file} size={14} />
                      <span {...stylex.props(shared.grow, shared.ellipsis)}>{row.file}</span>
                      <Badge look="subtle">{row.count}</Badge>
                    </div>
                  ) : (
                    <div
                      ref={(el) => {
                        if (el) rowRefs.current.set(row.key, el);
                        else rowRefs.current.delete(row.key);
                      }}
                      role="treeitem"
                      tabIndex={rowTabIndex}
                      data-row-key={row.key}
                      aria-level={2}
                      aria-selected={isSelected}
                      title={`${row.match.file}:${row.match.line}:${row.match.column}`}
                      onFocus={() => setActiveKey(row.key)}
                      onClick={() => {
                        setActiveKey(row.key);
                        openMatch(row.match);
                      }}
                      {...stylex.props(styles.matchRow, shared.focus)}
                    >
                      <span {...stylex.props(styles.lineNum, shared.number)}>{row.match.line}</span>
                      <span data-selectable="true" {...stylex.props(styles.codeText)}>
                        {renderHighlightedLine(
                          row.match.lineText,
                          row.match.column,
                          row.match.matchLength,
                        )}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </ScrollFade>
      )}
    </div>
  );
}
