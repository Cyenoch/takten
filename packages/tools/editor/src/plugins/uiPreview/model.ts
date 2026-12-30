import { Assets, assetsPlugin, type AssetsApi } from "@takten/assets";
import { buildApp, createApp, type App, type FrameClock } from "@takten/core";
import { PSEUDO_LOCALE, type I18n } from "@takten/i18n";
import {
  Platform,
  type DisplayMetrics,
  type PlatformApi,
  type PlatformInput,
  type Viewport,
} from "@takten/platform";
import { webPlatform } from "@takten/platform/web";
import { headlessRender, Render, type RenderApi } from "@takten/render";
import {
  createPrefabPortraitSource,
  PixiRender,
  pixiRender,
  pixiText,
  pixiUi,
} from "@takten/render-pixi";
import { documentKind, provideScenes } from "@takten/scene";
import { spritePlugin } from "@takten/sprite";
import { Tables } from "@takten/tables";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { presentationTweensPlugin, tweenPlugin } from "@takten/tween";
import {
  defineUiPreview,
  inspect,
  signal,
  ThemeProvider,
  UiApi,
  uiPlugin,
  type InspectedNode,
  type Theme,
  type Ui,
  type UiChild,
  type UiPlatform,
  type UiPreviewConfig,
  type UiPreviewContext,
  type UiPreviewStateEntry,
  type UiPreviewStateFactory,
} from "@takten/ui";
import { createUiDebug, type UiDebugController } from "@takten/ui/debug";
import { hotMountIds, hotSwap, mountHot, unmountHot } from "@takten/ui/hmr";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import type { EditorService } from "../../client/editor";
import { withEditorDataFiles } from "../../client/platform";
import { documents, updateProjectDocuments } from "../../client/projectDocuments";
import { Store } from "../../client/store";
import { setUiPreviewWorkspaceActive, uiPreviewModeStore } from "../../client/uiMode";
import { AppDataFiles } from "../../client/viewport/dataFiles";
import { assetResolver, createEditorLiveTablesPlugin } from "../../client/viewport/assetResolver";
import type { UiPreviewFileInfo } from "../../uiRoutes";
import { createUiPickStore, uiPickOverlayPlugin, type UiPickState } from "../uiInspector/overlay";

export {
  defineUiPreview,
  type UiPreviewConfig,
  type UiPreviewContext,
  type UiPreviewStateEntry,
  type UiPreviewStateFactory,
};

export type UiPreviewPresetId = "desktop" | "fullhd" | "portrait" | "narrow" | "rotated" | "custom";

export interface UiPreviewSafeAreaInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface UiPreviewViewportSize {
  readonly width: number;
  readonly height: number;
}

export interface UiPreviewViewportPreset {
  readonly id: UiPreviewPresetId;
  readonly label: string;
  readonly shortLabel: string;
  readonly width: number;
  readonly height: number;
  readonly defaultSafeArea: UiPreviewSafeAreaInsets;
  readonly devicePixelRatio?: number;
  readonly capsule?: Viewport["occluded"][number];
}

export const UI_PREVIEW_PRESETS: Readonly<Record<UiPreviewPresetId, UiPreviewViewportPreset>> = {
  desktop: {
    id: "desktop",
    label: "Desktop Landscape (1280×720)",
    shortLabel: "1280×720",
    width: 1280,
    height: 720,
    defaultSafeArea: { top: 24, right: 32, bottom: 24, left: 32 },
  },
  fullhd: {
    id: "fullhd",
    label: "Full HD Landscape (1920×1080)",
    shortLabel: "1920×1080",
    width: 1920,
    height: 1080,
    defaultSafeArea: { top: 32, right: 48, bottom: 32, left: 48 },
  },
  portrait: {
    id: "portrait",
    label: "Mobile Portrait (720×1280)",
    shortLabel: "720×1280",
    width: 720,
    height: 1280,
    defaultSafeArea: { top: 48, right: 20, bottom: 34, left: 20 },
  },
  narrow: {
    id: "narrow",
    label: "Phone · 390×844 @3×",
    shortLabel: "390×844",
    width: 390,
    height: 844,
    devicePixelRatio: 3,
    defaultSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
    capsule: { x: 293, y: 53, width: 87, height: 32 },
  },
  rotated: {
    id: "rotated",
    label: "Phone · 844×390 @3×",
    shortLabel: "844×390",
    width: 844,
    height: 390,
    devicePixelRatio: 3,
    defaultSafeArea: { top: 0, right: 47, bottom: 21, left: 47 },
    capsule: { x: 700, y: 8, width: 87, height: 32 },
  },
  custom: {
    id: "custom",
    label: "Custom Resolution",
    shortLabel: "Custom",
    width: 1024,
    height: 768,
    defaultSafeArea: { top: 24, right: 24, bottom: 24, left: 24 },
  },
};

export const DEFAULT_CUSTOM_PREVIEW_SIZE: UiPreviewViewportSize = {
  width: 1024,
  height: 768,
};

/** Clamps custom preview viewport dimensions to sensible logical pixel bounds. */
export function clampPreviewDimension(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(160, Math.min(4096, Math.round(value)));
}

