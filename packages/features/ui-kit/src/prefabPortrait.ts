import {
  Box,
  createContext,
  Image,
  onCleanup,
  Provide,
  read,
  signal,
  Stack,
  Switch,
  tryUseContext,
  untrack,
  useFrame,
  watch,
  type BoxProps,
  type Color,
  type Content,
  type ImageContent,
  type Reactive,
  type Style,
  type UiChild,
  type UiNode,
} from "@takten/ui";

import { partStyle, type PartStyle, type PrefabPortraitState } from "./skin";

export type PortraitFit = "contain" | "cover";
export type PrefabPortraitStatus = "empty" | "loading" | "ready" | "error";

export interface PortraitPadding {
  readonly top?: number;
  readonly right?: number;
  readonly bottom?: number;
  readonly left?: number;
}

export interface PortraitOutline {
  readonly color: number;
  readonly width: number;
  readonly alpha?: number;
}

export interface PrefabPortraitRequest<TPrefab = unknown, TOverrides = unknown> {
  readonly prefab: TPrefab;
  readonly partId?: string;
  readonly overrides?: TOverrides;
  readonly width: number;
  readonly height: number;
  readonly fit?: PortraitFit;
  readonly padding?: number | PortraitPadding;
  readonly pixelRatio?: number;
  readonly background?: number;
  readonly backgroundAlpha?: number;
  readonly outline?: PortraitOutline;
  readonly flipX?: boolean;
  readonly flipY?: boolean;
  readonly key?: string;
}

export interface PrefabPortraitResult {
  readonly textureHandle: number;
  readonly width: number;
  readonly height: number;
  release(): void;
}

export type PrefabPortraitSnapshot =
  | { readonly status: "ready"; readonly portrait: PrefabPortraitResult }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: unknown };

/**
 * Backend-agnostic provider that renders a prefab portrait into a ref-counted UI texture handle.
 * Register via `PrefabPortraitProvider(source, content)` or pass via `PrefabPortrait({ source })`.
 */
export interface PrefabPortraitSource<TPrefab = unknown, TOverrides = unknown> {
  resolve(request: PrefabPortraitRequest<TPrefab, TOverrides>): PrefabPortraitSnapshot;
}

export const PrefabPortraitContext = createContext<PrefabPortraitSource>("prefab portrait source");

/** Provides a `PrefabPortraitSource` to `PrefabPortrait` instances inside `content`. */
export const PrefabPortraitProvider = (
  source: PrefabPortraitSource,
  content: Content | UiChild,
): UiChild => Provide(PrefabPortraitContext, source, content);

/** Reads the enclosing `PrefabPortraitSource`, if one was provided. */
export const usePrefabPortraitSource = (): PrefabPortraitSource | undefined =>
  tryUseContext(PrefabPortraitContext);

export interface PrefabPortraitProps<TPrefab = unknown, TOverrides = unknown> extends Omit<
  BoxProps,
  "children"
> {
  /** Prefab descriptor (typically a `CompiledPrefab`) to render as a portrait. */
  readonly prefab: Reactive<TPrefab | undefined>;
  /** Optional nested part ID within `prefab`. */
  readonly partId?: Reactive<string | undefined>;
  /** Optional component/part overrides applied before rendering the portrait. */
  readonly overrides?: Reactive<TOverrides | undefined>;
  /** Explicit portrait provider; defaults to `PrefabPortraitProvider` context. */
  readonly source?: PrefabPortraitSource<TPrefab, TOverrides>;
  /** Offscreen portrait pixel width; defaults to numeric `width` prop or `64`. */
  readonly portraitWidth?: number;
  /** Offscreen portrait pixel height; defaults to numeric `height` prop or `64`. */
  readonly portraitHeight?: number;
  /** How the prefab is framed inside the offscreen portrait texture. Default `"contain"`. */
  readonly fit?: Reactive<PortraitFit>;
  /** Inner padding in portrait pixels inside the offscreen portrait texture. */
  readonly portraitPadding?: number | PortraitPadding;
  /** Offscreen portrait backing pixel ratio. Default `1`. */
  readonly pixelRatio?: number;
  /** Optional background fill (`0xRRGGBB`) rendered into the offscreen portrait. */
  readonly background?: Reactive<number | undefined>;
  /** Opacity (`0..1`) for `background`. Default `1` when `background` is set. */
  readonly backgroundAlpha?: Reactive<number | undefined>;
  /** Optional combined silhouette outline around the framed prefab. */
  readonly outline?: Reactive<PortraitOutline | undefined>;
  /** Mirror horizontally in portrait space. */
  readonly flipX?: Reactive<boolean>;
  /** Mirror vertically in portrait space. */
  readonly flipY?: Reactive<boolean>;
  /** Fit mode used by the inner `Image` node. Defaults to `fit` (`"contain"`). */
  readonly imageFit?: Reactive<ImageContent["fit"]>;
  /** Tint multiplied onto the rendered portrait image. Default `0xffffff`. */
  readonly imageColor?: Reactive<Color>;
  /** Shown while required prefab assets are loading (defaults to `fallback`). */
  readonly loading?: Content | UiChild;
  /** Shown when `prefab` is `undefined` or portrait rendering fails. */
  readonly fallback?: Content | UiChild;
  /** Called when portrait resolution reports an error. */
  readonly onError?: (error: unknown) => void;
  /** Custom part styles overriding `"portrait.root"` and `"portrait.frame"`. */
  readonly skin?: {
    readonly root?: PartStyle<PrefabPortraitState>;
    readonly frame?: PartStyle<PrefabPortraitState>;
  };
}

