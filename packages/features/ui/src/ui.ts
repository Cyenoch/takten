import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import type { AssetPath } from "@takten/assets";
import type { Rect, Vec2, Vec3 } from "@takten/math";
import type { PlatformApi, SafeArea, Viewport } from "@takten/platform";
import type { View, ViewRef, VisualPoint } from "@takten/render";
import type { TextApi, TextOptions } from "@takten/text";
import { createMotionPool } from "@takten/tween";

import { Clearance } from "./clearance";
import { createNode, UiContext, ViewContext } from "./create";
import type { UiChild } from "./element";
import { FocusController, type UiNavigationKeys } from "./focus";
import { hitTest, reacts, screenRect } from "./geometry";
import { inspect, type InspectedNode } from "./inspect";
import { UiApi, type OpenTextInput } from "./layer";
import { layoutTree } from "./layout/engine";
import { commit, detach, mountChildren, rootSlot, type Slot } from "./mount";
import { MultiFocusManager, type FocusChannel } from "./multiFocus";
import {
  isInside,
  markLayout,
  markPaint,
  markStyle,
  walk,
  type IconResolver,
  type UiNode,
  type ViewLifetime,
} from "./node";
import { completeTrackFromPool, isMoving, removeTrack, send, velocityOf } from "./motion/track";
import { SharedElements } from "./motion/shared";
import { PointerController } from "./pointer";
import {
  batch,
  createRoot,
  createScope,
  getOwner,
  onCleanup,
  provideContext,
  runWithOwner,
  signal,
  watch,
  type Owner,
  type ReadSignal,
  type Signal,
} from "@takten/signals";
import { restyle, restylePaint } from "./restyle";
import type { InputRouter } from "./router";
import {
  applyUiScrollAndFocus,
  captureUiSnapshot,
  restoreUiAdapters,
  type UiSnapshot,
  type UiSnapshotAdapter,
} from "./snapshot";
import type { Style } from "./style";
import { darkTheme, SOUND_TOKENS, type Theme } from "./theme";
import { createThemeScope, ThemeContext } from "./themeScope";

/** CSS px of the shorter side. The smallest tablets have 744. */
const PHONE_BELOW = 600;
/** CSS px. */
const TOUCH_TARGET = 44;

export interface UiViewport {
  /** In UI units: the canvas size divided by `scale`. */
  readonly width: number;
  readonly height: number;
  readonly safeArea: SafeArea;
  /** Where the host draws something of its own, such as the menu button of a mini game. */
  readonly occluded: readonly Rect[];
  /** Canvas CSS px per UI unit. */
  readonly scale: number;
  /** What a finger needs to hit something, in UI units: 44 CSS px on a screen as small as a phone's, else 0. */
  readonly touchTarget: number;
}

export type InputDevice = "keyboard" | "gamepad" | "touch";

export type KeyHintResolver = (
  action: string,
  device: InputDevice,
  channel?: FocusChannel,
) => ReturnType<NonNullable<TextOptions["resolveKey"]>> | undefined;

export interface UiOptions {
  /** Default: `darkTheme`. Change it later with `ui.theme.set`. */
  readonly theme?: Theme;
  /**
   * Canvas CSS px per UI unit, e.g. `(v) => Math.max(1, v.height / 720)` to grow with large screens. Default 1.
   * Below 1, text gets small on phones; what is pressed does not get too small for a finger, see `touchTarget`.
   * `ui.zoom` multiplies it, for a text size setting.
   */
  readonly scale?: number | ((viewport: Viewport) => number);
  /** Custom keyboard bindings for focus navigation, confirm, and back actions. */
  readonly navigation?: UiNavigationKeys;
  /**
   * Going past the last control leads back to the first, in the screen with no scope open and in scopes and seats
   * that do not say. Default false.
   */
  readonly wrapFocus?: boolean;
  /** A control the mouse moves onto takes the focus, so keys and the pad go on from there. Default false. */
  readonly focusOnHover?: boolean;
  /** Default device-aware `[key=action]` resolver for rich `<Text markup>`. */
  readonly resolveKey?: KeyHintResolver;
  /** Default `[icon=name]` resolver for rich `<Text markup>`. */
  readonly resolveIcon?: IconResolver;
}

export interface MountOptions {
  /**
   * Keep clear of notches, system bars and the menu button of mini games. Default true; false for full-bleed
   * backgrounds.
   */
  readonly safeArea?: boolean;
  /** Remove this view and its overlays immediately on disposal. Local exits still animate while mounted. */
  readonly exit?: false;
}

export type UiPlatform = Pick<
  PlatformApi,
  "input" | "clock" | "textInput" | "getViewport" | "onResize" | "getDisplay"
>;

export interface UiGroupDiagnostic {
  readonly width: number;
  readonly height: number;
  readonly format: string;
  readonly nodeId: number;
  readonly reason: string;
  readonly bytes: number;
}

export interface UiDiagnostics {
  readonly layouts: number;
  readonly textMeasures: number;
  readonly vectorRebuilds: number;
  readonly vectorGeometryBytes: number;
  readonly groupBytes: number;
  readonly groups: readonly UiGroupDiagnostic[];
}

