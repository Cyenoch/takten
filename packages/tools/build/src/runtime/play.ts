import { Assets } from "@takten/assets";
import { OfflineAudio, OfflineMix } from "@takten/audio-webaudio";
import { configureLogging } from "@takten/log";
import { savesPlugin } from "@takten/save";
import { rectContains, type Rect } from "@takten/math";
import {
  createSandboxFileStore,
  Platform,
  wrapPlatformWithSandbox,
  type PlatformApi,
  type PlatformHttpSend,
  type PointerInputEvent,
} from "@takten/platform";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import {
  Render,
  settleSpatialLighting,
  type RenderApi,
  type RenderFrameDiagnostic,
  type SpatialLightingRequest,
  type SpatialPick,
  type View3D,
} from "@takten/render";
import { presentationRevision, currentScene, type SceneLaunch } from "@takten/scene/runtime";
import { Context, Effect, FiberSet, Layer, Schema, type Scope } from "effect";

import {
  capturedCameras,
  displayedCameras,
  markerSamples,
  type DisplayedFrame,
} from "./capturedCameras";
import type { GameModule, StartOptions } from "./createGameApp";
import { openRun, type InjectedInputBlock } from "./gameRun";
import { exposeDeviceCapture, deviceStart } from "./deviceCapture";
import { Debug } from "@takten/debug";
import type { ReproObservation } from "@takten/report";
import { inspectPhysics3d } from "./inspectPhysics3d";
import { motionLayers } from "./inspectModelLayers";
import {
  navigationPage,
  type NavigationInspectionQuery,
  type MotionLayersQuery,
  type PhysicsInspectionQuery,
} from "./inspectionQuery";
import { loadFiles } from "./loadFiles";
import { moviePlayback, type MovieSound, type MovieTiming } from "./movie";
import { createReproServices } from "./reproServices";
import { settlePicture } from "./settlePicture";
import { seeEntities, spatialId, type EntityQuery, type SeenEntity } from "./seeEntities";
import type { RunHashes } from "./runHashes";

const point = { x: Schema.Finite, y: Schema.Finite };
const pointerEvent = Schema.Struct({
  type: Schema.Literals(["move", "down", "up", "click"]),
  ...point,
  pointerType: Schema.optional(Schema.Literals(["mouse", "touch", "pen"])),
  buttons: Schema.optional(Schema.Int),
  id: Schema.optional(Schema.Int),
});
export type PointerPlayEvent = typeof pointerEvent.Type;

const keyEvent = Schema.Struct({
  type: Schema.Literals(["keydown", "keyup"]),
  code: Schema.String,
  key: Schema.optional(Schema.String),
});
export type KeyPlayEvent = typeof keyEvent.Type;

const controls = Schema.Record(Schema.String, Schema.Boolean);
const validControls = Schema.is(
  Schema.Struct({
    actions: controls,
    keys: controls,
    keyEvents: Schema.Array(keyEvent),
    pointer: Schema.Array(pointerEvent),
    tap: Schema.optional(Schema.Struct(point)),
  }),
);

export interface UiClickTarget {
  readonly focusId?: string | undefined;
  readonly label?: string | undefined;
  readonly pointerType?: "mouse" | "touch" | "pen" | undefined;
}

export interface PlayInput {
  /** Action of the game, with the direction if it has any, to whether it is held from now on. */
  readonly actions?: Readonly<Record<string, boolean>> | undefined;
  /** `KeyboardEvent.code` to whether it is down from now on. */
  readonly keys?: Readonly<Record<string, boolean>> | undefined;
  /** Explicit keyboard events, optionally carrying `KeyboardEvent.key`. */
  readonly keyEvents?: readonly KeyPlayEvent[] | undefined;
  /** Pointer events in picture pixels, including the space occupied by letterboxing. */
  readonly pointer?: readonly PointerPlayEvent[] | undefined;
  /** Touches the picture at (x, y) for one frame. A tap on a black bar is ignored. */
  readonly tap?: { readonly x: number; readonly y: number } | undefined;
  /** Validated per-seat action blocks injected into the first frame's recorded capture boundary. */
  readonly inputBlocks?: readonly InjectedInputBlock[] | undefined;
}

export interface LogLine {
  readonly step: number;
  readonly level: string;
  readonly text: string;
}

