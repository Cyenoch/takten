export interface NoticeActionLabels {
  readonly close: string;
  readonly details: string;
  readonly collapse: string;
  readonly copy: string;
  readonly copied: string;
  readonly console: string;
}

export interface NoticeSummaryLabels {
  readonly assetSummary: (count: number, cause: string) => string;
  readonly assetMultiCauseSummary: (count: number, causeCount: number) => string;
  readonly singleAssetSummary: (kind: string, path: string, cause: string) => string;
  readonly missingSubpackageCause: (pkg: string) => string;
  readonly missingSubpackageHint: (pkg: string) => string;
  readonly scenePreparePrefix: (scene: string) => string;
  readonly groupHeader: (cause: string, count: number) => string;
  readonly otherGroupHeader: (count: number) => string;
  readonly lineSummary: (firstLine: string, count: number) => string;
}

export type NoticeLabels = NoticeActionLabels & NoticeSummaryLabels;

export const DEFAULT_NOTICE_LABELS: NoticeLabels = {
  close: "Close",
  details: "Details",
  collapse: "Collapse",
  copy: "Copy",
  copied: "Copied",
  console: "Console",
  assetSummary: (count, cause) =>
    `${count} ${count === 1 ? "asset" : "assets"} failed to load (${cause})`,
  assetMultiCauseSummary: (count, causeCount) =>
    `${count} assets failed to load (${causeCount} causes)`,
  singleAssetSummary: (kind, path, cause) => `${kind} "${path}": ${cause}`,
  missingSubpackageCause: (pkg) => `missing subpackage "${pkg}"`,
  missingSubpackageHint: (pkg) => `Call await platform.loadSubpackage("${pkg}") first.`,
  scenePreparePrefix: (scene) => `${scene}: `,
  groupHeader: (cause, count) => `${cause} (${count})`,
  otherGroupHeader: (count) => `Other details (${count})`,
  lineSummary: (firstLine, count) => `${firstLine} (+${count - 1} more)`,
};

export interface NoticeDetailItem {
  readonly key: string;
  readonly kind?: string;
  readonly path?: string;
  readonly text: string;
  readonly repeatCount: number;
}

export interface NoticeDetailGroup {
  readonly key: string;
  readonly label: string | null;
  readonly items: readonly NoticeDetailItem[];
}

export interface ParsedNotice {
  readonly summary: string;
  readonly hint: string | null;
  readonly badgeCount: number;
  readonly hasDetails: boolean;
  readonly groups: readonly NoticeDetailGroup[];
  readonly copyText: string;
}

const SCENE_PREFIX_RE = /^\[scene\]\s+(\S+)\s+cannot be prepared:\s*(.*)$/s;
const ASSET_SPLIT_RE = /(?=\[assets\]\s+[\w-]+\s+"[^"]+"\s+failed to load:)/g;
const ASSET_ENTRY_RE = /^\[assets\]\s+([\w-]+)\s+"([^"]+)"\s+failed to load:\s*(.+)$/s;
const SUBPACKAGE_RE = /is in the subpackage "([^"]+)"/;
const COLLAPSED_LONG_THRESHOLD = 110;

interface ParsedAssetEntry {
  readonly kind: string;
  readonly path: string;
  readonly reason: string;
}

function splitAssetSegments(raw: string): readonly string[] {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const out: string[] = [];
  for (const line of lines) {
    const parts = line
      .split(ASSET_SPLIT_RE)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    out.push(...parts);
  }
  return out;
}

function normalizeAssetReason(reason: string, path: string): string {
  const trimmed = reason.trim();
  const prefix = `[assets] "${path}" `;
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length).trim() : trimmed;
}