/** What the rest of the engine provides. */
export interface UiServices {
  readonly text: TextApi;
  readonly textureSize: (
    handle: number,
  ) => { readonly width: number; readonly height: number } | undefined;
  readonly texture: (path: AssetPath<"texture">) => number;
  /** Both do nothing without `@takten/audio`. */
  readonly prepareSound: (path: AssetPath<"sound">) => void;
  readonly playSound: (path: AssetPath<"sound">) => void;
  /** The view an entity is followed in, if no other is given. */
  readonly mainView: () => View;
  /** All active canvas views in draw order, when provided by the renderer. */
  readonly views?: () => readonly View[];
  /** Where an entity is drawn this frame, in the world. Undefined when it is gone. */
  readonly positionOf: (entity: EntityId) => Vec2 | undefined;
  /** Resolves a 3D `VisualPoint` (literal, entity, or socket + offset) at the current frame's displayed pose. */
  readonly resolvePoint3D?: (point: VisualPoint) => Vec3 | undefined;
  /** Resolves a complete `ViewRef` (World, full camera EntityId, seat, destination) to its active `View`. */
  readonly resolveView?: (ref: ViewRef) => View | undefined;
  readonly pixelRatio?: () => number;
  readonly restoreCount?: () => number;
  readonly stepIndex?: () => number;
  readonly onceDelivery?: () => App["onceDelivery"];
  readonly timelineKey?: () => string;
}

interface Timer {
  at: number;
  readonly fn: () => void;
}

/** Pops up next to something and closes when the player presses elsewhere. */
export interface Dismissable {
  readonly node: UiNode;
  /** Presses on it do not count as elsewhere. */
  readonly anchor: UiNode | undefined;
  dismiss(): void;
  /** The press that closes it does nothing else. */
  readonly swallow: boolean;
}

/** Restyling can change the layout and a size callback can change styles; that settles quickly or not at all. */
const MAX_PASSES = 8;

const FULL: Style = { position: "absolute", inset: 0 };

function makeTimeScaleSignal(): Signal<number> {
  const inner = signal(1);
  const sanitize = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);
  const read = (() => inner()) as Signal<number>;
  read.peek = () => inner.peek();
  read.set = (value: number) => inner.set(sanitize(value));
  read.update = (fn: (value: number) => number) => inner.set(sanitize(fn(inner.peek())));
  return read;
}

/** Padding that keeps content clear of notches and system bars. */
export const safeAreaPadding = ({ safeArea }: UiViewport): Style => ({
  paddingTop: safeArea.top,
  paddingRight: safeArea.right,
  paddingBottom: safeArea.bottom,
  paddingLeft: safeArea.left,
});

/**
 * One interface: the retained tree and everything that happens to it. It is not an ECS World. Nothing here
 * needs snapshots or hashing, and a tree of styles, closures and text does not fit columns of numbers.
 */
export class Ui {
  readonly root: UiNode;
  readonly theme: Signal<Theme>;
  /** Extra scale on top of `UiOptions.scale`. */
  readonly zoom = signal(1);
  /** Multiplier for UI motion tracks and typewriter playback (`>= 0`, `0` pauses visual motion). */
  readonly timeScale: Signal<number> = makeTimeScaleSignal();
  /** Last active input device observed by UI routing/focus. */
  readonly inputDevice = signal<InputDevice>("keyboard");
  private readonly focusChannels = new WeakMap<UiNode, Signal<FocusChannel | undefined>>();
  readonly resolveKey: KeyHintResolver | undefined;
  readonly resolveIcon: IconResolver | undefined;
  readonly viewport: ReadSignal<UiViewport> & { peek(): UiViewport };
  readonly pointer = new PointerController(this);
  /** `UiOptions.wrapFocus`, also for seats. */
  readonly wrapFocus: boolean;
  /** `UiOptions.focusOnHover`, also for seats. */
  readonly focusOnHover: boolean;
  readonly focus: FocusController;
  readonly input: InputRouter;
  readonly text: TextApi;
  readonly services: UiServices;
  readonly platform: UiPlatform;
  readonly openTextInput: OpenTextInput;
  /** Dialogs, popovers and toasts, above everything that is mounted. */
  readonly overlays: Slot;
  /** Elements that are the same on two screens. */
  readonly shared = new SharedElements();
  /** Presentation motion pool backing active UI property tracks. */
  readonly motionPool = createMotionPool();
  /** Seconds of real time. Does not stop while the game is paused. */
  time = 0;

  /** @internal */
  readonly dirtyStyles = new Set<UiNode>();
  /** @internal Nodes with bound paint-only props to draw anew, and no restyle pending. */
  readonly dirtyPaints = new Set<UiNode>();
  /** @internal */
  readonly animating = new Set<UiNode>();
  /** @internal Removed nodes and the parts of them that are still animating out. */
  readonly leaving = new Map<UiNode, readonly UiNode[]>();
  /** @internal Images whose size is not known yet. */
  readonly pendingImages = new Set<UiNode>();
  /** Nodes laid out again in the last frame, for tests and the profiler. */
  lastPlacements = 0;
  /** Cumulative and current-frame UI diagnostic counters (excluded from simulation hashes). */
  private _diagLayouts = 0;
  private _diagTextMeasures = 0;
  private _diagVectorRebuilds = 0;
  private _diagVectorGeometryBytes = 0;
  private _diagGroupBytes = 0;
  private _diagGroups: readonly UiGroupDiagnostic[] = [];
  /** True when a renderer sync (e.g. `UiSync`) populates `clipMode` and `canvasGroup` on nodes. */
  renderSynced = false;
  /** @internal True while `dispose()` is tearing down the UI tree. */
  disposing = false;
  /** @internal Monotonic update frame counter for dev diagnostics. */
  frameSeq = 0;
  /** @internal Depth counter suppressing signal-write warnings during internal motion/scroll/placer updates. */
  internalSignalWrites = 0;

