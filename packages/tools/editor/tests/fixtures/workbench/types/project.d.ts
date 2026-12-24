/** Only for the typecheck of the whole repository, which does not see `.takten/`. The project has the exact types. */
declare module "@project/documents" {
  export const documents: Readonly<Record<string, import("@takten/scene/runtime").SceneData>>;
}

declare module "@project/messages" {
  export interface MessageParamsMap {
    readonly close: never;
    readonly "fallen.retry": never;
    readonly "fallen.title": never;
    readonly "hud.dash": never;
    readonly "hud.pause": never;
    readonly "hud.strike": never;
    readonly "lamp.brazier.name": never;
    readonly "lamp.oil.name": never;
    readonly "offline.retry": never;
    readonly "offline.title": never;
    readonly "pause.quit": never;
    readonly "pause.resume": never;
    readonly "pause.title": never;
    readonly "settings.language": never;
    readonly "settings.shake": never;
    readonly "settings.title": never;
    readonly "settings.volume": never;
    readonly "title.best": { readonly time: string | number };
    readonly "title.name": never;
    readonly "title.new": never;
    readonly "title.resume": never;
    readonly "won.again": never;
    readonly "won.record": never;
    readonly "won.time": { readonly time: string | number };
    readonly "won.title": never;
  }
  export type MessageKey = keyof MessageParamsMap;
  export const localePaths: { readonly "zh-CN": "@locale/zh-CN.json" };
  export const localeSubpackages: Record<string, never>;
  export const sourceCatalog: import("@takten/i18n").CompactCatalog;
}

declare module "@project/tables" {
  export type LampsId = "oil" | "brazier";
  export interface LampsRow {
    readonly id: LampsId;
    readonly nameKey: import("@project/messages").MessageKey;
    readonly lightRadius: number;
    readonly energy: number;
  }
  export const LAMPS_IDS: readonly LampsId[];
  export const lamps: import("@takten/tables").MainTableRef<LampsId, LampsRow>;
}
