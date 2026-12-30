import { bytesToBase64 } from "@takten/replay";
import type { SpatialLightingRequest } from "@takten/render";
import type { SceneSelection } from "@takten/scene/runtime";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { openWebView, type ToolHost } from "@takten/tools-host";
import { Effect, type Scope } from "effect";
import sharp from "sharp";

import { buildDevPage } from "./devPage";
import type { DisplayedFrame } from "./runtime/capturedCameras";
import type { MovieSound, MovieTiming } from "./runtime/movie";
import type { PlayAnswer, PlayCalls, PlayInput, PlayState, UiClickTarget } from "./runtime/play";
import type { EntityQuery } from "./runtime/seeEntities";
import { resolveScreenshotOutPath } from "./screenshotScript";
import { resolveDevServerServices, type DevServerServices } from "./services";
import { sourcePositions } from "./sourcePositions";

export type { UiClickTarget };

/** Preserve typed action bytes across the JSON bridge to enginePlay. */
export function encodePlayInput(input: PlayInput): PlayInput {
  if (!input.inputBlocks) return input;
  const inputBlocks = input.inputBlocks.map(({ seat, layout, bytes }) => ({
    seat,
    layout,
    bytes: bytes instanceof Uint8Array ? bytesToBase64(bytes) : bytes,
  }));
  return { ...input, inputBlocks };
}

export interface PlayOptions {
  readonly seed?: number | undefined;
  /** See `StartFrom`. */
  readonly scene?: SceneSelection | undefined;
  /** In CSS pixels; pictures have the same size. */
  readonly width: number;
  readonly height: number;
  /** Base output directory for `game.shot(...)` captures (defaults to `process.cwd()`). */
  readonly outDir?: string | undefined;
}

export interface WaitUntilOptions {
  /** Maximum number of frames/steps to advance before throwing a timeout error (default: 600). */
  readonly maxSteps?: number | undefined;
  /** Number of display frames (1 step each) to advance per predicate check (default: 1). */
  readonly stepFrames?: number | undefined;
  /** Human-readable condition label included in timeout diagnostics. */
  readonly label?: string | undefined;
}

export interface ShotOptions {
  /** Optional display frames to advance immediately before capturing the screenshot. */
  readonly frames?: number | undefined;
}

export interface CapturedShot extends DisplayedFrame {
  /** Relative path passed to `game.shot(...)`. */
  readonly out: string;
  /** Resolved filesystem path written on disk inside `outDir`. */
  readonly path: string;
  /** PNG bytes. */
  readonly bytes: Uint8Array;
}

interface InspectedUiNode {
  readonly id?: number;
  readonly sourceId?: string;
  readonly name?: string;
  readonly focusId?: string;
  readonly focusable?: boolean;
  readonly focused?: boolean;
  readonly text?: string;
  readonly label?: string;
  readonly value?: string;
  readonly disabled?: true;
  readonly children?: readonly InspectedUiNode[];
}

const DEFAULT_WAIT_MAX_STEPS = 600;
const DEFAULT_WAIT_STEP_FRAMES = 1;

function findUiNode(
  node: unknown,
  predicate: (item: InspectedUiNode) => boolean,
): InspectedUiNode | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  const candidate = node as InspectedUiNode;
  if (predicate(candidate)) return candidate;
  if (!Array.isArray(candidate.children)) return undefined;
  for (const child of candidate.children) {
    const found = findUiNode(child, predicate);
    if (found !== undefined) return found;
  }
  return undefined;
}

function matchesTextPattern(value: unknown, pattern: string | RegExp): boolean {
  if (typeof value !== "string") return false;
  if (typeof pattern === "string") return value.includes(pattern);
  pattern.lastIndex = 0;
  return pattern.test(value);
}

function matchesFocusId(node: InspectedUiNode, id: string): boolean {
  return (
    node.focusId === id ||
    node.sourceId === id ||
    node.label === id ||
    node.name === id ||
    (node.id !== undefined && String(node.id) === id)
  );
}