function parseAssetFailures(
  segments: readonly string[],
  labels: NoticeSummaryLabels,
  scene: string | null,
): ParsedNotice | null {
  const entries: ParsedAssetEntry[] = [];
  const otherLines: string[] = [];
  for (const segment of segments) {
    const match = ASSET_ENTRY_RE.exec(segment);
    if (match) {
      entries.push({ kind: match[1]!, path: match[2]!, reason: match[3]!.trim() });
    } else {
      otherLines.push(segment);
    }
  }
  if (entries.length === 0) return null;

  interface MutableGroup {
    readonly key: string;
    readonly causeLabel: string;
    readonly subpackage: string | null;
    count: number;
    readonly byItem: Map<string, { kind: string; path: string; repeatCount: number }>;
  }

  const groupsMap = new Map<string, MutableGroup>();
  for (const entry of entries) {
    const subpkgMatch = SUBPACKAGE_RE.exec(entry.reason);
    const subpackage = subpkgMatch?.[1] ?? null;
    const causeLabel =
      subpackage !== null
        ? labels.missingSubpackageCause(subpackage)
        : normalizeAssetReason(entry.reason, entry.path);
    const key = subpackage !== null ? `subpackage:${subpackage}` : `reason:${causeLabel}`;
    let group = groupsMap.get(key);
    if (!group) {
      group = { key, causeLabel, subpackage, count: 0, byItem: new Map() };
      groupsMap.set(key, group);
    }
    group.count += 1;
    const itemKey = `${entry.kind}:${entry.path}`;
    const existing = group.byItem.get(itemKey);
    if (existing) {
      existing.repeatCount += 1;
    } else {
      group.byItem.set(itemKey, { kind: entry.kind, path: entry.path, repeatCount: 1 });
    }
  }

  const otherCounts = new Map<string, number>();
  for (const line of otherLines) {
    otherCounts.set(line, (otherCounts.get(line) ?? 0) + 1);
  }
  const otherItems: NoticeDetailItem[] = [...otherCounts.entries()].map(
    ([text, repeatCount], index) => ({
      key: `other-${index}`,
      text,
      repeatCount,
    }),
  );

  const groupsList = [...groupsMap.values()];
  const totalAssetCount = entries.length;
  const totalCount = totalAssetCount + otherLines.length;
  const onlyGroup = groupsList.length === 1 ? groupsList[0]! : null;
  const scenePrefix = scene ? labels.scenePreparePrefix(scene) : "";

  let summary: string;
  if (totalAssetCount === 1 && onlyGroup) {
    const first = entries[0]!;
    const base = `${scenePrefix}${labels.singleAssetSummary(first.kind, first.path, onlyGroup.causeLabel)}`;
    summary = otherLines.length > 0 ? labels.lineSummary(base, totalCount) : base;
  } else if (onlyGroup) {
    summary = `${scenePrefix}${labels.assetSummary(totalAssetCount, onlyGroup.causeLabel)}`;
  } else {
    const causeCount = groupsList.length + (otherItems.length > 0 ? 1 : 0);
    summary = `${scenePrefix}${labels.assetMultiCauseSummary(totalAssetCount, causeCount)}`;
  }

  const hint =
    onlyGroup?.subpackage !== null && onlyGroup?.subpackage !== undefined
      ? labels.missingSubpackageHint(onlyGroup.subpackage)
      : null;

  const groups: NoticeDetailGroup[] = [
    ...groupsList.map((group) => ({
      key: group.key,
      label: labels.groupHeader(group.causeLabel, group.count),
      items: [...group.byItem.entries()].map(([itemKey, item]) => ({
        key: itemKey,
        kind: item.kind,
        path: item.path,
        text: `${item.kind} · ${item.path}`,
        repeatCount: item.repeatCount,
      })),
    })),
    ...(otherItems.length > 0
      ? [
          {
            key: "other",
            label: labels.otherGroupHeader(otherLines.length),
            items: otherItems,
          },
        ]
      : []),
  ];

  const copyLines = [
    summary,
    ...(hint ? [hint] : []),
    ...groups.flatMap((group) => [
      ...(group.label ? [`- ${group.label}`] : []),
      ...group.items.map((item) =>
        item.repeatCount > 1 ? `  ${item.text} (x${item.repeatCount})` : `  ${item.text}`,
      ),
    ]),
  ];

  const hasDetails =
    totalCount > 1 || summary.length > COLLAPSED_LONG_THRESHOLD || entries[0]!.reason.length > 80;

  return {
    summary,
    hint,
    badgeCount: totalCount > 1 ? totalCount : 0,
    hasDetails,
    groups,
    copyText: copyLines.join("\n"),
  };
}

/**
 * Parses and deduplicates toast descriptions so multi-asset or multi-line error bursts
 * collapse into a concise 1–2 line summary with bounded scrollable details.
 */
export function parseNoticeError(
  description: string,
  labels: NoticeSummaryLabels = DEFAULT_NOTICE_LABELS,
): ParsedNotice {
  const trimmed = description.trim();
  if (trimmed.length === 0) {
    return {
      summary: "",
      hint: null,
      badgeCount: 0,
      hasDetails: false,
      groups: [],
      copyText: "",
    };
  }

  const sceneMatch = SCENE_PREFIX_RE.exec(trimmed);
  const scene = sceneMatch?.[1] ?? null;
  const body = sceneMatch?.[2]?.trim() ?? trimmed;
  const segments = splitAssetSegments(body);
  const assetParsed = parseAssetFailures(segments, labels, scene);
  if (assetParsed !== null) {
    return assetParsed;
  }

  const rawLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const uniqueMap = new Map<string, number>();
  for (const line of rawLines) {
    uniqueMap.set(line, (uniqueMap.get(line) ?? 0) + 1);
  }
  const items: NoticeDetailItem[] = [...uniqueMap.entries()].map(([text, repeatCount], index) => ({
    key: `line-${index}`,
    text,
    repeatCount,
  }));

  const firstLine = rawLines[0] ?? trimmed;
  const isMultiLine = rawLines.length > 1;
  const isLong = trimmed.length > COLLAPSED_LONG_THRESHOLD;

  return {
    summary: isMultiLine ? labels.lineSummary(firstLine, rawLines.length) : trimmed,
    hint: null,
    badgeCount: isMultiLine ? rawLines.length : 0,
    hasDetails: isMultiLine || isLong,
    groups:
      isMultiLine || isLong
        ? [
            {
              key: "lines",
              label: null,
              items,
            },
          ]
        : [],
    copyText: trimmed,
  };
}
