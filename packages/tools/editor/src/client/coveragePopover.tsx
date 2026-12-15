import * as stylex from "@stylexjs/stylex";
import type { UnknownCodeReason } from "@takten/tools-host/lsp";
import { useMemo, useState } from "react";

import {
  Badge,
  Button,
  Empty,
  FileIcon,
  Icon,
  Popover,
  RowButton,
  SearchInput,
  Tooltip,
  shared,
  type ButtonProps,
} from "../ui";
import { color, font, radius, size, space } from "../ui/tokens.stylex";
import { openCodeLocation } from "./codeIntel";
import type { CoverageStatus } from "./contentState";
import { useEditor } from "./hooks";
import { revealFocusedUnderSticky } from "./panels/problems";

export const COVERAGE_POPOVER_FILTER_THRESHOLD = 12;
export const COVERAGE_POPOVER_MAX_ITEMS = 100;

const styles = stylex.create({
  trigger: {
    height: "auto",
    paddingInline: space.m,
    paddingBlock: 2,
    borderRadius: radius.sm,
    backgroundColor: {
      default: color.warningSoft,
      ":hover": color.warningSoft,
      "[aria-expanded=true]": color.warningSoft,
    },
    color: {
      default: color.warning,
      ":hover": color.warning,
      "[aria-expanded=true]": color.warning,
    },
    fontSize: size.small,
    fontWeight: font.strong,
    gap: space.xs,
  },
  popover: {
    width: 440,
    maxWidth: "min(440px, calc(100vw - 24px))",
    maxHeight: "min(360px, var(--available-height, 100vh), calc(100vh - 24px))",
    display: "flex",
    flexDirection: "column",
  },
  header: {
    flexShrink: 0,
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    paddingInline: space.l,
    paddingBlock: space.m,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  headerTop: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.m,
  },
  title: {
    fontWeight: font.strong,
    fontSize: size.small,
  },
  count: {
    color: color.muted,
    fontSize: size.small,
  },
  list: {
    flex: "1 1 auto",
    minHeight: 0,
    overflowY: "auto",
    scrollPaddingTop: `calc(${size.row} + 2px)`,
    paddingInline: space.s,
    paddingBottom: space.s,
  },
  section: {
    position: "sticky",
    top: 0,
    zIndex: 2,
    display: "flex",
    alignItems: "center",
    gap: space.m,
    backgroundColor: color.raised,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    paddingInline: space.m,
    paddingBlock: space.s,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
  },
  row: {
    scrollMarginTop: 32,
  },
  line: {
    flexShrink: 0,
    fontWeight: font.strong,
  },
  message: {
    color: color.muted,
    fontSize: size.small,
  },
  footer: {
    paddingInline: space.l,
    paddingBlock: space.m,
    color: color.muted,
    fontSize: size.small,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
  },
});

const COPY = {
  en: {
    status: {
      complete: "Full coverage",
      stale: "Index stale",
      "unknown-code": "Unanalyzed code",
      unavailable: "Code refs unavailable",
    },
    title: "Unanalyzed code",
    searchLabel: "Filter unanalyzed sites",
    searchClear: "Clear filter",
    searchPlaceholder: "Filter by file or reason…",
    noMatch: "No matching unanalyzed sites",
    emptyStatus: (label: string) => `Code reference status: ${label}`,
    summaryTooltip: (sites: number, files: number) =>
      `${sites} ${sites === 1 ? "site" : "sites"} in ${files} ${files === 1 ? "file" : "files"} — click to inspect`,
    summaryCount: (sites: number, files: number) =>
      `${sites} ${sites === 1 ? "site" : "sites"} · ${files} ${files === 1 ? "file" : "files"}`,
    remainder: (more: number) => `+${more} more — filter to narrow`,
  },
  zh: {
    status: {
      complete: "完整覆盖",
      stale: "索引待更新",
      "unknown-code": "未分析代码",
      unavailable: "语言服务不可用",
    },
    title: "未分析代码",
    searchLabel: "筛选未分析位置",
    searchClear: "清除筛选",
    searchPlaceholder: "按文件或原因筛选…",
    noMatch: "没有匹配的未分析位置",
    emptyStatus: (label: string) => `代码引用状态：${label}`,
    summaryTooltip: (sites: number, files: number) =>
      `${sites} 处未分析位置（${files} 个文件）— 点击查看`,
    summaryCount: (sites: number, files: number) => `${sites} 处 · ${files} 个文件`,
    remainder: (more: number) => `还有 ${more} 处未显示，请搜索缩小范围`,
  },
} as const;

export function coverageStatusText(status: CoverageStatus, locale: "en" | "zh" = "en"): string {
  return COPY[locale].status[status];
}