  private readonly viewportSignal: Signal<UiViewport>;
  private screen: Viewport | undefined;
  private readonly owner: Owner;
  private multiFocusManager: MultiFocusManager | undefined;
  private readonly content: Slot;
  private readonly disposeRoot: () => void;
  private readonly disposers: (() => void)[] = [];
  private readonly timers = new Set<Timer>();
  private keyHolds = 0;
  private endedKeyHolds = 0;
  private pointerSuspensions = 0;
  private readonly frames = new Set<(dt: number) => void>();
  private readonly placers = new Set<() => void>();
  private readonly afterLayout = new Set<() => void>();
  private readonly timelineRestores = new Set<() => void>();
  private timelineGeneration = 0;
  private readonly snapshotAdapters = new Map<string, UiSnapshotAdapter>();
  private cancelPendingSnapshotRestore: (() => void) | undefined;
  private snapTransitionsPending = false;
  private readonly dismissables: Dismissable[] = [];
  /** Nodes with a layout transition that already have a place to slide from. */
  /** @internal Curve tolerance depends on the final frame transform. */
  readonly pathRefreshers = new Set<() => void>();
  private readonly sliding = new Set<UiNode>();
  private laidOutFor: UiViewport | undefined;
  private readonly clearance = new Clearance(this);
  private readonly scaleOption: NonNullable<UiOptions["scale"]>;
  private fontVersion: number;
  private readonly settleArrived = new Set<UiNode>();
  private readonly styleScratch: { node: UiNode | undefined; depth: number }[] = [];
  private readonly layoutBeforeScratch = new Map<
    UiNode,
    { x: number; y: number; width: number; height: number }
  >();
  private readonly rectPool: { x: number; y: number; width: number; height: number }[] = [];
  private rectPoolUsed = 0;
  private pendingMoved: readonly UiNode[] | undefined;
  private frameDt = 0;
  private readonly runFrames = (): void => {
    const dt = this.frameDt;
    for (const fn of this.frames) fn(dt);
    for (const timer of this.timers) {
      if (timer.at > this.time) continue;
      this.timers.delete(timer);
      timer.fn();
    }
    this.checkFonts();
    this.checkImages();
  };
  private readonly runPlacers = (): void => {
    for (const fn of this.placers) fn();
  };
  private readonly runAfterLayout = (): void => {
    for (const fn of this.afterLayout) fn();
  };
  private readonly runMovedResize = (): void => {
    const movedList = this.pendingMoved;
    if (!movedList) return;
    for (let i = 0; i < movedList.length; i++) {
      const moved = movedList[i]!;
      markPaint(moved);
      moved.onResize?.(moved.box.width, moved.box.height);
    }
  };

  constructor(
    platform: UiPlatform,
    services: UiServices,
    input: InputRouter,
    options: UiOptions,
    openTextInput: OpenTextInput = (opts, listener) => platform.textInput.open(opts, listener),
  ) {
    this.platform = platform;
    this.openTextInput = openTextInput;
    this.services = services;
    this.text = services.text;
    this.input = input;
    this.wrapFocus = options.wrapFocus ?? false;
    this.focusOnHover = options.focusOnHover ?? false;
    this.focus = new FocusController(this, options.navigation, {
      visibleOnOpen: () => this.input.navigationActive,
      wrap: this.wrapFocus,
      focusOnHover: this.focusOnHover,
    });
    this.fontVersion = services.text.version;
    this.theme = signal(options.theme ?? darkTheme);
    this.resolveKey = options.resolveKey;
    this.resolveIcon = options.resolveIcon;
    this.scaleOption = options.scale ?? 1;
    this.viewportSignal = signal(this.measureViewport());
    this.viewport = this.viewportSignal;
    const built = createRoot((dispose) => {
      provideContext(UiContext, this);
      provideContext(ThemeContext, createThemeScope(this.theme));
      const layer = (name: string) => {
        const node = createNode(name);
        node.sources.style = FULL;
        mountChildren(node, undefined);
        return node;
      };
      const content = layer("Content");
      const overlays = layer("Overlays");
      const root = createNode("Root");
      mountChildren(root, [content, overlays]);
      watch(() => {
        const { sounds } = this.theme();
        for (const token of SOUND_TOKENS) {
          const sound = sounds[token];
          if (sound) services.prepareSound(sound);
        }
      });
      watch(() => {
        this.zoom();
        this.refreshViewport();
      });
      return {
        root,
        content: rootSlot(content),
        overlays: rootSlot(overlays),
        owner: getOwner() as Owner,
        dispose,
      };
    });
    this.root = built.root;
    this.content = built.content;
    this.overlays = built.overlays;
    this.owner = built.owner;
    this.disposeRoot = built.dispose;
    this.onDispose(platform.onResize(() => this.refreshViewport()));
    input.attach(this);
  }

  /** Adds a view above the ones mounted before. Returns a function that removes it. */
  mount(view: () => UiChild, options: MountOptions = {}): () => void {
    const keepClear = options.safeArea !== false;
    return runWithOwner(this.owner, () =>
      createScope((dispose) => {
        const lifetime = { discarded: false };
        provideContext(ViewContext, lifetime);
        onCleanup(() => {
          if (!lifetime.discarded) return;
          this.pointer.discardView(lifetime);
          this.shared.discardView(lifetime);
          this.flushLeaving(lifetime);
        });
        try {
          batch(() => {
            const node = createNode("View");
            watch(() => {
              const { safeArea } = this.viewport();
              // Not padding, which boxes with `position: "absolute"` would ignore.
              node.sources.style = keepClear ? { position: "absolute", ...safeArea } : FULL;
              markStyle(node);
            });
            if (keepClear) onCleanup(this.keepClear(node));
            mountChildren(node, view);
            this.content.items.push(node);
            onCleanup(() => {
              this.content.items = this.content.items.filter((item) => item !== node);
              commit(this.content.parent);
            });
            commit(this.content.parent);
          });
        } catch (error) {
          lifetime.discarded = true;
          dispose();
          throw error;
        }
        if (options.exit !== false) return dispose;
        return () => {
          lifetime.discarded = true;
          dispose();
        };
      }),
    );
  }