const PORTRAIT_ROOT = (state: PrefabPortraitState): Style => ({
  radius: "md",
  overflow: "hidden",
  align: "center",
  justify: "center",
  ...(state.status !== "ready" && { background: "sunken" }),
});

const PORTRAIT_FRAME: Style = {};

function resolvePortraitSize(explicit: number | undefined, propSize: BoxProps["width"]): number {
  if (explicit !== undefined) return explicit;
  const value = read(propSize);
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 64;
}

/**
 * Renders a static or reactively updated portrait directly from a prefab via a registered
 * `PrefabPortraitSource`, framing the prefab cleanly and releasing texture refs on change or unmount.
 */
export function PrefabPortrait<TPrefab = unknown, TOverrides = unknown>(
  props: PrefabPortraitProps<TPrefab, TOverrides>,
): UiNode {
  const {
    prefab,
    partId,
    overrides,
    source,
    portraitWidth,
    portraitHeight,
    fit = "contain",
    portraitPadding,
    pixelRatio,
    background,
    backgroundAlpha,
    outline,
    flipX,
    flipY,
    imageFit,
    imageColor = 0xffffff,
    loading,
    fallback,
    onError,
    skin,
    style,
    ...rest
  } = props;

  const resolvedSource =
    (source as PrefabPortraitSource<TPrefab, TOverrides> | undefined) ??
    (usePrefabPortraitSource() as PrefabPortraitSource<TPrefab, TOverrides> | undefined);
  if (!resolvedSource) {
    throw new Error(
      "[ui-kit] PrefabPortrait: missing PrefabPortraitSource (pass source prop or wrap with PrefabPortraitProvider)",
    );
  }

  const status = signal<PrefabPortraitStatus>("empty");
  const textureHandle = signal(0);
  const retryTick = signal(0);
  let activePortrait: PrefabPortraitResult | undefined;

  const releaseActive = () => {
    const prev = activePortrait;
    activePortrait = undefined;
    prev?.release();
  };

  onCleanup(releaseActive);

  useFrame(() => {
    if (status.peek() === "loading") {
      retryTick.update((n) => n + 1);
    }
  });

  watch(() => {
    retryTick();
    const targetPrefab = read(prefab);
    const targetPartId = read(partId);
    const targetOverrides = read(overrides);
    const targetW = resolvePortraitSize(portraitWidth, rest.width);
    const targetH = resolvePortraitSize(portraitHeight, rest.height);
    const targetFit = read(fit);
    const targetBg = read(background);
    const targetBgAlpha = read(backgroundAlpha);
    const targetOutline = read(outline);
    const targetFlipX = Boolean(read(flipX));
    const targetFlipY = Boolean(read(flipY));

    if (targetPrefab === undefined) {
      textureHandle.set(0);
      status.set("empty");
      releaseActive();
      return;
    }

    let snapshot: PrefabPortraitSnapshot;
    try {
      snapshot = untrack(() =>
        resolvedSource.resolve({
          prefab: targetPrefab,
          ...(targetPartId !== undefined && { partId: targetPartId }),
          ...(targetOverrides !== undefined && { overrides: targetOverrides }),
          width: targetW,
          height: targetH,
          fit: targetFit,
          ...(portraitPadding !== undefined && { padding: portraitPadding }),
          ...(pixelRatio !== undefined && { pixelRatio }),
          ...(targetBg !== undefined && { background: targetBg }),
          ...(targetBgAlpha !== undefined && { backgroundAlpha: targetBgAlpha }),
          ...(targetOutline !== undefined && { outline: targetOutline }),
          flipX: targetFlipX,
          flipY: targetFlipY,
        }),
      );
    } catch (error) {
      snapshot = { status: "error", error };
    }

    if (snapshot.status === "ready") {
      const prev = activePortrait;
      activePortrait = snapshot.portrait;
      textureHandle.set(snapshot.portrait.textureHandle);
      status.set("ready");
      if (prev && prev !== snapshot.portrait) prev.release();
      return;
    }

    if (snapshot.status === "loading") {
      textureHandle.set(0);
      status.set("loading");
      releaseActive();
      return;
    }

    textureHandle.set(0);
    status.set("error");
    releaseActive();
    onError?.(snapshot.error);
    if (!fallback && !onError) {
      throw snapshot.error instanceof Error ? snapshot.error : new Error(String(snapshot.error));
    }
  });

  const state = (): PrefabPortraitState => ({
    status: status(),
    fit: read(fit),
  });

  const merged = [style].flat();

  return Stack(
    {
      role: "img",
      shrink: 0,
      width: rest.width ?? portraitWidth ?? 64,
      height: rest.height ?? portraitHeight ?? 64,
      ...rest,
      style: [partStyle(["portrait.root"], skin?.root, PORTRAIT_ROOT, state), ...merged],
    },
    [
      Switch(status, {
        ready: () =>
          Image({
            src: textureHandle,
            fit: () => read(imageFit) ?? read(fit),
            color: imageColor,
            width: "100%",
            height: "100%",
          }),
        loading: loading ?? fallback,
        error: fallback,
        empty: fallback,
      }),
      Box({
        position: "absolute",
        inset: 0,
        hit: "ignoreAll",
        style: partStyle(["portrait.frame"], skin?.frame, PORTRAIT_FRAME, state),
      }),
    ],
  );
}