export interface PlayState {
  readonly presentationRevision?: string;
  readonly step: number;
  readonly scene: string | null;
  readonly launch?: SceneLaunch;
  readonly hash: string;
  /** What was written since the last answer, oldest first. */
  readonly log: readonly LogLine[];
  /** Lines of it that were dropped because there were too many. */
  readonly dropped?: number;
}

type PictureSize = Pick<Rect, "width" | "height">;

interface InspectedUiNodeLike {
  readonly rect: Rect;
  readonly label?: string | undefined;
  readonly disabled?: true | undefined;
  readonly children: readonly InspectedUiNodeLike[];
}

interface UiApiShape {
  readonly inspect?: () => InspectedUiNodeLike;
  readonly focusById?: (id: string) => void;
  readonly focus?: { readonly byId?: (id: string) => unknown };
  readonly rectOf?: (node: unknown) => Rect;
  readonly viewport?: { readonly peek: () => { readonly scale: number } };
}

const UiApiService = Context.Service<UiApiShape>("@takten/ui/UiApi");

interface InspectionBoundary {
  step: number;
  hash: number;
  restoreCount: number;
  world: string;
}

/** What the tools call in the page, by name. */
export interface PlayCalls {
  motionLayers(
    query: MotionLayersQuery,
    offset: number,
    limit: number,
  ): ReturnType<typeof motionLayers> & InspectionBoundary;
  navigation3d(
    query: NavigationInspectionQuery,
    offset: number,
    limit: number,
  ): ReturnType<typeof navigationPage> & InspectionBoundary;
  physics3d(
    query: PhysicsInspectionQuery,
    offset: number,
    limit: number,
  ): ReturnType<typeof inspectPhysics3d> & InspectionBoundary;
  frames(input: PlayInput, frames: number, picture?: PictureSize): Promise<PlayState>;
  movieStep(step: number): Promise<PlayState>;
  movieSound(): Promise<MovieSound>;
  moviePcm(offset: number): string;
  goTo(step: number): PlayState;
  entities(query: EntityQuery): {
    total: number;
    entities: readonly SeenEntity[];
    defaultCamera?: string;
    spatialCameras?: readonly {
      id: string;
      view: Pick<View3D, "pose" | "projection" | "viewport" | "layerMask">;
    }[];
  };
  /** Returns the live retained UI inspection tree, or `null` when the game has no `@takten/ui`. */
  uiTree(): unknown | null;
  pick(
    camera: string,
    x: number,
    y: number,
  ): Promise<
    | Exclude<SpatialPick, { kind: "hit" }>
    | {
        readonly kind: "hit";
        readonly world: "game" | "presentation";
        readonly id: string;
        readonly entity: number;
      }
  >;
  /** Focuses a UI node by `focusId` and optionally runs frames. */
  uiFocus(focusId: string, frames: number): Promise<PlayState>;
  /** Clicks a UI node by `focusId` or `label` and runs frames. */
  uiClick(target: UiClickTarget, frames: number): Promise<PlayState>;
  /** Draws the state as it is now. */
  show(
    picture: PictureSize,
    markers?: { camera: string; ids: readonly string[] },
  ): Promise<
    DisplayedFrame & {
      readonly canvas?: { png: string; rect: Rect };
      readonly samples?: ReturnType<typeof markerSamples>;
    }
  >;
  measure(
    advance: boolean,
    lighting?: SpatialLightingRequest,
  ): Promise<
    PlayState & {
      readonly cameras: DisplayedFrame["cameras"];
      readonly backend: RenderFrameDiagnostic["backend"];
      readonly deviceGeneration: number;
      readonly pending: boolean;
      readonly diagnostic: RenderFrameDiagnostic;
    }
  >;
}

/** JSON, because an error would arrive without its stack. */
export type PlayAnswer = { readonly value: unknown } | { readonly error: string };

const MAX_LINES = 100;
const LEVELS = ["debug", "log", "info", "warn", "error"] as const;

/** Everything that reaches the console: the game's own lines, and the log of the engine. */
function captureConsole(step: () => number): () => Pick<PlayState, "log" | "dropped"> {
  let lines: LogLine[] = [];
  let dropped = 0;
  const write = (level: string, text: string) => {
    lines.push({ step: step(), level, text });
    if (lines.length <= MAX_LINES) return;
    lines.shift();
    dropped++;
  };
  for (const level of LEVELS) {
    console[level] = (...args: unknown[]) => write(level, args.map(describe).join(" "));
  }
  addEventListener("error", (event) => {
    const { error, message } = event as ErrorEvent;
    write("error", describe(error ?? message));
  });
  addEventListener("unhandledrejection", (event) =>
    write("error", describe((event as PromiseRejectionEvent).reason)),
  );
  return () => {
    const taken = { log: lines, ...(dropped > 0 ? { dropped } : {}) };
    lines = [];
    dropped = 0;
    return taken;
  };
}