  get focusVisible(): boolean {
    return this.focus.visible;
  }

  /** Parallel 1-4P focus manager, created lazily on first access unless attached explicitly. */
  get multiFocus(): MultiFocusManager {
    this.multiFocusManager ??= new MultiFocusManager(this);
    return this.multiFocusManager;
  }

  /** @internal */
  get attachedMultiFocus(): MultiFocusManager | undefined {
    return this.multiFocusManager;
  }

  /** The owning channel of a node, reactive across mounting and scope changes. */
  focusChannelFor(node: UiNode): FocusChannel | undefined {
    let channel = this.focusChannels.get(node);
    if (!channel) {
      channel = signal(this.multiFocusManager?.channelForNode(node));
      this.focusChannels.set(node, channel);
    }
    return channel();
  }

  /** @internal */
  updateFocusChannel(node: UiNode): void {
    this.focusChannels.get(node)?.set(this.multiFocusManager?.channelForNode(node));
  }

  /** @internal */
  updateFocusChannels(root: UiNode): void {
    batch(() => {
      for (const node of walk(root)) this.updateFocusChannel(node);
    });
  }

  /** @internal */
  attachMultiFocus(manager: MultiFocusManager): void {
    if (
      this.multiFocusManager &&
      this.multiFocusManager !== manager &&
      !this.multiFocusManager.disposed
    ) {
      throw new Error(
        "[ui] a MultiFocusManager is already attached to this Ui instance; dispose it first",
      );
    }
    this.multiFocusManager = manager;
  }

  /** @internal */
  detachMultiFocus(manager: MultiFocusManager): void {
    if (this.multiFocusManager === manager) this.multiFocusManager = undefined;
  }

  /** @internal */
  isFocusVisibleFor(node: UiNode): boolean {
    const channelVisible = this.multiFocusManager?.isFocusVisibleFor(node);
    return channelVisible !== undefined ? channelVisible : this.focus.visible;
  }

  /** @internal */
  releaseFocusNode(node: UiNode): void {
    this.focus.release(node);
    this.multiFocusManager?.releaseNode(node);
  }

  /** Something has called `holdKeys`. */
  get keysHeld(): boolean {
    return this.keyHolds > 0;
  }

  /**
   * Keyboard and gamepad are for something else, such as a text field or "press a key to bind": neither menus
   * nor the game react to them until the returned function is called.
   */
  holdKeys(): () => void {
    this.keyHolds++;
    let held = true;
    return () => {
      if (held) this.endedKeyHolds++;
      held = false;
    };
  }

  /** Whether pointer input is currently suspended via `suspendPointer()`. */
  get pointerSuspended(): boolean {
    return this.pointerSuspensions > 0;
  }

