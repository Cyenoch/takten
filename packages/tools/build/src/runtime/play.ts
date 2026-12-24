import { configureLogging } from "@takten/log";
import { Platform, type PlatformApi } from "@takten/platform";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import {
  Render,
  type RenderApi,
  type RenderFrameDiagnostic,
  type SpatialPick,
  type View3D,
} from "@takten/render";
import { presentationRevision, currentScene, type SceneLaunch } from "@takten/scene/runtime";
import { Context, Effect, FiberSet, Layer, Schema, type Scope } from "effect";

import { capturedCameras, displayedCameras, type DisplayedFrame } from "./capturedCameras";
import type { GameModule, StartOptions } from "./createGameApp";
import { openRun, type InjectedInputBlock } from "./gameRun";
import { inspectPhysics3d } from "./inspectPhysics3d";
import { motionLayers } from "./inspectModelLayers";
import {
  navigationPage,
  type NavigationInspectionQuery,
  type MotionLayersQuery,
  type PhysicsInspectionQuery,
} from "./inspectionQuery";
import { loadFiles } from "./loadFiles";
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
  /** Pointer move, down, up, or click events in CSS px from the top left corner. */
  readonly pointer?: readonly PointerPlayEvent[] | undefined;
  /** Touches the screen there for one frame. CSS px from the top left corner. */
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

interface UiRectLike {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface InspectedUiNodeLike {
  readonly rect: UiRectLike;
  readonly label?: string | undefined;
  readonly disabled?: true | undefined;
  readonly children: readonly InspectedUiNodeLike[];
}

interface UiApiShape {
  readonly inspect?: () => InspectedUiNodeLike;
  readonly focusById?: (id: string) => void;
  readonly focus?: { readonly byId?: (id: string) => unknown };
  readonly rectOf?: (node: unknown) => UiRectLike;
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
  frames(input: PlayInput, frames: number): Promise<PlayState>;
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
  show(): Promise<DisplayedFrame & { readonly png?: string }>;
  measure(advance: boolean): Promise<
    PlayState & {
      readonly cameras: DisplayedFrame["cameras"];
      readonly pending: boolean;
      readonly diagnostic: RenderFrameDiagnostic;
    }
  >;
}

/** JSON, because an error would arrive without its stack. */
export type PlayAnswer = { readonly value: unknown } | { readonly error: string };

const MAX_LINES = 100;
/** Far more than a screen full of new characters needs. */
const MAX_DRAWS = 600;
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
): Effect.fn.Return<void, unknown, Scope.Scope | Platform> {
  const web = yield* Platform;
  const runEffect = yield* FiberSet.makeRuntimePromise();
  let run: { readonly stepIndex: number } | undefined;
  const takeLog = captureConsole(() => run?.stepIndex ?? 0);
  configureLogging({ level: "info" });
  const headlessCtx = yield* Layer.build(headlessPlatform({ viewport: web.getViewport() }));
  const { input, clock } = Context.get(headlessCtx, Headless);
  const platform = Object.assign(Object.create(web) as PlatformApi, { input, clock });
  const opened = yield* openRun(game, platform, start, hashes, seed === undefined ? {} : { seed });
  run = opened;
  const { app } = opened;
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
    cameras: render ? capturedCameras(render) : [],
  });

  const state = (): PlayState => ({
    step: app.stepIndex,
    scene: currentScene(app.world).file,
    presentationRevision: presentationRevision(app),
    launch: opened.launch,
    hash: opened.stateHash.toString(16).padStart(8, "0"),
    ...takeLog(),
  });
  const touch = (type: "pointerdown" | "pointerup", { x, y }: { x: number; y: number }) =>
    input.emit({
      type,
      id: 1,
      pointerType: "touch",
      x,
      y,
      buttons: type === "pointerdown" ? 1 : 0,
    });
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
        const releaseClicks: PointerPlayEvent[] = [];
        if ((pointer.length > 0 || tap !== undefined) && app.tryGet(UiApiService)) {
          settleUiLayout();
        }
        for (const event of pointer) {
          const id = event.id ?? 1;
          const pointerType = event.pointerType ?? "mouse";
          if (event.type === "move") {
            input.emit({
              type: "pointermove",
              id,
              pointerType,
              x: event.x,
              y: event.y,
              buttons: event.buttons ?? 0,
            });
          } else if (event.type === "down") {
            input.emit({
              type: "pointerdown",
              id,
              pointerType,
              x: event.x,
              y: event.y,
              buttons: event.buttons ?? 1,
            });
          } else if (event.type === "up") {
            input.emit({
              type: "pointerup",
              id,
              pointerType,
              x: event.x,
              y: event.y,
              buttons: event.buttons ?? 0,
            });
          } else {
            if (pointerType === "mouse") {
              input.emit({
                type: "pointermove",
                id,
                pointerType,
                x: event.x,
                y: event.y,
                buttons: 0,
              });
            }
            input.emit({
              type: "pointerdown",
              id,
              pointerType,
              x: event.x,
              y: event.y,
              buttons: event.buttons ?? 1,
            });
            releaseClicks.push(event);
          }
        }
        if (tap) touch("pointerdown", tap);
        stepFrames(frames, () => {
          for (const event of releaseClicks) {
            input.emit({
              type: "pointerup",
              id: event.id ?? 1,
              pointerType: event.pointerType ?? "mouse",
              x: event.x,
              y: event.y,
              buttons: 0,
            });
          }
          if (tap) touch("pointerup", tap);
        });
      });
      // What fails is in the log, and the game goes on without it like for a player.
      await runEffect(loadFiles(app));
      return state();
    },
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
      let rect: UiRectLike;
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
    async measure(advance) {
      const render = app.get(Render);
      await runEffect(loadFiles(app));
      render.requestFrameDiagnostic();
      if (advance) opened.frame();
      else settleUiLayout();
      const diagnostic = render.consumeFrameDiagnostic();
      if (!diagnostic) {
        throw new Error(`[run] diagnostic unavailable at step ${app.stepIndex}`);
      }
      // Report the work submitted by this frame, including incremental glyph uploads.
      return { ...state(), cameras: capturedCameras(render), pending: render.pending, diagnostic };
    },
    async show() {
      await runEffect(loadFiles(app));
      const render = app.tryGet(Render);
      let draws = 0;
      do settleUiLayout();
      while (render?.pending && ++draws < MAX_DRAWS);
      if (render?.pending) {
        throw new Error(`[run] the picture is not complete after ${MAX_DRAWS} frames`);
      }
      const frame = displayed(render);
      if (render?.spatial.kind === "rendered") {
        // The renderer owns the displayed model generation and can reject a lost device.
        const png = await runEffect(render.screenshot());
        return { ...frame, png };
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
