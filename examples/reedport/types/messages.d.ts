// The repository check runs before generation. The project check uses the exact generated keys.
declare module "@project/messages" {
  import type { AnyMessageParamsMap, CompactCatalog } from "@takten/i18n";
  export type MessageParamsMap = AnyMessageParamsMap;
  export const sourceCatalog: CompactCatalog;
  export const localePaths: Readonly<Record<"zh-CN", string>>;
  export const localeSubpackages: Readonly<Record<string, string>>;
}