function describe(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) {
    const { message, stack = "" } = value;
    // Only Chrome repeats the message in the stack.
    return stack.includes(message) ? stack : `${String(value)}\n${stack}`;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    // A cycle or a BigInt. The line is written all the same, with less in it.
    return String(value);
  }
}

/** The browser has put a frame on the screen when the second callback runs. */
async function onScreen(): Promise<void> {
  for (let i = 0; i < 2; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
}

/** Runs the game in a page that the tools control, with its real renderer, but with their input and clock. */
export const play = Effect.fn("Dev.play")(function* (
  game: GameModule,
  start: StartOptions,
  hashes: RunHashes,
  seed: number | undefined,
  timing?: MovieTiming,
  debugPage?: string,
): Effect.fn.Return<void, unknown, Scope.Scope | Platform> {
  const web = yield* Platform;
  const runEffect = yield* FiberSet.makeRuntimePromise();
  let run: { readonly stepIndex: number } | undefined;
  const takeLog = captureConsole(() => run?.stepIndex ?? 0);
  configureLogging({ level: "info" });
  const headlessCtx = yield* Layer.build(headlessPlatform());
  const { input, clock } = Context.get(headlessCtx, Headless);
  const mix = timing && new OfflineMix(timing.stepRate, timing.samples);
  const base = mix
    ? wrapPlatformWithSandbox(web, {
        ...createReproServices(undefined, () => run?.stepIndex ?? 0),
        fileStore: createSandboxFileStore(),
      }).platform
    : web;
  const page = debugPage && !mix ? new URL(debugPage) : undefined;
  const observations: ReproObservation[] = [];
  // Offline dev returns a fixed response for absent routes. Never export headers or application responses.
  const observe: PlatformHttpSend = (request) => {
    const step = run?.stepIndex ?? 0;
    const path = new URL(request.url, page);
    return base.httpSend(request).pipe(
      Effect.tap((response) =>
        Effect.sync(() => {
          if (
            observations.length < 64 &&
            path.origin === page?.origin &&
            !path.search &&
            path.pathname.length <= 128 &&
            response.statusCode === 404 &&
            response.data === "Not found: " + path.pathname
          ) {
            observations.push({
              step,
              path: path.pathname,
              method: request.method ?? "GET",
              statusCode: 404,
              data: response.data,
            });
          }
        }),
      ),
    );
  };
  const platform = Object.assign(Object.create(base) as PlatformApi, {
    // Play owns event delivery and the clock. The live host owns canvas geometry.
    input: Object.assign(Object.create(input) as typeof input, {
      getViewport: () => base.getViewport(),
    }),
    clock,
    ...(page && { httpSend: observe }),
  });
  const open = openRun(game, platform, page ? deviceStart(start, web) : start, hashes, {
    ...(seed !== undefined && { seed }),
    ...(mix && { defaultPlugins: [savesPlugin({ sandbox: true })], record: false }),
  });
  const opened = yield* mix ? Effect.provideService(open, OfflineAudio, mix) : open;
  run = opened;
  const { app } = opened;
  if (page && app.tryGet(Debug)) {
    const now = () => web.clock.now();
    app.setProfiler(now);
    yield* exposeDeviceCapture(
      {
        app,
        launch: opened.launch,
        revision: hashes.revision,
        ...(hashes.spriteGenerations && { spriteGenerations: hashes.spriteGenerations }),
        host: "web",
        now,
        recording: () => opened.recordedInputs(),
        observations,
      },
      web,
    );
  }
  const movie =
    timing &&
    mix &&
    moviePlayback(opened, timing, mix, () => runEffect(app.get(Assets).whenLoaded()));
  const requireMovie = () => {
    if (!movie) throw new Error("[run] open a movie capture first");
    return movie;
  };
  // Each page run owns one App and World, even when another run reuses the same handle.
  let worldId: string | undefined;
  const boundary = (): InspectionBoundary => ({
    step: app.stepIndex,
    hash: app.world.stateHash(),
    restoreCount: app.world.restoreCount,
    world: (worldId ??= crypto.randomUUID()),
  });

  const displayed = (render: RenderApi | undefined): DisplayedFrame => ({
    step: app.stepIndex,
    hash: opened.stateHash.toString(16).padStart(8, "0"),
    presentationRevision: presentationRevision(app),
    cameras: render ? capturedCameras(render, app.world) : [],
  });

  const state = (): PlayState => ({
    step: app.stepIndex,
    scene: currentScene(app.world).file,
    presentationRevision: presentationRevision(app),
    launch: opened.launch,
    hash: opened.stateHash.toString(16).padStart(8, "0"),
    ...takeLog(),
  });
  // Use the same pixel boundaries for input and the renderer PNG, even in an enlarged Chrome WebView.
  const pictureCanvas = (picture: PictureSize): Rect => {
    const rect = web.getCanvas().getBoundingClientRect();
    const scaleX = picture.width / window.innerWidth;
    const scaleY = picture.height / window.innerHeight;
    return {
      x: Math.round(rect.left * scaleX),
      y: Math.round(rect.top * scaleY),
      width: Math.max(1, Math.round(rect.width * scaleX)),
      height: Math.max(1, Math.round(rect.height * scaleY)),
    };
  };
  const capturedPointers = new Set<number>();
  const settleUiLayout = () => {
    app.setStepper(() => ({ steps: 0, alpha: 1 }));
    try {
      app.frame(0);
    } finally {
      app.setStepper(undefined);
    }
  };
  const findUiByLabel = (
    node: InspectedUiNodeLike,
    label: string,
  ): InspectedUiNodeLike | undefined => {
    if (node.label === label) return node;
    for (const child of node.children) {
      const found = findUiByLabel(child, label);
      if (found) return found;
    }
    return undefined;
  };
  const requireUi = (action: string): UiApiShape => {
    const ui = app.tryGet(UiApiService);
    if (!ui) throw new Error(`[run] cannot ${action}: the game does not use @takten/ui`);
    return ui;
  };
  const stepFrames = (frames: number, afterFirstFrame?: () => void) => {
    if (frames <= 0) {
      afterFirstFrame?.();
      return;
    }
    for (let i = 0; i < frames; i++) {
      opened.frame();
      if (i === 0) afterFirstFrame?.();
    }
  };
  const calls: PlayCalls = {
    async frames(
      { actions = {}, keys = {}, keyEvents = [], pointer = [], tap, inputBlocks },
      frames,
      picture,
    ) {
      if (!Number.isInteger(frames) || frames < 0 || frames > 3600)
        throw new RangeError("[run] frames must be an integer from 0 to 3600");
      if (!validControls({ actions, keys, keyEvents, pointer, tap }))
        throw new Error("[run] invalid keyboard or pointer input");
      opened.withInputBlocks(inputBlocks ?? [], () => {
        opened.holdActions(actions);
        for (const [code, down] of Object.entries(keys)) {
          input.emit({ type: down ? "keydown" : "keyup", code });
        }
        for (const event of keyEvents) {
          input.emit(
            event.key !== undefined
              ? { type: event.type, code: event.code, key: event.key }
              : { type: event.type, code: event.code },
          );
        }
        const releaseClicks: PointerInputEvent[] = [];
        const events: readonly PointerPlayEvent[] = tap
          ? [...pointer, { type: "click", pointerType: "touch", x: tap.x, y: tap.y }]
          : pointer;
        if (events.length && app.tryGet(UiApiService)) settleUiLayout();
        // uiClick already supplies canvas coordinates. External input uses the captured picture.
        const area = picture && events.length ? pictureCanvas(picture) : undefined;
        const viewport = web.getViewport();
        for (const event of events) {
          const id = event.id ?? 1;
          const pointerType = event.pointerType ?? "mouse";
          const inside = !area || rectContains(area, event.x, event.y);
          const point = {
            id,
            pointerType,
            x: area ? ((event.x - area.x) * viewport.width) / area.width : event.x,
            y: area ? ((event.y - area.y) * viewport.height) / area.height : event.y,
          };
          // A drag started on the canvas keeps its moves and release outside the canvas.
          if (event.type === "move") {
            const hover = inside && !event.buttons && pointerType !== "touch";
            if (!hover && !capturedPointers.has(id)) continue;
            input.emit({ type: "pointermove", ...point, buttons: event.buttons ?? 0 });
          } else if (event.type === "up") {
            if (!capturedPointers.has(id)) continue;
            if (!event.buttons) capturedPointers.delete(id);
            input.emit({ type: "pointerup", ...point, buttons: event.buttons ?? 0 });
          } else if (inside) {
            if (event.type === "click") {
              if (pointerType === "mouse")
                input.emit({ type: "pointermove", ...point, buttons: 0 });
              releaseClicks.push({ type: "pointerup", ...point, buttons: 0 });
            } else {
              capturedPointers.add(id);
            }
            input.emit({ type: "pointerdown", ...point, buttons: event.buttons ?? 1 });
          }
        }
        stepFrames(frames, () => {
          for (const event of releaseClicks) input.emit(event);
        });
      });
      // What fails is in the log, and the game goes on without it like for a player.
      await runEffect(loadFiles(app));
      return state();
    },
    async movieStep(step) {
      await requireMovie().advance(step);
      return state();
    },
    movieSound: () => requireMovie().finish(),
    moviePcm: (offset) => requireMovie().pcm(offset),
    goTo(step) {
      opened.goTo(step);
      return state();
    },
    motionLayers(query, offset, limit) {
      return {
        ...motionLayers(app, start.modelLayers, query, offset, limit),
        ...boundary(),
      };
    },
    navigation3d(query, offset, limit) {
      return {
        ...navigationPage(app, start, query, offset, limit),
        ...boundary(),
      };
    },
    physics3d(query, offset, limit) {
      return {
        ...inspectPhysics3d(app, query, offset, limit),
        ...boundary(),
      };
    },
    entities(query) {
      const render = query.spatial ? app.tryGet(Render) : undefined;
      // A newly opened run has loaded its files but has not drawn the initial state.
      if (
        app.stepIndex === 0 &&
        render?.spatial.kind === "rendered" &&
        !render.displayedViews.some((view) => view.kind === "3d") &&
        !render.targetViews.length
      ) {
        settleUiLayout();
      }
      const result = seeEntities(app, query);
      if (!render) return result;
      const first = render.displayedViews[0];
      const spatialCameras = displayedCameras(render).flatMap(({ view }) => {
        if (view.kind !== "3d") return [];
        const { camera, cameraWorld, pose, projection, viewport, layerMask } = view;
        return [
          {
            id: spatialId(app, cameraWorld ?? app.world, camera),
            view: { pose, projection, viewport, layerMask },
          },
        ];
      });
      return {
        ...result,
        spatialCameras,
        ...(first?.camera &&
          first.kind === "3d" && {
            defaultCamera: spatialId(app, first.cameraWorld ?? app.world, first.camera),
          }),
      };
    },
    async pick(camera, x, y) {
      const render = app.get(Render);
      if (render.spatial.kind !== "rendered") {
        return { kind: "unavailable", reason: "no spatial renderer" };
      }
      const view = displayedCameras(render).find(
        ({ view }) =>
          view.kind === "3d" &&
          spatialId(app, view.cameraWorld ?? app.world, view.camera) === camera,
      )?.view;
      if (view?.kind !== "3d")
        return { kind: "unavailable", reason: `no displayed view for ${camera}` };
      const result = await render.spatial.pick(view, x, y);
      if (result.kind !== "hit") return result;
      return {
        kind: "hit",
        entity: result.entity,
        id: spatialId(app, result.world, result.entity),
        world: result.world === app.world ? "game" : "presentation",
      };
    },
    uiTree() {
      const ui = app.tryGet(UiApiService);
      if (!ui || typeof ui.inspect !== "function") return null;
      settleUiLayout();
      return ui.inspect();
    },
    async uiFocus(focusId, frames) {
      const ui = requireUi(`focus UI element "${focusId}"`);
      if (typeof ui.focusById !== "function") {
        throw new Error(`[run] cannot focus UI element "${focusId}": UiApi lacks focusById`);
      }
      settleUiLayout();
      ui.focusById(focusId);
      stepFrames(frames);
      await runEffect(loadFiles(app));
      return state();
    },
    async uiClick(target, frames) {
      const targetName =
        target.focusId !== undefined
          ? `focusId "${target.focusId}"`
          : target.label !== undefined
            ? `label "${target.label}"`
            : "target";
      const ui = requireUi(`click UI element (${targetName})`);
      settleUiLayout();
      const scale = ui.viewport?.peek().scale ?? 1;
      let rect: Rect;
      let labelForError: string;
      if (target.focusId !== undefined) {
        labelForError = `focusId "${target.focusId}"`;
        const node = ui.focus?.byId?.(target.focusId);
        if (!node || typeof ui.rectOf !== "function") {
          throw new Error(`[run] no focusable UI element has ${labelForError}`);
        }
        rect = ui.rectOf(node);
      } else if (target.label !== undefined) {
        labelForError = `label "${target.label}"`;
        if (typeof ui.inspect !== "function") {
          throw new Error(
            `[run] cannot look up UI element by ${labelForError}: UiApi lacks inspect`,
          );
        }
        const found = findUiByLabel(ui.inspect(), target.label);
        if (!found) {
          throw new Error(`[run] no UI element has ${labelForError}`);
        }
        if (found.disabled) {
          throw new Error(`[run] UI element with ${labelForError} is disabled`);
        }
        rect = found.rect;
      } else {
        throw new Error("[run] uiClick requires either focusId or label");
      }
      if (!(rect.width > 0 && rect.height > 0)) {
        throw new Error(`[run] UI element with ${labelForError} has empty layout bounds`);
      }
      const pointerType = target.pointerType ?? "mouse";
      const x = (rect.x + rect.width / 2) * scale;
      const y = (rect.y + rect.height / 2) * scale;
      return calls.frames({ pointer: [{ type: "click", x, y, pointerType }] }, frames);
    },
    async measure(advance, lighting) {
      const render = app.get(Render);
      await runEffect(loadFiles(app));
      const capture = render.requestFrameDiagnostic(undefined, lighting);
      try {
        if (advance) opened.frame();
        else settleUiLayout();
        const diagnostic = capture.consume();
        if (!diagnostic) {
          throw new Error(`[run] diagnostic unavailable at step ${app.stepIndex}`);
        }
        // Report the work submitted by this frame, including incremental glyph uploads.
        const frame = {
          ...state(),
          cameras: capturedCameras(render, app.world),
          backend: render.diagnosticBackend,
          deviceGeneration: render.deviceGeneration,
          pending: render.pending,
          diagnostic,
        };
        if (lighting?.pixel && !diagnostic.captureError && !diagnostic.pixelError)
          await settleSpatialLighting(diagnostic);
        if (!diagnostic.captureError && diagnostic.gpuUnavailable === "pending") {
          // The driver can finish after draw submission. Await this report without advancing play.
          await runEffect(
            Effect.callback<void>((resume) => {
              if (diagnostic.gpuUnavailable !== "pending") return resume(Effect.void);
              const stop = render.onGpuTiming(() => {
                if (diagnostic.gpuUnavailable === "pending") return;
                stop();
                resume(Effect.void);
              });
              return Effect.sync(stop);
            }).pipe(Effect.timeoutOption("1 second")),
          );
        }
        // Another observer may still own the query after this bridge's deadline.
        if (diagnostic.gpuUnavailable === "pending")
          return { ...frame, diagnostic: { ...diagnostic, gpuUnavailable: "expired" } };
        return frame;
      } finally {
        capture.cancel();
      }
    },
    async show(picture, markers) {
      const render = app.tryGet(Render);
      if (!movie)
        await settlePicture(app, document.fonts, () => runEffect(loadFiles(app)), settleUiLayout);
      const rect = pictureCanvas(picture);
      const frame = {
        ...displayed(render),
        ...(markers &&
          render && {
            samples: markerSamples(render, app.world, rect, markers.camera, markers.ids),
          }),
      };
      if (render?.spatial.kind === "rendered") {
        // The renderer owns the displayed model generation and can reject a lost device.
        const png = await runEffect(render.screenshot());
        return { ...frame, canvas: { png, rect } };
      }
      await onScreen();
      return frame;
    },
  };
  const call = async (name: keyof PlayCalls, args: readonly unknown[]): Promise<string> => {
    let answer: PlayAnswer;
    try {
      const method = calls[name] as (...args: readonly unknown[]) => unknown;
      answer = { value: await method(...args) };
    } catch (error) {
      // Our own refusals are not about code.
      const refused =
        error instanceof Error &&
        (error.message.startsWith("[run]") ||
          error.message.startsWith("[motion.inspect]") ||
          error.message.startsWith("[navigation3d.inspect]"));
      answer = { error: refused ? error.message : describe(error) };
    }
    return JSON.stringify(answer);
  };
  Object.assign(globalThis, { enginePlay: call });
});
