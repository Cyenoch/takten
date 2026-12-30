import type { AssetsApi } from "@takten/assets";
import type { App } from "@takten/core";
import type { Viewport } from "@takten/platform";
import type { RenderApi } from "@takten/render";

import type { UiChild } from "./element";
import type { Theme } from "./theme";
import type { Ui } from "./ui";

/**
 * Live project runtime context passed to `export const preview` state factories, `render`,
 * and `setup` hooks in the Takten Editor UI Preview workspace.
 */
export interface UiPreviewContext<
  // Default `any` lets game screens write `(ctx: UiPreviewContext)` directly with typed game `TablesApi`/`TextsApi`.
  TTables = any,
  TI18n = any,
  TRender = RenderApi,
> {
  readonly app: App;
  readonly ui: Ui;
  readonly assets: AssetsApi;
  readonly render: TRender;
  readonly tables?: TTables;
  readonly i18n?: TI18n;
  readonly locale: string;
  readonly viewport: Viewport;
  readonly textScale: number;
  readonly width: number;
  readonly height: number;
  /** Creates a `PrefabPortraitSource` when `@takten/render-pixi` is active in preview. */
  readonly createPortraitSource?: () => any;
}

export type UiPreviewStateFactory<
  TProps extends object = Record<string, unknown>,
  TTables = any,
  TI18n = any,
> = (ctx: UiPreviewContext<TTables, TI18n>) => TProps | UiChild | Promise<TProps | UiChild>;

export type UiPreviewStateEntry<
  TProps extends object = Record<string, unknown>,
  TTables = any,
  TI18n = any,
> = TProps | UiChild | UiPreviewStateFactory<TProps, TTables, TI18n>;

export interface UiPreviewConfig<
  TProps extends object = Record<string, unknown>,
  TTables = any,
  TI18n = any,
> {
  readonly component?: (props: TProps) => UiChild;
  readonly theme?: Theme;
  readonly defaultState?: string;
  readonly setup?: (ctx: UiPreviewContext<TTables, TI18n>) => void | Promise<void>;
  readonly render?: (ctx: UiPreviewContext<TTables, TI18n>) => UiChild | Promise<UiChild>;
  readonly states?: Readonly<Record<string, UiPreviewStateEntry<TProps, TTables, TI18n>>>;
}

/** Identity helper providing full type inference for `export const preview = defineUiPreview(...)`. */
export function defineUiPreview<
  TProps extends object = Record<string, unknown>,
  TTables = any,
  TI18n = any,
>(config: UiPreviewConfig<TProps, TTables, TI18n>): UiPreviewConfig<TProps, TTables, TI18n> {
  return config;
}