function matchesSceneName(current: string | null, expected: string): boolean {
  if (current === null) return false;
  const normalized = expected.replace(/^\.\//, "");
  if (current === normalized || current === `${normalized}.scene`) return true;
  if (!normalized.includes("/")) {
    if (current === `scenes/${normalized}.scene`) return true;
    const base = current.slice(current.lastIndexOf("/") + 1);
    if (base === normalized || base === `${normalized}.scene`) return true;
  }
  return false;
}

function summarizeUiTree(tree: unknown): string {
  if (tree === null || tree === undefined) return "none";
  const texts: string[] = [];
  let focusedLabel: string | undefined;
  const visit = (node: unknown) => {
    if (typeof node !== "object" || node === null) return;
    const item = node as InspectedUiNode;
    if (item.focused === true && focusedLabel === undefined) {
      focusedLabel =
        item.focusId ??
        item.sourceId ??
        item.label ??
        item.text ??
        item.name ??
        (item.id !== undefined ? String(item.id) : "node");
    }
    for (const field of [item.text, item.label, item.value]) {
      if (typeof field === "string" && field.length > 0 && texts.length < 10) {
        if (!texts.includes(field)) texts.push(field);
      }
    }
    if (Array.isArray(item.children)) {
      for (const child of item.children) visit(child);
    }
  };
  visit(tree);
  const parts: string[] = [];
  if (focusedLabel !== undefined) parts.push(`focused=${JSON.stringify(focusedLabel)}`);
  parts.push(`texts=${JSON.stringify(texts)}`);
  return parts.join(" ");
}

/** For one call. A game that needs longer hangs, or the call asked for too much. */
const TIMEOUT_MS = 30_000;

/** What the page cannot say before its code runs. */
const ERRORS = `<script>
      const fail = (error) => {
        const { message = "", stack = "" } = Object(error);
        globalThis.engineFailed ??= stack && stack.includes(message) ? stack : error + "\\n" + stack;
      };
      addEventListener("error", (e) => fail(e.error || e.message));
      addEventListener("unhandledrejection", (e) => fail(e.reason));
    </script>`;

let opened = 0;

/**
 * The open project as it was on disk at the start, in a page without a window. Nothing moves between the calls.
 * macOS draws it with the system's WebKit; other systems need an installed Chrome.
 */
export class PlayedGame {
  private hangs = false;
  private latestState: PlayState = { step: 0, scene: null, hash: "00000000", log: [] };
  private readonly capturedShots: CapturedShot[] = [];
  private readonly outDir: string;

  private constructor(
    private readonly view: Bun.WebView,
    private readonly withSources: (text: string) => Promise<string>,
    readonly size: Pick<PlayOptions, "width" | "height">,
    outDir: string | undefined,
  ) {
    this.outDir = resolve(outDir ?? process.cwd());
  }

  /**
   * Opens the game inside the caller's `Scope`. Closing the scope closes the webview, stops the
   * ephemeral server, and removes the temporary play route.
   */
  static open(
    host: ToolHost | DevServerServices,
    { seed, scene, width, height, outDir }: PlayOptions,
    movie?: MovieTiming,
  ): Effect.Effect<{ readonly game: PlayedGame; readonly state: PlayState }, unknown, Scope.Scope> {
    return Effect.gen(function* () {
      const services = yield* resolveDevServerServices(host);
      const project = yield* services.project.current;
      const build = yield* buildDevPage(services, ERRORS, scene);
      const root = `/_engine/play-${++opened}`;
      const view = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => openWebView({ width, height }),
          catch: (cause) => cause,
        }),
        (instance) =>
          Effect.sync(() => {
            instance.close();
          }),
      );
      yield* services.server.route(
        `${root}/*`,
        async (_request, path) => {
          if (path === "") {
            return new Response(build.html, { headers: { "Content-Type": "text/html" } });
          }
          const [folder, ...rest] = path.split("/");
          const name = rest.join("/");
          const content =
            folder === "code" ? build.code.get(name) : await services.assets.read(project, name);
          return content ? new Response(content) : new Response(null, { status: 404 });
        },
        `played-game-${opened}`,
      );
      const server = yield* services.server.listen({ port: 0, hostname: "localhost" });
      const game = new PlayedGame(
        view,
        sourcePositions(build.code, project.root),
        { width, height },
        outDir,
      );
      const query = new URLSearchParams();
      if (seed !== undefined) query.set("seed", String(seed));
      if (movie) query.set("movie", JSON.stringify(movie));
      const state = yield* Effect.tryPromise({
        try: async () => {
          await view.navigate(new URL(`${root}/?play&${query}`, server.url).href);
          await game.ready();
          return game.frames({}, 0);
        },
        catch: (cause) => cause,
      });
      return { game, state };
    });
  }

  /** Latest simulation state returned by the most recent step or UI action. */
  get state(): PlayState {
    return this.latestState;
  }

  /** All screenshots captured via `game.shot(...)` during this session, in capture order. */
  get shots(): readonly CapturedShot[] {
    return this.capturedShots;
  }

  async frames(input: PlayInput, frames: number): Promise<PlayState> {
    return this.withLog(
      await this.call<PlayState>("frames", [encodePlayInput(input), frames, this.size]),
    );
  }

  /** Back to an earlier step, with what the simulation was then. Menus and effects stay as they are. */
  async goTo(step: number): Promise<PlayState> {
    return this.withLog(await this.call<PlayState>("goTo", [step]));
  }

  pick(...args: Parameters<PlayCalls["pick"]>): ReturnType<PlayCalls["pick"]> {
    return this.call("pick", args);
  }

  motionLayers(
    ...args: Parameters<PlayCalls["motionLayers"]>
  ): Promise<ReturnType<PlayCalls["motionLayers"]>> {
    return this.call("motionLayers", args);
  }

  navigation3d(
    ...args: Parameters<PlayCalls["navigation3d"]>
  ): Promise<ReturnType<PlayCalls["navigation3d"]>> {
    return this.call("navigation3d", args);
  }

  physics3d(
    ...args: Parameters<PlayCalls["physics3d"]>
  ): Promise<ReturnType<PlayCalls["physics3d"]>> {
    return this.call("physics3d", args);
  }

  entities(query: EntityQuery): Promise<ReturnType<PlayCalls["entities"]>> {
    return this.call("entities", [query]);
  }

  uiTree(): Promise<unknown | null> {
    return this.call("uiTree", []);
  }

  /** Focuses a UI node by `focusId` and optionally runs `frames` display frames. */
  async uiFocus(focusId: string, frames = 0): Promise<PlayState> {
    return this.withLog(await this.call<PlayState>("uiFocus", [focusId, frames]));
  }

  /** Clicks a UI node by `focusId` or `label` and runs `frames` display frames. */
  async uiClick(target: UiClickTarget, frames = 1): Promise<PlayState> {
    return this.withLog(await this.call<PlayState>("uiClick", [target, frames]));
  }

  /**
   * Advances the game deterministically in bounded steps until `predicate(game)` returns truthy.
   * Throws an explicit diagnostic with `label`, elapsed steps, current scene, and UI summary on timeout.
   */
  async waitUntil(
    predicate: (game: PlayedGame) => unknown | Promise<unknown>,
    options?: WaitUntilOptions,
  ): Promise<void> {
    const maxSteps = options?.maxSteps ?? DEFAULT_WAIT_MAX_STEPS;
    const stepFrames = options?.stepFrames ?? DEFAULT_WAIT_STEP_FRAMES;
    const label = options?.label ?? "condition";
    if (!Number.isInteger(maxSteps) || maxSteps < 0) {
      throw new RangeError(
        `[play] waitUntil maxSteps must be a non-negative integer (${maxSteps})`,
      );
    }
    if (!Number.isInteger(stepFrames) || stepFrames < 1) {
      throw new RangeError(
        `[play] waitUntil stepFrames must be a positive integer (${stepFrames})`,
      );
    }

    if (await predicate(this)) return;

    const startStep = this.latestState.step;
    let framesAdvanced = 0;
    while (framesAdvanced < maxSteps) {
      const batch = Math.min(stepFrames, maxSteps - framesAdvanced);
      await this.frames({}, batch);
      framesAdvanced += batch;
      if (await predicate(this)) return;
    }

    let uiSummary = "unavailable";
    try {
      uiSummary = summarizeUiTree(await this.uiTree());
    } catch {
      uiSummary = "unavailable";
    }
    const scene = this.latestState.scene ?? "<none>";
    throw new Error(
      `[play] timed out waiting for ${label} after ${framesAdvanced} frame(s) (step ${startStep} -> ${this.latestState.step}, maxSteps=${maxSteps}, scene=${scene}, ui: ${uiSummary})`,
    );
  }

  /** Waits until any visible UI node has matching `text`, `label`, or `value`. */
  waitForText(textOrRegex: string | RegExp, options?: WaitUntilOptions): Promise<void> {
    const label =
      options?.label ??
      `text ${textOrRegex instanceof RegExp ? String(textOrRegex) : JSON.stringify(textOrRegex)}`;
    return this.waitUntil(
      async (game) => {
        const tree = await game.uiTree();
        return (
          findUiNode(
            tree,
            (node) =>
              matchesTextPattern(node.text, textOrRegex) ||
              matchesTextPattern(node.label, textOrRegex) ||
              matchesTextPattern(node.value, textOrRegex),
          ) !== undefined
        );
      },
      { ...options, label },
    );
  }

  /** Waits until a UI node matching `id` (`focusId`, `sourceId`, `label`, `name`, or numeric `id`) is focused. */
  waitForFocus(id: string, options?: WaitUntilOptions): Promise<void> {
    const label = options?.label ?? `focus ${JSON.stringify(id)}`;
    return this.waitUntil(
      async (game) => {
        const tree = await game.uiTree();
        return (
          findUiNode(tree, (node) => node.focused === true && matchesFocusId(node, id)) !==
          undefined
        );
      },
      { ...options, label },
    );
  }

  /** Waits until the active simulation scene matches `name` (file path, `scenes/<name>.scene`, or basename). */
  waitForScene(name: string, options?: WaitUntilOptions): Promise<void> {
    const label = options?.label ?? `scene ${JSON.stringify(name)}`;
    return this.waitUntil((game) => matchesSceneName(game.latestState.scene, name), {
      ...options,
      label,
    });
  }

  /**
   * Captures a PNG screenshot to `relativeOutPath` strictly contained within the session's `outDir`,
   * enforcing path-traversal, NUL-byte, and symlink containment before rendering or writing.
   */
  async shot(relativeOutPath: string, options?: ShotOptions): Promise<CapturedShot> {
    const targetPath = resolveScreenshotOutPath(this.outDir, relativeOutPath);
    const frames = options?.frames;
    if (frames !== undefined) {
      if (!Number.isInteger(frames) || frames < 0) {
        throw new RangeError(`[play] shot frames must be a non-negative integer (${frames})`);
      }
      if (frames > 0) await this.frames({}, frames);
    }
    const frame = await this.capture();
    await mkdir(dirname(targetPath), { recursive: true });
    await Bun.write(targetPath, frame.bytes);
    const captured: CapturedShot = {
      out: relativeOutPath,
      path: targetPath,
      ...frame,
    };
    this.capturedShots.push(captured);
    return captured;
  }

  /** Advance every presentation step, settling sound and glyphs before picture readback. */
  async movieStep(step: number) {
    return this.withLog(await this.call<PlayState>("movieStep", [step]));
  }

  movieSound() {
    return this.call<MovieSound>("movieSound", []);
  }

  async moviePcm(offset: number) {
    return Buffer.from(await this.call<string>("moviePcm", [offset]), "base64");
  }

  /** A png. */
  async picture(): Promise<Uint8Array> {
    return (await this.capture()).bytes;
  }

  /** Resolve marker ownership and sample the corresponding pixels of the same frame. */
  async captureMarker(camera: string, target: string, rgb: number, enemies: readonly string[]) {
    const {
      bytes,
      step,
      hash,
      samples = [],
    } = await this.capture({ camera, ids: [target, ...enemies] });
    const { data, info } = await sharp(bytes)
      .toColourspace("srgb")
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const visible = samples.filter(
      ({ x, y, rgb: color, id }) =>
        x >= 0 &&
        x < info.width &&
        y >= 0 &&
        y < info.height &&
        (id !== target || color === rgb) &&
        data.readUIntBE((y * info.width + x) * info.channels, 3) === color,
    );
    return {
      step,
      hash,
      displayed: visible.some((marker) => marker.id === target),
      visible,
      png: Buffer.from(bytes).toString("base64"),
    };
  }

  /** Capture the pixels and their provenance together, before any file or network I/O. */
  async capture(markers?: Parameters<PlayCalls["show"]>[1]) {
    const requested = this.latestState;
    const { canvas, ...frame } = await this.call<Awaited<ReturnType<PlayCalls["show"]>>>("show", [
      this.size,
      markers,
    ]);
    if (requested.step !== frame.step || requested.hash !== frame.hash) {
      throw new Error(
        `[run] picture unavailable: state changed during capture at step ${requested.step}`,
      );
    }
    // A renderer PNG contains only the canvas. The WebView screenshot already includes the bars.
    const image = canvas
      ? Buffer.from(canvas.png.slice("data:image/png;base64,".length), "base64")
      : await (await this.view.screenshot()).bytes();
    const { width, height } = canvas?.rect ?? this.size;
    if (
      canvas &&
      canvas.rect.x === 0 &&
      canvas.rect.y === 0 &&
      width === this.size.width &&
      height === this.size.height
    ) {
      const pixels = await sharp(image).metadata();
      if (pixels.width === width && pixels.height === height) return { ...frame, bytes: image };
    }
    const output = sharp(image).resize(width, height, { fit: "fill" });
    if (canvas) {
      const { x, y } = canvas.rect;
      output.extend({
        left: x,
        top: y,
        right: this.size.width - x - width,
        bottom: this.size.height - y - height,
      });
    }
    const bytes = await output.png().toBuffer();
    return { ...frame, bytes };
  }

  /** Capture a renderer diagnostic, optionally advancing the run by one display frame. */
  async measure(advance: boolean, lighting?: SpatialLightingRequest) {
    const { cameras, backend, deviceGeneration, pending, diagnostic, ...state } = await this.call<
      Awaited<ReturnType<PlayCalls["measure"]>>
    >("measure", lighting ? [advance, lighting] : [advance]);
    await this.withLog(state);
    return {
      step: state.step,
      hash: state.hash,
      cameras,
      backend,
      deviceGeneration,
      pending,
      diagnostic,
    };
  }

  private async withLog(state: PlayState): Promise<PlayState> {
    const lines = state.log.map(async (line) => ({
      ...line,
      text: await this.withSources(line.text),
    }));
    const next = { ...state, log: await Promise.all(lines) };
    this.latestState = next;
    return next;
  }

  private async ready(): Promise<void> {
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
      const state = (await this.evaluate(
        `globalThis.enginePlay ? "ready" : (globalThis.engineFailed ?? "")`,
      )) as string;
      if (state === "ready") return;
      if (state !== "") throw new Error(`[run] the game failed:\n${await this.withSources(state)}`);
      if (Date.now() > deadline) {
        throw new Error(`[run] the game did not start within ${TIMEOUT_MS / 1000} s`);
      }
      await Bun.sleep(20);
    }
  }

  private async call<T>(name: keyof PlayCalls, args: readonly unknown[]): Promise<T> {
    const text = await this.evaluate(
      `enginePlay(${JSON.stringify(name)}, ${JSON.stringify(args)})`,
    );
    const answer = JSON.parse(text as string) as PlayAnswer;
    if ("error" in answer) throw new Error(await this.withSources(answer.error));
    return answer.value as T;
  }

  private async evaluate(code: string): Promise<unknown> {
    if (this.hangs) throw new Error("[run] this run hangs; start a new one");
    const { promise, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      this.hangs = true;
      reject(
        new Error(
          `[run] the game did not answer within ${TIMEOUT_MS / 1000} s, so it has an endless loop or the call asked for too much; close this run and start a new one. On macOS it uses the processor until all open runs are closed`,
        ),
      );
    }, TIMEOUT_MS);
    try {
      return await Promise.race([this.view.evaluate(code), promise]);
    } finally {
      clearTimeout(timer);
    }
  }
}