export function dedupeCoverageReasons(
  reasons: readonly UnknownCodeReason[],
): readonly UnknownCodeReason[] {
  const seen = new Set<string>();
  const deduped: UnknownCodeReason[] = [];
  for (const reason of reasons) {
    const key = `${reason.file}:${reason.location?.line ?? ""}:${reason.location?.column ?? ""}:${reason.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(reason);
  }
  return deduped;
}

export function filterCoverageReasons(
  reasons: readonly UnknownCodeReason[],
  query: string,
): readonly UnknownCodeReason[] {
  const trimmed = query.trim().toLowerCase();
  if (trimmed === "") return reasons;
  return reasons.filter((reason) => {
    const lineText = reason.location !== undefined ? `:${reason.location.line}` : "";
    return `${reason.file}${lineText} ${reason.message}`.toLowerCase().includes(trimmed);
  });
}

export function capAndGroupCoverageReasons(
  reasons: readonly UnknownCodeReason[],
  maxItems: number = COVERAGE_POPOVER_MAX_ITEMS,
): {
  readonly groups: ReadonlyArray<readonly [string, readonly UnknownCodeReason[]]>;
  readonly displayedCount: number;
  readonly remainder: number;
} {
  const capped = reasons.slice(0, maxItems);
  const byFile = new Map<string, UnknownCodeReason[]>();
  for (const reason of capped) {
    const bucket = byFile.get(reason.file);
    if (bucket) bucket.push(reason);
    else byFile.set(reason.file, [reason]);
  }
  return {
    groups: [...byFile.entries()],
    displayedCount: capped.length,
    remainder: reasons.length - capped.length,
  };
}

function CoverageTrigger({
  tooltip,
  badgeText,
  ...triggerProps
}: Omit<ButtonProps, "children" | "style" | "look"> & {
  readonly tooltip: string;
  readonly badgeText: string;
}) {
  return (
    <Tooltip text={tooltip}>
      <Button look="quiet" style={styles.trigger} {...triggerProps}>
        <Icon name="problem" size={13} />
        <span>{badgeText}</span>
      </Button>
    </Tooltip>
  );
}

/**
 * Compact coverage indicator with a 1-line hover tooltip and a click-to-open bounded popover
 * listing deduplicated, file-grouped `file:line` jump sites.
 */
export function CoveragePopover({
  coverage,
  reasons,
  label,
  locale = "en",
  onNavigate,
}: {
  readonly coverage: CoverageStatus;
  readonly reasons: readonly UnknownCodeReason[];
  readonly label: string;
  readonly locale?: "en" | "zh";
  readonly onNavigate?: () => void;
}) {
  const editor = useEditor();
  const [query, setQuery] = useState("");
  const copy = COPY[locale];
  const deduped = useMemo(() => dedupeCoverageReasons(reasons), [reasons]);
  const fileCount = useMemo(() => new Set(deduped.map((r) => r.file)).size, [deduped]);
  const filtered = useMemo(() => filterCoverageReasons(deduped, query), [deduped, query]);
  const { groups, remainder } = useMemo(() => capAndGroupCoverageReasons(filtered), [filtered]);
  const statusLabel = copy.status[coverage];
  const badgeText =
    deduped.length > 0 ? `? ${statusLabel} · ${deduped.length}` : `? ${statusLabel}`;
  const tooltipText =
    deduped.length > 0
      ? copy.summaryTooltip(deduped.length, fileCount)
      : copy.emptyStatus(statusLabel);

  return (
    <Popover
      label={label}
      ownScroll
      align="start"
      style={styles.popover}
      onOpenChange={(open) => {
        if (!open) setQuery("");
      }}
      trigger={<CoverageTrigger tooltip={tooltipText} badgeText={badgeText} />}
    >
      {(close) => (
        <>
          <div {...stylex.props(styles.header)}>
            <div {...stylex.props(styles.headerTop)}>
              <span {...stylex.props(styles.title)}>{copy.title}</span>
              <span {...stylex.props(styles.count, shared.number)}>
                {deduped.length > 0 ? copy.summaryCount(deduped.length, fileCount) : statusLabel}
              </span>
            </div>
            {deduped.length > COVERAGE_POPOVER_FILTER_THRESHOLD && (
              <SearchInput
                label={copy.searchLabel}
                clearLabel={copy.searchClear}
                placeholder={copy.searchPlaceholder}
                value={query}
                onChange={setQuery}
              />
            )}
          </div>
          {deduped.length === 0 ? (
            <Empty>{copy.emptyStatus(statusLabel)}</Empty>
          ) : groups.length === 0 ? (
            <Empty>{copy.noMatch}</Empty>
          ) : (
            <div
              {...stylex.props(styles.list)}
              onFocusCapture={(event) =>
                revealFocusedUnderSticky(event.currentTarget, event.target)
              }
            >
              {groups.map(([file, items]) => (
                <section key={file}>
                  <div data-sticky-header="true" {...stylex.props(styles.section)}>
                    <FileIcon path={file} size={14} />
                    <span {...stylex.props(shared.grow, shared.ellipsis)}>{file}</span>
                    <Badge look="subtle">{items.length}</Badge>
                  </div>
                  {items.map((item, idx) => (
                    <RowButton
                      key={`${item.file}:${item.location?.line ?? ""}:${item.location?.column ?? ""}:${idx}`}
                      style={styles.row}
                      title={item.message}
                      onPress={() => {
                        close();
                        onNavigate?.();
                        if (item.file) {
                          openCodeLocation(editor, {
                            file: item.file,
                            ...(item.location !== undefined
                              ? { line: item.location.line, column: item.location.column }
                              : {}),
                          });
                        }
                      }}
                    >
                      <Icon name="code" size={14} />
                      {item.location !== undefined && (
                        <span {...stylex.props(styles.line, shared.number)}>
                          {`:${item.location.line}`}
                        </span>
                      )}
                      <span {...stylex.props(shared.grow, shared.ellipsis, styles.message)}>
                        {item.message}
                      </span>
                    </RowButton>
                  ))}
                </section>
              ))}
              {remainder > 0 && (
                <div {...stylex.props(styles.footer, shared.number)}>
                  {copy.remainder(remainder)}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </Popover>
  );
}