/** Resolves the effective viewport preset dimensions for built-in or custom presets. */
export function resolvePreviewViewportPreset(
  presetId: UiPreviewPresetId,
  customSize?: UiPreviewViewportSize,
): UiPreviewViewportPreset {
  const base = UI_PREVIEW_PRESETS[presetId];
  if (presetId !== "custom" || !customSize) return base;
  const width = clampPreviewDimension(customSize.width, base.width);
  const height = clampPreviewDimension(customSize.height, base.height);
  return {
    ...base,
    width,
    height,
    shortLabel: `${width}×${height}`,
  };
}

export interface UiPreviewStateOption {
  readonly id: string;
  readonly label: string;
  readonly createFactory: () => () => UiChild;
  readonly prepareFactory: (ctx: UiPreviewContext) => Promise<() => UiChild>;
}

export type ResolveTsxPreviewResult =
  | {
      readonly ok: true;
      readonly componentName: string;
      readonly defaultStateId: string;
      readonly states: readonly UiPreviewStateOption[];
      readonly exportedComponents: readonly string[];
      readonly hasPreviewConfig: boolean;
      readonly requiresProps: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly exportedComponents: readonly string[];
      readonly hasPreviewConfig: boolean;
    };

export interface PreviewUiTarget {
  readonly file: string | null;
  readonly ui: Ui;
  readonly uiPick: Store<UiPickState>;
  readonly uiDebug?: UiDebugController;
  readonly revision: Store<{ readonly revision: number }>;
  readonly bumpRevision: () => void;
  readonly isDisposed: () => boolean;
}

export const activePreviewUiStore = new Store<{ readonly target: PreviewUiTarget | null }>({
  target: null,
});

/** Publishes or clears the active UI Preview inspection target for the UI Inspector panel. */
export function setActivePreviewUiTarget(target: PreviewUiTarget | null): void {
  if (activePreviewUiStore.state.target !== target) {
    activePreviewUiStore.set({ target });
  }
}

export { setUiPreviewWorkspaceActive, uiPreviewModeStore };

export interface UiPreviewTargetState {
  readonly tsxFile: string | null;
}

export const uiPreviewTargetStore = new Store<UiPreviewTargetState>({
  tsxFile: null,
});

/** Sets the active `.tsx` UI file for the Editor UI Preview workspace. */
export function selectTsxUiPreviewFile(file: string | null): void {
  const prev = uiPreviewTargetStore.state;
  if (prev.tsxFile !== file) {
    uiPreviewTargetStore.set({ tsxFile: file });
  }
}

export const uiPreviewFilesStore = new Store<{ readonly files: readonly UiPreviewFileInfo[] }>({
  files: [],
});

/** Resolves effective safe-area insets for a viewport preset based on toggle state. */
export function resolvePreviewSafeArea(
  preset: UiPreviewViewportPreset,
  enabled: boolean,
): UiPreviewSafeAreaInsets {
  return enabled ? preset.defaultSafeArea : { top: 0, right: 0, bottom: 0, left: 0 };
}

