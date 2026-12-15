import { DEFAULT_NOTICE_LABELS, type NoticeLabels } from "../../ui/noticeSummary";

export interface NoticeDictionary extends NoticeLabels {
  readonly assetLoadTitle: string;
}

const en = {
  ...DEFAULT_NOTICE_LABELS,
  assetLoadTitle: "Asset load failed",
} as const satisfies NoticeDictionary;

const zhCN = {
  close: "关闭",
  details: "展开详情",
  collapse: "收起详情",
  copy: "复制",
  copied: "已复制",
  console: "控制台",
  assetLoadTitle: "资源加载失败",
  assetSummary: (count: number, cause: string) => `共 ${count} 项资源加载失败（${cause}）`,
  assetMultiCauseSummary: (count: number, causeCount: number) =>
    `共 ${count} 项资源加载失败（${causeCount} 类原因）`,
  singleAssetSummary: (kind: string, path: string, cause: string) => `${kind} "${path}": ${cause}`,
  missingSubpackageCause: (pkg: string) => `未加载分包 "${pkg}"`,
  missingSubpackageHint: (pkg: string) => `请先调用 await platform.loadSubpackage("${pkg}")。`,
  scenePreparePrefix: (scene: string) => `${scene}: `,
  groupHeader: (cause: string, count: number) => `${cause} (${count})`,
  otherGroupHeader: (count: number) => `其他信息 (${count})`,
  lineSummary: (firstLine: string, count: number) => `${firstLine}（另有 ${count - 1} 条）`,
} as const satisfies NoticeDictionary;

export const NOTICE_COPY = {
  en,
  "zh-CN": zhCN,
} as const satisfies Readonly<Record<"en" | "zh-CN", NoticeDictionary>>;