  /**
   * Suspends UI pointer input, hit-testing, hover, and active pointer captures until the returned disposer
   * is called. Nestable and idempotent.
   */
  suspendPointer(): () => void {
    this.pointerSuspensions++;
    if (this.pointerSuspensions === 1) this.pointer.suspend();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.pointerSuspensions--;
      if (this.pointerSuspensions === 0) this.pointer.resume();
    };
  }

  focusById(id: string): void {
    const node = this.focus.byId(id);
    if (!node) throw new Error(`[ui] no focusable node has the focusId "${id}"`);
    this.focus.set(node);
  }

  /** @internal Someone pressed it, with whatever device. */
  press(node: UiNode, mayActivate = node.on.canPress?.() !== false): void {
    const { onPress } = node.on;
    if (!onPress || !mayActivate || node.lifetime?.discarded) return;
    const sound = node.pressSound ?? node.theme.current().sounds.press;
    if (sound) this.services.playSound(sound);
    onPress();
  }

  /** @internal Whatever is in it moves aside for what the host draws, until the returned function is called. */
  keepClear(area: UiNode): () => void {
    this.clearance.areas.add(area);
    return () => void this.clearance.areas.delete(area);
  }

  /** @internal */
  focusWhenReady(node: UiNode): void {
    const channel = this.multiFocusManager?.channelForNode(node);
    if (channel) {
      channel.focus.focusWhenReady(node);
      return;
    }
    this.focus.focusWhenReady(node);
  }

  /** Runs `fn` after this much real time. Returns a function that cancels it. */
  after(seconds: number, fn: () => void): () => void {
    const timer: Timer = { at: this.time + seconds, fn };
    this.timers.add(timer);
    return () => void this.timers.delete(timer);
  }

  onFrame(fn: (dt: number) => void): () => void {
    this.frames.add(fn);
    return () => void this.frames.delete(fn);
  }

  /**
   * Registers a named snapshot adapter capturing ephemeral UI state outside ECS (e.g. open panels or tab selections).
   * Automatically unregisters on scope cleanup when called inside a reactive owner.
   */
  registerSnapshotAdapter<T>(key: string, adapter: UiSnapshotAdapter<T>): () => void {
    if (!key) {
      throw new Error("[ui] snapshot adapter key must be a non-empty string");
    }
    if (this.snapshotAdapters.has(key)) {
      throw new Error(`[ui] duplicate snapshot adapter key "${key}"`);
    }
    const stored = adapter as UiSnapshotAdapter;
    this.snapshotAdapters.set(key, stored);
    const unregister = (): void => {
      if (this.snapshotAdapters.get(key) === stored) {
        this.snapshotAdapters.delete(key);
      }
    };
    if (getOwner()) onCleanup(unregister);
    return unregister;
  }

  /**
   * Captures deterministic non-ECS UI state (scroll offsets, focus target/visibility, and registered adapters).
   * Signals derived from ECS (`poll`, `pollStore`, `Follow`, `FloatingNumbers`) stay owned by the World snapshot.
   */
  snapshot(): UiSnapshot {
    return captureUiSnapshot(this, this.snapshotAdapters);
  }

  /**
   * Restores a `UiSnapshot` captured via `snapshot()`. Restores registered adapters first, settles synchronously
   * mounted nodes, and applies scroll and focus state (deferring once to the next layout pass if ECS-derived panels
   * mount on the following `frame()`).
   */
  restore(snapshot: UiSnapshot): void {
    this.timelineGeneration++;
    for (const fn of this.timelineRestores) fn();
    this.cancelPendingSnapshotRestore?.();
    this.cancelPendingSnapshotRestore = undefined;
    if (process.env.NODE_ENV !== "production") this.internalSignalWrites++;
    try {
      restoreUiAdapters(this.snapshotAdapters, snapshot);
      this.settle();
      const done = applyUiScrollAndFocus(this, snapshot, false);
      if (!done) {
        let cancel: (() => void) | undefined;
        cancel = this.onLayout(() => {
          cancel?.();
          this.cancelPendingSnapshotRestore = undefined;
          if (process.env.NODE_ENV !== "production") this.internalSignalWrites++;
          try {
            applyUiScrollAndFocus(this, snapshot, true);
          } finally {
            if (process.env.NODE_ENV !== "production") this.internalSignalWrites--;
          }
        });
        this.cancelPendingSnapshotRestore = cancel;
      }
    } finally {
      if (process.env.NODE_ENV !== "production") this.internalSignalWrites--;
    }
  }

  /**
   * Reconciles retained UI state after an ECS timeline seek/rollback so exiting overlays from the abandoned timeline
   * do not remain stuck in `leaving` when paused (`dt = 0`) and newly restored screen transitions snap to their
   * settled pose on the next frame.
   */
  onTimelineSeek(): void {
    this.timelineGeneration++;
    for (const fn of this.timelineRestores) fn();
    this.shared.clearGone();
    if (process.env.NODE_ENV !== "production") this.internalSignalWrites++;
    try {
      this.flushLeaving();
      this.snapNonLoopingTransitions();
    } finally {
      if (process.env.NODE_ENV !== "production") this.internalSignalWrites--;
    }
    this.snapTransitionsPending = true;
  }

  /** Subscribes to timeline seek/restore invalidation events. */
  onTimelineRestore(fn: () => void): () => void {
    this.timelineRestores.add(fn);
    return () => void this.timelineRestores.delete(fn);
  }

  /** @internal Current timeline + World restore identity token. */
  get timelineId(): string {
    return `${this.timelineGeneration}:${this.services.timelineKey?.() ?? ""}`;
  }

  /** Returns the current UI diagnostic counters (layouts, text measurements, vector rebuilds and CPU geometry bytes, and active offscreen groups). */
  get diagnostics(): UiDiagnostics {
    return {
      layouts: this._diagLayouts,
      textMeasures: this._diagTextMeasures,
      vectorRebuilds: this._diagVectorRebuilds,
      vectorGeometryBytes: this._diagVectorGeometryBytes,
      groupBytes: this._diagGroupBytes,
      groups: this._diagGroups,
    };
  }

  /** Resets cumulative UI diagnostic counters (layouts, textMeasures, vectorRebuilds, vectorGeometryBytes). */
  resetDiagnostics(): void {
    this._diagLayouts = 0;
    this._diagTextMeasures = 0;
    this._diagVectorRebuilds = 0;
    this._diagVectorGeometryBytes = 0;
  }

  /** @internal */
  recordTextMeasure(): void {
    this._diagTextMeasures++;
  }

  /** @internal */
  recordVectorRebuild(geometryBytes: number): void {
    this._diagVectorRebuilds++;
    this._diagVectorGeometryBytes += geometryBytes;
  }

  /** @internal A CanvasGroup has acquired a render target. */
  recordGroup(group: UiGroupDiagnostic): void {
    this._diagGroups = [...this._diagGroups, group];
    this._diagGroupBytes += group.bytes;
  }
  /** @internal */
  resetGroups(): void {
    this._diagGroups = [];
    this._diagGroupBytes = 0;
  }

  /** @internal Called when every box has its place; may change styles, which causes another pass. */
  onLayout(fn: () => void): () => void {
    this.afterLayout.add(fn);
    return () => void this.afterLayout.delete(fn);
  }

  /** @internal Once per frame, when sizes are known: for what follows something and moves without a layout. */
  onPlace(fn: () => void): () => void {
    this.placers.add(fn);
    return () => void this.placers.delete(fn);
  }

  /**
   * Closes `d` on a press outside of it, until the returned function is called. With seats, only a press of the seat
   * that owns `d` or its anchor, or of no seat, closes it.
   */
  dismissable(d: Dismissable): () => void {
    this.dismissables.push(d);
    return () => {
      const at = this.dismissables.indexOf(d);
      if (at >= 0) this.dismissables.splice(at, 1);
    };
  }

  /**
   * @internal A press in the pointer region of `seat` (undefined: of no seat) closes what that seat opened and what
   * no seat opened; what another seat opened stays.
   */
  dismissFor(target: UiNode | undefined, seat: FocusChannel | undefined): boolean {
    let swallow = false;
    for (const d of [...this.dismissables].reverse()) {
      const inside =
        target &&
        (isInside(target, d.node) || (d.anchor !== undefined && isInside(target, d.anchor)));
      // Something opened from inside `d` belongs to it, and a press on `d` closes nothing below it.
      if (inside) break;
      const owner = this.dismissableSeat(d);
      if (seat && owner && owner !== seat) continue;
      d.dismiss();
      swallow ||= d.swallow;
    }
    return swallow;
  }

  private dismissableSeat(d: Dismissable): FocusChannel | undefined {
    const multi = this.multiFocusManager;
    if (!multi) return undefined;
    return multi.channelForNode(d.node) ?? (d.anchor && multi.channelForNode(d.anchor));
  }

  /** @internal The node is gone or disabled: nothing may be held, hovered or focused there. */
  releaseNode(node: UiNode): void {
    this.pointer.release(node);
    this.releaseFocusNode(node);
    this.pendingImages.delete(node);
    if (node.disposed) this.sliding.delete(node);
  }

  /** The node's box on the screen, in UI units. */
  rectOf(node: UiNode): Rect {
    return screenRect(node);
  }

  onDispose(fn: () => void): void {
    this.disposers.push(fn);
  }

  /**
   * Re-measures image nodes whose backing texture dimensions changed after initial load and settles layout
   * without re-running frame callbacks, placers, timers, transitions, focus, pointer or input dispatch.
   */
  refreshImages(nodes: Iterable<UiNode> = this.pendingImages): boolean {
    let changed = false;
    batch(() => {
      for (const node of nodes) {
        const size = node.image && this.services.textureSize(node.image.texture);
        if (!size || !node.image) continue;
        this.pendingImages.delete(node);
        if (node.image.width === size.width && node.image.height === size.height) continue;
        node.image.width = size.width;
        node.image.height = size.height;
        markLayout(node);
        markPaint(node);
        changed = true;
      }
    });
    if (!changed) return false;
    this.settle();
    return true;
  }

  /** Advances everything by real time. The plugin calls it once per frame, before drawing. */
  update(dt: number, pads = this.input.pollShortcuts(this), snapTransitions = false): void {
    if (process.env.NODE_ENV !== "production") this.frameSeq++;
    this.time += dt;
    this.lastPlacements = 0;
    if (
      this.frames.size > 0 ||
      this.timers.size > 0 ||
      this.text.version !== this.fontVersion ||
      this.pendingImages.size > 0
    ) {
      this.frameDt = dt;
      batch(this.runFrames);
    }
    this.settle();
    this.focus.update(dt, pads);
    if (this.focus.scopeCount === 0) this.multiFocusManager?.update(dt, pads);
    else this.multiFocusManager?.settleOnly();
    // Only now, so the gamepad button that ended it does not press anything.
    this.keyHolds -= this.endedKeyHolds;
    this.endedKeyHolds = 0;
    this.pointer.updateHover();
    if (this.placers.size > 0) {
      if (process.env.NODE_ENV !== "production") this.internalSignalWrites++;
      try {
        batch(this.runPlacers);
      } finally {
        if (process.env.NODE_ENV !== "production") this.internalSignalWrites--;
      }
    }
    this.settle();
    this.shared.settle();
    if (process.env.NODE_ENV !== "production") this.internalSignalWrites++;
    try {
      if (this.snapTransitionsPending || snapTransitions) {
        this.snapTransitionsPending = false;
        this.shared.clearGone();
        this.snapNonLoopingTransitions();
        this.flushLeaving();
      }
      this.stepTransitions(dt);
    } finally {
      if (process.env.NODE_ENV !== "production") this.internalSignalWrites--;
    }
    this.shared.update();
    if (this.dirtyStyles.size > 0 || this.dirtyPaints.size > 0 || this.root.cache === undefined) {
      this.settle();
    }
    for (const refresh of this.pathRefreshers) refresh();
    this.input.handOver();
  }

  dispose(): void {
    this.disposing = true;
    this.cancelPendingSnapshotRestore?.();
    this.cancelPendingSnapshotRestore = undefined;
    this.snapshotAdapters.clear();
    this.multiFocusManager?.dispose();
    for (const fn of this.disposers.splice(0)) fn();
    this.disposeRoot();
  }

  private settle(): void {
    const viewport = this.viewport.peek();
    const resized = viewport !== this.laidOutFor;
    this.laidOutFor = viewport;
    if (
      !resized &&
      this.dirtyStyles.size === 0 &&
      this.root.cache !== undefined &&
      this.afterLayout.size === 0 &&
      !this.clearance.hasPushed() &&
      !this.shared.hasPending()
    ) {
      this.flushPaints();
      return;
    }
    if (resized) markLayout(this.root);
    this.clearance.begin(resized);
    const arrived = this.settleArrived;
    arrived.clear();
    for (let pass = 0; ; pass++) {
      this.flushStyles();
      // Before layout callbacks, which may read where nodes are drawn.
      this.flushPaints();
      if (!this.root.cache) this.runLayout(arrived, resized);
      else if (pass > 0) break;
      if (this.afterLayout.size > 0) batch(this.runAfterLayout);
      if (this.dirtyStyles.size === 0 && this.root.cache) break;
      if (pass === MAX_PASSES) {
        arrived.clear();
        throw new Error("[ui] the layout does not settle: a size callback keeps changing the size");
      }
    }
    // Only now, so that they do not slide to the first place they ever rest at.
    for (const node of arrived) if (!node.disposed) this.sliding.add(node);
    arrived.clear();
    // Values written by size and layout callbacks after the last style pass.
    this.flushPaints();
  }

  /** Draws bound paint-only props of nodes in the tree; others take them in when they are restyled. */
  private flushPaints(): void {
    // Taken off the queue first, so a value that fails to draw fails once, like a failing restyle.
    for (const node of this.dirtyPaints) {
      this.dirtyPaints.delete(node);
      if (!node.disposed && this.styleDepth(node) !== undefined) restylePaint(node);
      else node.pendingPaint?.clear();
    }
  }

  /** Undefined outside of the tree and on the way out; `commit` marks the node again when it comes back. */
  private styleDepth(node: UiNode): number | undefined {
    let d = 0;
    let top = node;
    for (; top.parent; top = top.parent) {
      if (this.leaving.has(top)) return undefined;
      d++;
    }
    return top === this.root ? d : undefined;
  }

  private flushStyles(): void {
    const scratch = this.styleScratch;
    while (this.dirtyStyles.size > 0) {
      let count = 0;
      for (const node of this.dirtyStyles) {
        const d = this.styleDepth(node);
        if (d === undefined) {
          node.styleDirty = false;
        } else {
          if (count < scratch.length) {
            const entry = scratch[count]!;
            entry.node = node;
            entry.depth = d;
          } else {
            scratch.push({ node, depth: d });
          }
          count++;
        }
      }
      this.dirtyStyles.clear();
      // Insertion sort over active slice [0, count) avoids array slicing or shrinking churn.
      for (let i = 1; i < count; i++) {
        const item = scratch[i]!;
        let j = i - 1;
        while (j >= 0 && scratch[j]!.depth > item.depth) {
          scratch[j + 1] = scratch[j]!;
          j--;
        }
        scratch[j + 1] = item;
      }
      for (let i = 0; i < count; i++) {
        const entry = scratch[i]!;
        const node = entry.node!;
        entry.node = undefined;
        if (!node.styleDirty) continue;
        node.styleDirty = false;
        if (!node.disposed) restyle(node);
      }
    }
  }

  private runLayout(arrived: Set<UiNode>, resized: boolean): void {
    const { width, height } = this.viewport.peek();
    const before = this.layoutBeforeScratch;
    before.clear();
    this.rectPoolUsed = 0;
    // When the window is resized everything moves; nothing should trail behind.
    if (!resized && this.sliding.size > 0) {
      for (const node of this.sliding) {
        const idx = this.rectPoolUsed++;
        let r: { x: number; y: number; width: number; height: number };
        if (idx < this.rectPool.length) {
          r = this.rectPool[idx]!;
        } else {
          r = { x: 0, y: 0, width: 0, height: 0 };
          this.rectPool.push(r);
        }
        const b = node.box;
        r.x = b.x;
        r.y = b.y;
        r.width = b.width;
        r.height = b.height;
        before.set(node, r);
      }
    }
    const report = layoutTree(this.root, width, height);
    this.lastPlacements += report.placements;
    this._diagLayouts += report.placements;
    if (report.moved.length > 0) {
      this.pendingMoved = report.moved as readonly UiNode[];
      batch(this.runMovedResize);
      this.pendingMoved = undefined;
    }
    for (const [node, from] of before) this.slide(node, from);
    before.clear();
    for (let i = 0; i < report.moved.length; i++) {
      const node = report.moved[i] as UiNode;
      if (node.motion.layout) arrived.add(node);
    }
    if (resized || report.moved.length > 0) this.clearance.check();
  }

  private slide(node: UiNode, from: Rect): void {
    if (node.disposed || !node.motion.layout) {
      this.sliding.delete(node);
      return;
    }
    const { box, paint } = node;
    if (
      box.x === from.x &&
      box.y === from.y &&
      box.width === from.width &&
      box.height === from.height
    ) {
      return;
    }
    const { motion } = node;
    const move = (key: "dx" | "dy" | "dw" | "dh", distance: number) => {
      const velocity = velocityOf(node, key);
      send(node, key, 0, motion, { from: distance + paint[key], velocity });
    };
    move("dx", from.x - box.x);
    move("dy", from.y - box.y);
    move("dw", from.width - box.width);
    move("dh", from.height - box.height);
  }

  private stepTransitions(dt: number): void {
    const rawScale = this.timeScale.peek();
    const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 0;
    const motionDt = Number.isFinite(dt) && dt > 0 && scale > 0 ? dt * scale : 0;
    if (this.animating.size > 0) {
      let hasSkipped = false;
      for (const node of this.animating) {
        const gone = node.disposed && !isInside(node, this.root);
        if (gone) {
          const { tracks } = node;
          for (let i = tracks.length - 1; i >= 0; i--) {
            removeTrack(node, tracks[i]!, false, false, false);
          }
          this.animating.delete(node);
          continue;
        }
        const { tracks } = node;
        for (let i = 0; i < tracks.length; i++) {
          const track = tracks[i]!;
          if (track.skipStepOnce) {
            hasSkipped = true;
            if (!track.paused) track.handle.pause();
            continue;
          }
          if (track.paused || track.speed === 0 || motionDt === 0) continue;
          const delta = motionDt * track.speed;
          if (!track.isSpring && track.reversed) {
            track.poolTime = Math.max(0, track.poolTime - delta);
          } else {
            track.poolTime += delta;
          }
        }
      }
      if (motionDt > 0) this.motionPool.step(motionDt);
      for (const node of this.animating) {
        const { tracks } = node;
        for (let i = tracks.length - 1; i >= 0; i--) {
          const track = tracks[i]!;
          if (hasSkipped && track.skipStepOnce) {
            track.skipStepOnce = false;
            if (!track.paused) track.handle.resume();
          }
          if (!track.handle.isActive()) completeTrackFromPool(node, i, track);
        }
        if (tracks.length === 0) this.animating.delete(node);
      }
    } else if (motionDt > 0 && this.motionPool.activeCount > 0) {
      this.motionPool.step(motionDt);
    }
    if (this.leaving.size > 0) {
      for (const [node, parts] of this.leaving) {
        if (parts.some(isMoving)) continue;
        this.leaving.delete(node);
        for (const n of walk(node)) if (n.disposed) n.vector = undefined;
        const { parent } = node;
        node.parent = null;
        if (!parent) continue;
        parent.painted = parent.painted.filter((n) => n !== node);
        markPaint(parent);
      }
    }
  }

  private flushLeaving(lifetime?: ViewLifetime): void {
    if (this.leaving.size === 0) return;
    for (const node of this.leaving.keys()) {
      if (lifetime && node.lifetime !== lifetime) continue;
      this.leaving.delete(node);
      const { parent } = node;
      detach(node);
      if (!parent) continue;
      parent.painted = parent.painted.filter((n) => n !== node);
      markPaint(parent);
    }
  }

  private snapNonLoopingTransitions(): void {
    if (this.animating.size === 0) return;
    for (const node of this.animating) {
      const gone = node.disposed && !isInside(node, this.root);
      const { tracks } = node;
      for (let i = tracks.length - 1; i >= 0; i--) {
        const track = tracks[i]!;
        if (!gone && track.motion.loop) continue;
        removeTrack(node, track, !gone, false, !gone);
      }
      if (tracks.length === 0) this.animating.delete(node);
    }
  }

  private checkFonts(): void {
    if (this.text.version === this.fontVersion) return;
    this.fontVersion = this.text.version;
    for (const node of walk(this.root)) {
      if (!node.text) continue;
      markLayout(node);
      markPaint(node);
    }
  }

  private checkImages(): void {
    for (const node of this.pendingImages) {
      const size = node.image && this.services.textureSize(node.image.texture);
      if (!size || !node.image) continue;
      this.pendingImages.delete(node);
      node.image.width = size.width;
      node.image.height = size.height;
      markLayout(node);
      markPaint(node);
    }
  }

  /**
   * Edit mode only: lays the interface out for this screen instead of the canvas, so the editor can show it in the
   * frame of the game's camera at the size the game runs at. `undefined` goes back to the canvas.
   */
  setScreen(screen: Viewport | undefined): void {
    this.screen = screen;
    this.refreshViewport();
  }

  private measureViewport(): UiViewport {
    const v = this.screen ?? this.platform.getViewport();
    const base = typeof this.scaleOption === "function" ? this.scaleOption(v) : this.scaleOption;
    const scale = base * this.zoom.peek();
    if (!(scale > 0)) throw new Error(`[ui] the scale must be > 0, got ${scale}`);
    const isPhone = Math.min(v.width, v.height) < PHONE_BELOW;
    return {
      width: v.width / scale,
      height: v.height / scale,
      scale,
      touchTarget: isPhone ? TOUCH_TARGET / scale : 0,
      safeArea: {
        top: v.safeArea.top / scale,
        right: v.safeArea.right / scale,
        bottom: v.safeArea.bottom / scale,
        left: v.safeArea.left / scale,
      },
      occluded: v.occluded.map((r) => ({
        x: r.x / scale,
        y: r.y / scale,
        width: r.width / scale,
        height: r.height / scale,
      })),
    };
  }

  private refreshViewport(): void {
    this.viewportSignal.set(this.measureViewport());
  }

  /** Returns an immutable inspection snapshot of the retained UI tree. */
  inspect(): InspectedNode {
    return inspect(this.root);
  }

  /** Frontmost reactive node at a canvas CSS pixel position, matching pointer targeting. */
  hitTest(screenX: number, screenY: number): UiNode | undefined {
    if (this.pointerSuspensions > 0) return undefined;
    if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) return undefined;
    const { scale } = this.viewport.peek();
    if (!(Number.isFinite(scale) && scale > 0)) {
      throw new RangeError(`[ui] viewport scale must be a finite positive number, got ${scale}`);
    }
    const x = screenX / scale;
    const y = screenY / scale;
    const multi = this.multiFocusManager;
    const allowsSubtree = multi
      ? (node: UiNode) => multi.allowsRegionOnSubtree(node, x, y)
      : undefined;
    return hitTest(this.root, x, y, reacts, allowsSubtree);
  }

  /**
   * Scrolls whatever is under a position, e.g. for a mouse wheel. Returns whether that is the interface's business:
   * also over a list that is at its end, and over anything with `hit: "block"`.
   */
  scrollAt(x: number, y: number, dx: number, dy: number): boolean {
    if (this.pointerSuspensions > 0) return false;
    const multi = this.multiFocusManager;
    const allowsSubtree = multi ? (n: UiNode) => multi.allowsRegionOnSubtree(n, x, y) : undefined;
    const target = hitTest(
      this.root,
      x,
      y,
      (n) => n.scroller !== undefined || reacts(n),
      allowsSubtree,
    );
    if (target && multi?.blocksBasePointer(target)) return true;
    let ours = false;
    const scope = target && multi?.pointerBoundary(target);
    for (let n: UiNode | null = target ?? null; n; n = n.parent) {
      if (n.scroller?.by(dx, dy)) return true;
      ours ||= n.scroller !== undefined || n.hit === "block";
      if (n === scope) break;
    }
    return ours;
  }
}

export { UiApi };