/** Selects the next active preset state ID while preserving `previousStateId` across hot reloads when possible. */
export function chooseNextPreviewStateId(
  states: readonly UiPreviewStateOption[],
  previousStateId: string | null,
  preferredDefaultId: string,
): string {
  if (previousStateId !== null && states.some((s) => s.id === previousStateId)) {
    return previousStateId;
  }
  if (states.some((s) => s.id === preferredDefaultId)) {
    return preferredDefaultId;
  }
  return states[0]?.id ?? "default";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isUiChildLike(value: unknown): value is UiChild {
  if (value === null || value === undefined) return true;
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean" || t === "function") return true;
  if (Array.isArray(value)) return true;
  if (t === "object") {
    const obj = value as Record<string | symbol, unknown>;
    if ("mountInto" in obj) return true;
    if ("id" in obj && "children" in obj && "sources" in obj) return true;
    if (Object.getOwnPropertySymbols(obj).some((sym) => sym.description === "takten.ui.jsx")) {
      return true;
    }
  }
  return false;
}

function wrapTheme(theme: Theme | undefined, child: UiChild): UiChild {
  return theme ? ThemeProvider(theme, () => child) : child;
}

function preferredComponentFromHint(
  candidates: readonly {
    readonly key: string;
    readonly fn: (props: Record<string, unknown>) => UiChild;
  }[],
  fileHint?: string | null,
): { readonly key: string; readonly fn: (props: Record<string, unknown>) => UiChild } | undefined {
  if (candidates.length === 0) return undefined;
  if (fileHint) {
    const base =
      fileHint
        .split("/")
        .pop()
        ?.replace(/(?:\.ui)?\.tsx$/i, "")
        .toLowerCase() ?? "";
    if (base.length > 0) {
      const exact = candidates.find((c) => c.key.toLowerCase() === base);
      if (exact) return exact;
      const withScreen = candidates.find((c) => c.key.toLowerCase() === `${base}screen`);
      if (withScreen) return withScreen;
      const prefix = candidates.find((c) => c.key.toLowerCase().startsWith(base));
      if (prefix) return prefix;
    }
  }
  return candidates[0];
}

/**
 * Inspects a dynamically imported `.tsx` UI module for a renderable component export and optional
 * selectable preview states (`export const preview = { component?, theme?, defaultState?, setup?, render?, states }`
 * or `export const previewStates = { ... }`).
 */
export function resolveTsxPreviewModule(
  mod: unknown,
  fileHint?: string | null,
): ResolveTsxPreviewResult {
  if (!mod || typeof mod !== "object") {
    return {
      ok: false,
      error: "TSX preview module did not export an object.",
      exportedComponents: [],
      hasPreviewConfig: false,
    };
  }
  const exportsObj = mod as Record<string, unknown>;
  const previewConfig = isPlainRecord(exportsObj.preview) ? exportsObj.preview : undefined;
  const rawStates = isPlainRecord(previewConfig?.states)
    ? previewConfig.states
    : isPlainRecord(exportsObj.previewStates)
      ? exportsObj.previewStates
      : undefined;
  const previewTheme = isPlainRecord(previewConfig?.theme)
    ? (previewConfig.theme as unknown as Theme)
    : undefined;
  const setupFn =
    typeof previewConfig?.setup === "function"
      ? (previewConfig.setup as (ctx: UiPreviewContext) => void | Promise<void>)
      : undefined;
  const renderFn =
    typeof previewConfig?.render === "function"
      ? (previewConfig.render as (ctx: UiPreviewContext) => UiChild | Promise<UiChild>)
      : undefined;
  const hasPreviewConfig =
    previewConfig !== undefined || rawStates !== undefined || renderFn !== undefined;

  const exportedComponents: string[] = [];
  const capitalizedExports: {
    readonly key: string;
    readonly fn: (props: Record<string, unknown>) => UiChild;
  }[] = [];

  if (typeof exportsObj.default === "function") {
    exportedComponents.push(exportsObj.default.name || "default");
  }
  for (const [key, value] of Object.entries(exportsObj)) {
    if (typeof value === "function" && /^[A-Z]/.test(key)) {
      if (!exportedComponents.includes(key)) exportedComponents.push(key);
      capitalizedExports.push({
        key,
        fn: value as (props: Record<string, unknown>) => UiChild,
      });
    }
  }

  let component: ((props: Record<string, unknown>) => UiChild) | undefined;
  let componentName = "Default";

  if (typeof previewConfig?.component === "function") {
    component = previewConfig.component as (props: Record<string, unknown>) => UiChild;
    componentName = component.name || "PreviewComponent";
    if (!exportedComponents.includes(componentName)) exportedComponents.unshift(componentName);
  } else if (typeof exportsObj.default === "function") {
    component = exportsObj.default as (props: Record<string, unknown>) => UiChild;
    componentName = component.name || "default";
  } else {
    const chosen = preferredComponentFromHint(capitalizedExports, fileHint);
    if (chosen) {
      component = chosen.fn;
      componentName = chosen.key;
    }
  }

  let setupRan = false;
  let setupPromise: Promise<void> | null = null;
  const ensureSetup = async (ctx: UiPreviewContext): Promise<void> => {
    if (!setupFn || setupRan) return;
    setupPromise ??= Promise.resolve(setupFn(ctx)).then(
      () => {
        setupRan = true;
      },
      (err) => {
        setupPromise = null;
        throw err;
      },
    );
    await setupPromise;
  };

  const states: UiPreviewStateOption[] = [];
  if (rawStates) {
    for (const [id, entry] of Object.entries(rawStates)) {
      if (typeof entry === "function") {
        const fn = entry as (ctx: UiPreviewContext) => unknown;
        states.push({
          id,
          label: id,
          createFactory: () => () => {
            const out = fn(undefined as unknown as UiPreviewContext);
            if (!isUiChildLike(out) && isPlainRecord(out) && component) {
              return wrapTheme(previewTheme, component(out));
            }
            return wrapTheme(previewTheme, out as UiChild);
          },
          prepareFactory: async (ctx) => {
            await ensureSetup(ctx);
            const out = await fn(ctx);
            if (!isUiChildLike(out) && isPlainRecord(out)) {
              if (!component) {
                throw new Error(
                  `Preview state "${id}" returned props, but no component function export was found.`,
                );
              }
              const Comp = component;
              return () => wrapTheme(previewTheme, Comp(out));
            }
            return () => wrapTheme(previewTheme, out as UiChild);
          },
        });
      } else if (isUiChildLike(entry) && !isPlainRecord(entry)) {
        states.push({
          id,
          label: id,
          createFactory: () => () => wrapTheme(previewTheme, entry),
          prepareFactory: async (ctx) => {
            await ensureSetup(ctx);
            return () => wrapTheme(previewTheme, entry);
          },
        });
      } else if (isPlainRecord(entry)) {
        if (isUiChildLike(entry)) {
          states.push({
            id,
            label: id,
            createFactory: () => () => wrapTheme(previewTheme, entry as UiChild),
            prepareFactory: async (ctx) => {
              await ensureSetup(ctx);
              return () => wrapTheme(previewTheme, entry as UiChild);
            },
          });
        } else {
          if (!component) {
            return {
              ok: false,
              error: `Preview state "${id}" provides props, but no component function export was found.`,
              exportedComponents,
              hasPreviewConfig,
            };
          }
          const Comp = component;
          const props = entry;
          states.push({
            id,
            label: id,
            createFactory: () => () => wrapTheme(previewTheme, Comp(props)),
            prepareFactory: async (ctx) => {
              await ensureSetup(ctx);
              return () => wrapTheme(previewTheme, Comp(props));
            },
          });
        }
      } else {
        return {
          ok: false,
          error: `Unsupported preview state "${id}": expected a props object, UI element, or factory function.`,
          exportedComponents,
          hasPreviewConfig,
        };
      }
    }
  }

  if (states.length === 0 && renderFn) {
    states.push({
      id: "default",
      label: "Default",
      createFactory: () => () =>
        wrapTheme(previewTheme, renderFn(undefined as unknown as UiPreviewContext) as UiChild),
      prepareFactory: async (ctx) => {
        await ensureSetup(ctx);
        const child = await renderFn(ctx);
        return () => wrapTheme(previewTheme, child);
      },
    });
  }

  if (states.length === 0) {
    if (!component) {
      return {
        ok: false,
        error:
          "No renderable TSX UI component found (export a default/capitalized component function or `preview`).",
        exportedComponents,
        hasPreviewConfig,
      };
    }
    const Comp = component;
    states.push({
      id: "default",
      label: "Default",
      createFactory: () => () => wrapTheme(previewTheme, Comp({})),
      prepareFactory: async (ctx) => {
        await ensureSetup(ctx);
        return () => wrapTheme(previewTheme, Comp({}));
      },
    });
  }

  const preferredDefault =
    typeof previewConfig?.defaultState === "string" ? previewConfig.defaultState : states[0]!.id;

  return {
    ok: true,
    componentName:
      componentName === "Default" && renderFn && !component ? "Preview" : componentName,
    defaultStateId: states.some((s) => s.id === preferredDefault)
      ? preferredDefault
      : states[0]!.id,
    states,
    exportedComponents,
    hasPreviewConfig,
    requiresProps: !hasPreviewConfig && component !== undefined && component.length > 0,
  };
}

const INERT_CLOCK: FrameClock = {
  now: () => 0,
  requestFrame: () => 0,
  cancelFrame: () => {},
};

function previewGeometry(preset: UiPreviewViewportPreset, enabled: boolean) {
  const { width, height, devicePixelRatio = 1, capsule } = preset;
  const viewport: Viewport = {
    width,
    height,
    devicePixelRatio,
    safeArea: resolvePreviewSafeArea(preset, enabled),
    occluded: enabled && capsule ? [capsule] : [],
  };
  const display: DisplayMetrics = {
    width,
    height,
    devicePixelRatio,
    deviceClass: capsule || height > width ? "phone" : "desktop",
  };
  return { viewport, display };
}

/** Creates a lightweight deterministic `UiPlatform` with updatable viewport dimensions and safe area. */
export function createPreviewUiPlatform(
  preset: UiPreviewViewportPreset,
  safeAreaEnabled: boolean,
): UiPlatform & {
  setViewport(nextPreset: UiPreviewViewportPreset, nextSafeAreaEnabled: boolean): void;
  getDisplay(): DisplayMetrics;
} {
  const geometry = signal(previewGeometry(preset, safeAreaEnabled));
  const listeners = new Set<(viewport: Viewport) => void>();
  const currentViewport = () => geometry().viewport;

  const inertInput: PlatformInput = {
    onEvent: () => () => {},
    getGamepads: () => [],
    getViewport: currentViewport,
    rumble: () => {},
    getKeyNames: () => Effect.succeed(new Map()),
    capturePointer: () => Effect.succeed("denied" as const),
    releasePointer: () => {},
    startMotion: () => Effect.succeed("denied" as const),
    stopMotion: () => {},
  };

  return {
    input: inertInput,
    clock: INERT_CLOCK,
    textInput: {
      open: (options) => ({
        value: options.value ?? "",
        close: () => {},
      }),
    },
    getViewport: currentViewport,
    onResize: (listener: (viewport: Viewport) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getDisplay: () => geometry().display,
    setViewport(nextPreset, nextSafeAreaEnabled) {
      const next = previewGeometry(nextPreset, nextSafeAreaEnabled);
      geometry.set(next);
      const { viewport } = next;
      for (const listener of listeners) listener(viewport);
    },
  };
}

export type PreviewRunPromise = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Promise<A>;

export interface TsxUiPreviewSessionOptions {
  readonly presetId?: UiPreviewPresetId;
  readonly safeAreaEnabled?: boolean;
  readonly customSize?: UiPreviewViewportSize;
  readonly container?: HTMLElement | null;
  readonly editor?: EditorService;
}

let nextSessionSeq = 0;
const AnyI18n = Context.Service<I18n>("@takten/i18n/I18n");

function canUseBrowserWebGL2(container: HTMLElement | null | undefined): container is HTMLElement {
  if (!container) return false;
  if (typeof WebGL2RenderingContext === "undefined") return false;
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return false;
  if (typeof document === "undefined" || typeof document.createElement !== "function") return false;
  return true;
}

function createPreviewCanvas(width: number, height: number): HTMLCanvasElement {
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const el = document.createElement("canvas") as HTMLCanvasElement & {
      getContext?: (id: string) => unknown;
    };
    if (typeof el.getContext === "function" && el.getContext("2d") !== null) {
      el.width = width;
      el.height = height;
      return el;
    }
  }
  const stubCtx = {
    font: "",
    textBaseline: "top",
    textAlign: "left",
    fillStyle: "#000000",
    strokeStyle: "#000000",
    measureText: (text: string) => ({
      width: text.length * 8,
      actualBoundingBoxAscent: 10,
      actualBoundingBoxDescent: 3,
    }),
    clearRect: () => {},
    fillRect: () => {},
    fillText: () => {},
    strokeText: () => {},
    beginPath: () => {},
    rect: () => {},
    clip: () => {},
    save: () => {},
    restore: () => {},
    scale: () => {},
    translate: () => {},
    setTransform: () => {},
  };
  return {
    width,
    height,
    getContext: () => stubCtx,
  } as unknown as HTMLCanvasElement;
}

function wrapPreviewPlatform(
  base: PlatformApi,
  initialPreset: UiPreviewViewportPreset,
  safeAreaEnabled: boolean,
) {
  const geometry = createPreviewUiPlatform(initialPreset, safeAreaEnabled);
  const currentViewport = geometry.getViewport;
  let inputActive = true;

  const wrappedInput: PlatformInput = Object.assign(Object.create(base.input), {
    getViewport: currentViewport,
    onEvent: (listener: Parameters<PlatformInput["onEvent"]>[0]) =>
      base.input.onEvent((event) => {
        if (!inputActive) return;
        listener(event);
      }),
  });

  const wrapped: PlatformApi = Object.assign(Object.create(base), {
    input: wrappedInput,
    getViewport: currentViewport,
    getDisplay: geometry.getDisplay,
    onResize: (listener: (viewport: Viewport) => void) => {
      const stop = geometry.onResize(listener);
      const stopBase = base.onResize(() => listener(currentViewport()));
      return () => {
        stop();
        stopBase();
      };
    },
  });

  return {
    platform: wrapped,
    setInputActive(nextActive: boolean) {
      inputActive = nextActive;
    },
    setViewport: geometry.setViewport,
    getViewport: currentViewport,
    getDisplay: geometry.getDisplay,
  };
}

/**
 * Isolated `@takten/ui` preview session driving the TSX UI Previewer, real `@takten/render-pixi`
 * canvas rendering in browsers (with headless fallback in jsdom), `UiPreviewContext`, HMR swaps,
 * and viewport preset / safe-area updates.
 */
export class TsxUiPreviewSession {
  readonly mountId: string;
  readonly ui: Ui;
  readonly app: App;
  readonly hasPixiRenderer: boolean;
  readonly uiDebug: UiDebugController;
  readonly uiPick: Store<UiPickState>;
  readonly revision = new Store<{ readonly revision: number }>({ revision: 0 });
  private readonly closeScope: () => Promise<void>;
  private readonly viewportHost: {
    setInputActive?(nextActive: boolean): void;
    setViewport(nextPreset: UiPreviewViewportPreset, nextSafeAreaEnabled: boolean): void;
    getViewport(): Viewport;
    getDisplay(): DisplayMetrics;
  };
  private activePortraitReleases = new Set<() => void>();
  private readonly contextPortraits = new WeakMap<UiPreviewContext, Set<() => void>>();
  private mounted = false;
  private disposed = false;
  private renderActive = true;
  private rafId = 0;
  private lastFrameMs = 0;
  private textVersion = 0;
  private paintVersion = 0;

  private constructor(
    mountId: string,
    ui: Ui,
    app: App,
    hasPixiRenderer: boolean,
    uiDebug: UiDebugController,
    uiPick: Store<UiPickState>,
    viewportHost: {
      setInputActive?(nextActive: boolean): void;
      setViewport(nextPreset: UiPreviewViewportPreset, nextSafeAreaEnabled: boolean): void;
      getViewport(): Viewport;
      getDisplay(): DisplayMetrics;
    },
    closeScope: () => Promise<void>,
  ) {
    this.mountId = mountId;
    this.ui = ui;
    this.app = app;
    this.hasPixiRenderer = hasPixiRenderer;
    this.uiDebug = uiDebug;
    this.uiPick = uiPick;
    this.viewportHost = viewportHost;
    this.closeScope = closeScope;
  }

  /** Constructs an isolated `TsxUiPreviewSession` using a caller-provided Effect runner. */
  static make(
    runPromise: PreviewRunPromise,
    presetOrOptions: UiPreviewPresetId | TsxUiPreviewSessionOptions = "desktop",
    safeAreaEnabledArg = true,
  ): Promise<TsxUiPreviewSession> {
    const opts: TsxUiPreviewSessionOptions =
      typeof presetOrOptions === "string"
        ? { presetId: presetOrOptions, safeAreaEnabled: safeAreaEnabledArg }
        : presetOrOptions;
    const presetId = opts.presetId ?? "desktop";
    const safeAreaEnabled = opts.safeAreaEnabled ?? true;
    const preset = resolvePreviewViewportPreset(presetId, opts.customSize);

    return runPromise(
      Effect.gen(function* () {
        const childScope = yield* Scope.make();
        const stopSyncs: Array<() => void> = [];
        return yield* Effect.gen(function* () {
          const uiDebug = createUiDebug();
          const uiPick = createUiPickStore();

          const usePixi = canUseBrowserWebGL2(opts.container);
          let app!: App;
          let viewportHost!: {
            setInputActive?(nextActive: boolean): void;
            setViewport(nextPreset: UiPreviewViewportPreset, nextSafeAreaEnabled: boolean): void;
            getViewport(): Viewport;
            getDisplay(): DisplayMetrics;
          };

          if (usePixi) {
            const baseWebCtx = yield* Layer.build(webPlatform({ container: opts.container })).pipe(
              Scope.provide(childScope),
            );
            const rawPlatform = Context.get(baseWebCtx, Platform);
            const editor = opts.editor;
            const dataPlatform = editor
              ? withEditorDataFiles(
                  rawPlatform,
                  editor.connection?.state.assets ?? [],
                  editor.project?.generatedFiles ?? [],
                  {
                    codeHash: editor.project?.codeHash,
                    subpackages: () => editor.contentSnapshot?.state.subpackages ?? {},
                    knownSubpackages: () => [
                      ...(editor.project?.subpackages ?? []),
                      ...Object.values(editor.contentSnapshot?.state.assetSubpackages ?? {}),
                      ...Object.values(editor.contentSnapshot?.state.sceneSubpackages ?? {}),
                      ...Object.keys(editor.project?.codeLoaders ?? {}),
                    ],
                    dataFiles: () =>
                      Object.assign(
                        {},
                        editor.contentSnapshot?.state.subpackageTables,
                        editor.contentSnapshot?.state.localePayloads,
                      ),
                  },
                )
              : rawPlatform;

            const wrapped = wrapPreviewPlatform(dataPlatform, preset, safeAreaEnabled);
            viewportHost = wrapped;
            const previewPlatform = wrapped.platform;
            const liveTablesPlugin = editor ? createEditorLiveTablesPlugin(editor) : null;

            const navigation3D = editor?.connection
              ? updateProjectDocuments(editor, editor.connection.state.documents)
              : undefined;
            const builder = editor?.project?.game?.configure
              ? yield* editor.project.game
                  .configure(
                    {
                      defaultPlugins: liveTablesPlugin
                        ? [assetsPlugin, liveTablesPlugin]
                        : [assetsPlugin],
                    },
                    navigation3D ? { navigation3D } : {},
                  )
                  .pipe(Effect.provideService(Platform, previewPlatform))
              : createApp();

            if (!builder.has("transform")) builder.use(transformPlugin);
            if (!builder.has("assets")) builder.use(assetsPlugin);
            if (!builder.has("sprite")) builder.use(spritePlugin);
            if (liveTablesPlugin && !builder.has("tables")) builder.use(liveTablesPlugin);
            if (!builder.has("tween")) builder.use(tweenPlugin({}));
            if (!builder.has("presentation-tweens")) builder.use(presentationTweensPlugin());

            if (!builder.has("render")) {
              builder.use(pixiRender());
            }
            if (!builder.has("text")) {
              builder.use(textPlugin({ platform: previewPlatform }));
            }
            if (!builder.has("ui")) {
              builder.use(uiPlugin({ platform: previewPlatform }));
            }
            if (builder.serviceBackend(Render) === "pixi") {
              if (!builder.has("render-pixi.text")) builder.use(pixiText());
              if (!builder.has("render-pixi.ui")) builder.use(pixiUi());
            }

            let dataFiles: AppDataFiles | undefined;
            builder.use({
              name: "editor.view",
              build(b) {
                if (editor?.registry) {
                  for (const type of editor.registry.list()) {
                    if (type.relation) {
                      if (!b.hasRelation(type.name)) b.relation(type.def);
                    } else if (!b.hasComponent(type.name)) {
                      b.presentationComponent(type.def);
                    }
                  }
                }
                if (editor) {
                  b.startup((started) => {
                    dataFiles = new AppDataFiles(editor, started, true);
                    dataFiles.sync();
                  });
                }
              },
            });

            builder.use(uiPickOverlayPlugin(uiDebug, uiPick));

            app = yield* buildApp(builder.includePresentationComponentsInPreview()).pipe(
              Effect.provideService(Platform, previewPlatform),
              Scope.provide(childScope),
            );

            if (editor?.connection) {
              if (app.plugins.includes("scenes")) {
                provideScenes(
                  app,
                  Object.values(documents).filter(({ file }) => documentKind(file) === "scene"),
                  {
                    resolveAsset: assetResolver(editor.project, app),
                    names: editor.registry.nameLists,
                  },
                );
              }
              const syncData = () => dataFiles?.sync();
              stopSyncs.push(editor.connection.subscribe(syncData));
              if (editor.contentSnapshot) {
                stopSyncs.push(editor.contentSnapshot.subscribe(syncData));
              }
            }

            // Wire pick-overlay syncing into the built app if both Render and UiApi are active.
            const renderMaybe = app.tryGet(Render);
            if (renderMaybe instanceof PixiRender) {
              renderMaybe.resize(
                preset.width,
                preset.height,
                viewportHost.getViewport().devicePixelRatio,
              );
            }
          } else {
            const headlessPlatform = createPreviewUiPlatform(preset, safeAreaEnabled);
            viewportHost = headlessPlatform;
            const fullPlatform = {
              ...headlessPlatform,
              createCanvas: createPreviewCanvas,
              log: () => {},
            };
            const builder = createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(
                headlessRender({
                  size: {
                    width: preset.width,
                    height: preset.height,
                    pixelRatio: preset.devicePixelRatio ?? 1,
                  },
                }),
              )
              .use(textPlugin())
              .use(uiPlugin({ platform: headlessPlatform }));

            app = yield* buildApp(builder).pipe(
              Effect.provideService(Platform, fullPlatform as unknown as Platform["Service"]),
              Scope.provide(childScope),
            );
          }

          const ui = app.get(UiApi);
          ui.setScreen(viewportHost.getViewport());

          const hasPixiRenderer = app.tryGet(Render) instanceof PixiRender;
          nextSessionSeq += 1;
          const mountId = `editor.uiPreview.${nextSessionSeq}`;
          const session = new TsxUiPreviewSession(
            mountId,
            ui,
            app,
            hasPixiRenderer,
            uiDebug,
            uiPick,
            viewportHost,
            async () => {
              for (const stop of stopSyncs) stop();
              await runPromise(Scope.close(childScope, Exit.void));
            },
          );
          return session;
        }).pipe(
          Effect.onError((cause) =>
            Effect.sync(() => {
              for (const stop of stopSyncs) stop();
            }).pipe(Effect.andThen(Scope.close(childScope, Exit.failCause(cause)))),
          ),
        );
      }).pipe(
        Effect.mapError((cause) => (cause instanceof Error ? cause : new Error(String(cause)))),
      ),
    );
  }

  get isDisposed(): boolean {
    return this.disposed || this.ui.root.disposed;
  }

  bumpRevision(): void {
    if (this.disposed) return;
    this.revision.set({ revision: this.revision.state.revision + 1 });
  }

  resolveTexturePath(textureHandle: number): string | undefined {
    if (textureHandle <= 0) return undefined;
    const assets = this.app.tryGet(Assets);
    if (!assets) return undefined;
    try {
      return assets.nameOf(textureHandle);
    } catch {
      return undefined;
    }
  }

  /** Builds a live `UiPreviewContext` backed by this session's project `App`, `Tables`, `I18n`, `Assets`, and `PixiRender`. */
  createPreviewContext(): UiPreviewContext {
    const assets = this.app.get(Assets) as AssetsApi;
    const render = this.app.get(Render) as RenderApi;
    const tables = this.app.tryGet(Tables);
    const i18n = this.app.tryGet(AnyI18n);
    const { viewportHost, ui } = this;
    const portraitBatch = new Set<() => void>();

    const createPortraitSource =
      render instanceof PixiRender
        ? () => {
            const rawSource = createPrefabPortraitSource(render, assets);
            return {
              resolve(request: Parameters<typeof rawSource.resolve>[0]) {
                const snapshot = rawSource.resolve(request);
                if (snapshot.status !== "ready") return snapshot;
                const rawRelease = snapshot.portrait.release;
                let released = false;
                const trackedRelease = () => {
                  if (released) return;
                  released = true;
                  portraitBatch.delete(trackedRelease);
                  rawRelease();
                };
                portraitBatch.add(trackedRelease);
                return {
                  status: "ready" as const,
                  portrait: {
                    ...snapshot.portrait,
                    release: trackedRelease,
                  },
                };
              },
            };
          }
        : undefined;

    const ctx: UiPreviewContext = {
      app: this.app,
      ui: this.ui,
      assets,
      render,
      ...(tables !== undefined ? { tables } : {}),
      ...(i18n !== undefined ? { i18n } : {}),
      get locale() {
        return i18n?.locale ?? "en";
      },
      get width() {
        return viewportHost.getViewport().width;
      },
      get height() {
        return viewportHost.getViewport().height;
      },
      get viewport() {
        return viewportHost.getViewport();
      },
      get textScale() {
        return ui.zoom();
      },
      ...(createPortraitSource ? { createPortraitSource } : {}),
    };
    this.contextPortraits.set(ctx, portraitBatch);
    return ctx;
  }

  /** Releases portraits acquired under a prepared `UiPreviewContext` that was superseded or threw before mount. */
  releasePreviewContextPortraits(context: UiPreviewContext | undefined): void {
    if (!context) return;
    const batch = this.contextPortraits.get(context);
    if (!batch) return;
    this.contextPortraits.delete(context);
    this.releasePortraitSet(batch);
  }

  private releasePortraitSet(batch: Set<() => void>): void {
    const releases = Array.from(batch);
    batch.clear();
    for (const release of releases) {
      release();
    }
  }

  setRenderActive(active: boolean): void {
    this.renderActive = active;
    this.viewportHost.setInputActive?.(active);
    if (!active) {
      if (this.rafId !== 0 && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
      return;
    }
    this.ensureRenderLoop();
  }

  private ensureRenderLoop(): void {
    if (
      !this.hasPixiRenderer ||
      !this.renderActive ||
      this.disposed ||
      this.rafId !== 0 ||
      typeof requestAnimationFrame !== "function"
    ) {
      return;
    }
    this.lastFrameMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const tick = (nowMs: number) => {
      this.rafId = 0;
      if (this.disposed || !this.renderActive || !this.hasPixiRenderer) return;
      const dtSec = Math.min(0.05, Math.max(0, (nowMs - this.lastFrameMs) / 1000));
      this.lastFrameMs = nowMs;
      this.renderFrame(dtSec);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  renderFrame(realDt = 0): void {
    if (this.disposed) return;
    if (this.hasPixiRenderer) {
      this.app.frame(realDt);
    } else {
      this.ui.update(realDt);
    }
    if (this.textVersion !== this.ui.text.version || this.paintVersion !== this.ui.paintVersion) {
      this.textVersion = this.ui.text.version;
      this.paintVersion = this.ui.paintVersion;
      this.bumpRevision();
    }
  }

  setViewport(
    presetId: UiPreviewPresetId,
    safeAreaEnabled: boolean,
    customSize?: UiPreviewViewportSize,
  ): void {
    const preset = resolvePreviewViewportPreset(presetId, customSize);
    this.viewportHost.setViewport(preset, safeAreaEnabled);
    this.ui.setScreen(this.viewport);
    this.app.tryGet(Render)?.resize(preset.width, preset.height, this.viewport.devicePixelRatio);
    this.renderFrame(0);
    this.bumpRevision();
  }

  mountFactory(
    factory: () => UiChild,
    _presetId: UiPreviewPresetId,
    _safeAreaEnabled: boolean,
    options?: { readonly mode?: "mount" | "hot-reload"; readonly context?: UiPreviewContext },
  ): { readonly ok: true } | { readonly ok: false; readonly error: string } {
    const incomingBatch = options?.context
      ? (this.contextPortraits.get(options.context) ?? new Set<() => void>())
      : new Set<() => void>();
    if (options?.context) {
      this.contextPortraits.delete(options.context);
    }
    const previousBatch = this.activePortraitReleases;
    try {
      const mode = options?.mode ?? "mount";
      if (mode === "hot-reload" && this.mounted && hotMountIds().includes(this.mountId)) {
        hotSwap(this.mountId, factory);
      } else {
        if (this.mounted) {
          unmountHot(this.mountId);
          this.mounted = false;
        }
        // Always enable safeArea container so toggling safeArea ON dynamically applies insets.
        mountHot(this.ui, this.mountId, factory, undefined, { safeArea: true });
        this.mounted = true;
      }
      this.activePortraitReleases = incomingBatch;
      this.releasePortraitSet(previousBatch);
      this.renderFrame(0);
      this.ensureRenderLoop();
      this.bumpRevision();
      return { ok: true };
    } catch (error) {
      if (!this.mounted) {
        this.activePortraitReleases = new Set();
        this.releasePortraitSet(previousBatch);
      }
      this.releasePortraitSet(incomingBatch);
      this.bumpRevision();
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  unmount(): void {
    if (this.mounted) {
      unmountHot(this.mountId);
      this.mounted = false;
      this.releasePortraitSet(this.activePortraitReleases);
      this.renderFrame(0);
      this.bumpRevision();
    }
  }

  get i18n() {
    return this.app.tryGet(AnyI18n);
  }

  get locales(): readonly string[] {
    return this.i18n ? [...this.i18n.locales, PSEUDO_LOCALE] : [];
  }

  setTextScale(value: number): void {
    this.ui.zoom.set(value);
    this.renderFrame(0);
    this.bumpRevision();
  }

  get viewport(): Viewport {
    return this.viewportHost.getViewport();
  }

  get display(): DisplayMetrics {
    return this.viewportHost.getDisplay();
  }

  inspectTree(): readonly InspectedNode[] {
    return inspect(this.ui.root).children;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.setRenderActive(false);
    if (activePreviewUiStore.state.target?.ui === this.ui) {
      setActivePreviewUiTarget(null);
    }
    if (this.mounted) {
      unmountHot(this.mountId);
      this.mounted = false;
    }
    this.releasePortraitSet(this.activePortraitReleases);
    await this.closeScope();
  }
}
