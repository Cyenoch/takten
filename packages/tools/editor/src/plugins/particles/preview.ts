import type { DataSet } from "@takten/commands";
import type { EntityId } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp, type App, type Plugin } from "@takten/core";
import {
  ParticleEmitter,
  particleLook,
  Particles,
  particlesPlugin,
  type ParticleEffectDef,
  type ParticleLook,
} from "@takten/particles";
import { Platform, type PlatformApi } from "@takten/platform";
import { DebugDraw, FRAME_ORDER, Render, type CanvasTexture, type RenderApi } from "@takten/render";
import { pixiParticles, pixiRender } from "@takten/render-pixi";
import { Sprite, spritePlugin } from "@takten/sprite";
import {
  addTransform,
  GlobalTransform2D,
  PrevGlobalTransform2D,
  Transform2D,
  transformPlugin,
} from "@takten/transform";
import { Effect, type Scope } from "effect";

import {
  closeEditorScope,
  createPlatform,
  openScopedEditor,
  runEditorPromise,
  Store,
  type EditCamera,
  type EditorService,
} from "../../client/api";
import { inkOn } from "../../client/viewport/draw";
import { drawGrid } from "../../client/viewport/grid";
import { chainOf, withCurves } from "./model";
import { overdrawOf, type Quad } from "./overdraw";

/** Seconds between the end of an effect that does not loop and its next start. */
export const PAUSE = 0.4;
/** Longest stretch played in advance to see how far the particles go. */
const LOOK_AHEAD = 4;
const MEASURE_EVERY = 250;
const PREVIEW_GRID_SIZE = 16;
const GRID_Z_INDEX = -100_000;
const GUIDE = { color: 0x7f849c };
const BACKGROUNDS = { dark: 0x181825, light: 0xdce0e8 } as const;

interface GridSurface {
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
  readonly ctx: CanvasRenderingContext2D;
  readonly texture: CanvasTexture;
  lastKey: string;
}

function rgbaOf(rgb: number, alpha: number): string {
  const r = (rgb >>> 16) & 0xff;
  const g = (rgb >>> 8) & 0xff;
  const b = rgb & 0xff;
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export interface PreviewSettings {
  readonly playing: boolean;
  readonly speed: number;
  readonly background: keyof typeof BACKGROUNDS;
  /** Where particles start, and the walls and attractors. */
  readonly guides: boolean;
  readonly grid?: boolean;
  readonly seedLocked?: boolean;
}

export interface PreviewNumbers {
  readonly alive: number;
  /** Most that the effects allow at once. */
  readonly room: number;
  readonly average: number;
  readonly most: number;
}

export interface EffectPreviewOpenOptions {
  readonly platform?: PlatformApi;
  readonly renderPlugin?: Plugin<never, never, Render>;
  readonly particleRenderPlugin?: Plugin | null;
  readonly autoStartTick?: boolean;
}

/** Plays one effect again and again with the game's particles and renderer, in a world of its own. */
export class EffectPreview {
  readonly numbers = new Store<PreviewNumbers>({ alive: 0, room: 0, average: 0, most: 0 });
  readonly seed = new Store<{ readonly value: number }>({ value: 0 });
  private emitter: EntityId | null = null;
  private gridEntity: EntityId | null = null;
  private gridSurface: GridSurface | null = null;
  private readonly gridDebug = new DebugDraw();
  private shown: ReadonlyMap<string, ParticleEffectDef> = new Map();
  private known: DataSet | null = null;
  /** After an error while playing, until something changes: it would be the same in every frame. */
  private failed = false;
  /** Seconds until an effect that has ended starts again. */
  private wait: number | null = null;
  private last = performance.now();
  private measuredAt = 0;
  private frameRequest = 0;
  private readonly look: ParticleLook = {
    x: 0,
    y: 0,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    color: 0,
    frame: 0,
  };

  private constructor(
    private readonly editor: EditorService,
    private readonly app: App,
    private readonly platform: PlatformApi,
    private readonly scope: Scope.Closeable,
    private readonly path: string,
    private readonly camera: EditCamera,
    private readonly settings: Store<PreviewSettings>,
  ) {
    app.get(Particles).onFinished(() => (this.wait ??= PAUSE));
  }

  private spawnGridEntity(): void {
    const { world } = this.app;
    const grid = world.spawn();
    addTransform(world, grid);
    world.add(grid, Sprite, {
      texture: 0,
      anchorX: 0.5,
      anchorY: 0.5,
      layer: 0,
      zIndex: GRID_Z_INDEX,
      visible: false,
    });
    this.gridEntity = grid;
  }

  private spawnEmitter(): EntityId {
    const { app, path } = this;
    const { world } = app;
    const emitter = world.spawn();
    addTransform(world, emitter);
    world.add(emitter, ParticleEmitter, { effect: app.get(Particles).effects.file(path) });
    this.emitter = emitter;
    this.seed.set({ value: emitter });
    return emitter;
  }

  private respawnEmitter(): void {
    const { world } = this.app;
    if (this.emitter !== null && world.isAlive(this.emitter)) {
      world.destroyImmediate(this.emitter);
    }
    this.spawnEmitter();
  }

  private resetPlayback(): void {
    this.wait = null;
    this.failed = false;
    this.app.setStepper(undefined);
    this.app.get(Particles).clear();
  }

  private resetForReplay(): void {
    if (!(this.settings.state.seedLocked ?? false)) {
      this.respawnEmitter();
    }
    this.resetPlayback();
  }

  /** Waits for the images, but shows the effect without those that are missing. */
  private async start(): Promise<void> {
    const { app, editor } = this;
    await this.replaceChanged();
    this.spawnGridEntity();
    this.spawnEmitter();
    await runEditorPromise(
      app
        .get(Assets)
        .whenLoaded()
        .pipe(Effect.catch((error) => Effect.sync(() => editor.report(error)))),
    );
  }

  static async open(
    editor: EditorService,
    container: HTMLElement,
    path: string,
    camera: EditCamera,
    settings: Store<PreviewSettings>,
    signal: AbortSignal,
    options: EffectPreviewOpenOptions = {},
  ): Promise<EffectPreview> {
    const checkAborted = Effect.try({
      try: () => signal.throwIfAborted(),
      catch: (cause) => cause,
    });
    return openScopedEditor((scope) =>
      Effect.gen(function* () {
        const platform =
          options.platform ?? (yield* createPlatform(container, editor.connection.state.assets));
        let preview: EffectPreview | undefined;
        let builder = createApp({ maxEntities: 64 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(options.renderPlugin ?? pixiRender())
          .use(particlesPlugin({ platform }));
        if (options.particleRenderPlugin !== null) {
          builder = builder.use(options.particleRenderPlugin ?? pixiParticles());
        }
        builder = builder.use({
          name: "editor.particles",
          build(b) {
            b.frame("editor.particles", () => () => preview?.draw(), FRAME_ORDER.views + 0.5);
          },
        });
        const app = yield* buildApp(builder).pipe(Effect.provideService(Platform, platform));
        yield* checkAborted;
        const opened = new EffectPreview(editor, app, platform, scope, path, camera, settings);
        preview = opened;
        yield* Effect.tryPromise({
          try: () => opened.start(),
          catch: (cause) => cause,
        });
        // The camera is the next preview's once this one is not wanted any more.
        yield* checkAborted;
        if (!camera.open(path)) opened.frameEffect();
        if (options.autoStartTick ?? true) opened.tick();
        return opened;
      }),
    );
  }

  /** Shows what the session has now. An effect that runs goes on where it is. */
  async update(): Promise<void> {
    if (!(await this.replaceChanged())) return;
    // Nobody should have to wait for the next start to see what a change does.
    if (this.failed || this.wait !== null) this.restart();
  }

  restart(): void {
    this.resetForReplay();
    this.attempt(() => this.app.frame(0));
    this.measure();
  }

  /** Picks a new integer seed and replays from the start. */
  reroll(): void {
    this.respawnEmitter();
    this.resetPlayback();
    this.attempt(() => this.app.frame(0));
    this.measure();
  }

  private advanceFrame(dt: number, singleStep: boolean): void {
    if (this.wait !== null && (this.wait -= dt) <= 0) {
      this.resetForReplay();
    }
    if (singleStep) {
      this.app.setStepper(undefined);
    }
    this.attempt(() => this.app.frame(dt));
  }

  /** Pauses continuous playback and advances simulation by exactly one fixed frame step. */
  step(): void {
    if (this.settings.state.playing) {
      this.settings.set({ playing: false });
    }
    this.advanceFrame(this.app.stepDt, true);
    this.measure();
  }

  get stepIndex(): number {
    return this.app.stepIndex;
  }

  /** Current particle quad snapshots for diagnostics and deterministic comparisons. */
  quads(): Quad[] {
    const { app, look } = this;
    const assets = app.get(Assets);
    const render = app.get(Render);
    return app.get(Particles).views.flatMap((view) => {
      const { textures, textureHandle } = "effect" in view ? view.effect : { textures: [] };
      const sizes =
        textureHandle === undefined
          ? textures.map((path) => render.textureSize(assets.byPath("texture", path)))
          : [render.textureSize(textureHandle)];
      return Array.from({ length: view.count }, (_, i) => {
        const { x, y, rotation, scaleX, scaleY, frame } = particleLook(look, view, i);
        // Without an image it is a square of one unit; one that is missing draws nothing.
        const size = sizes.length === 0 ? { width: 1, height: 1 } : sizes[frame];
        const [width, height] = [size?.width ?? 0, size?.height ?? 0];
        return { x, y, rotation, width: width * scaleX, height: height * scaleY };
      });
    });
  }

  /** Gives the app every effect that is not the same any more; false if none is. */
  private async replaceChanged(): Promise<boolean> {
    const { app, editor, shown, path } = this;
    const { data } = editor.connection.state;
    if (data === this.known) return false;
    this.known = data;
    const fileOf = (name: string) => editor.assetFileOf(name);
    this.shown = new Map(
      [...chainOf(data, fileOf, path)].map(([name, def]) => [name, withCurves(data, fileOf, def)]),
    );
    const changed = [...this.shown].filter(
      ([name, def]) => JSON.stringify(shown.get(name)) !== JSON.stringify(def),
    );
    const { replaceEffect } = app.get(Particles);
    // The last of the chain first: one that was never saved has to be there when the one before it asks.
    await Promise.all(
      changed
        .toReversed()
        .map(([name, def]) =>
          replaceEffect(name, def).catch((error: unknown) => editor.report(error)),
        ),
    );
    return changed.length > 0;
  }

  /** An effect can have a mistake that shows only when it plays, such as two that start each other. */
  private attempt(play: () => void): void {
    if (this.failed) return;
    try {
      play();
    } catch (error) {
      this.failed = true;
      this.editor.report(error);
    }
  }

  /** Moves the view to everything the particles reach. */
  frameEffect(): void {
    const { app, camera } = this;
    const particles = app.get(Particles);
    const effect = particles.effects.get(particles.effects.file(this.path));
    if (!effect) return;
    this.resetPlayback();
    const { min, span } = effect.lifetime;
    const seconds = Math.min(LOOK_AHEAD, effect.duration + min + span);
    let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
    this.attempt(() => {
      for (let time = 0; time < seconds; time += 1 / 30) {
        app.frame(1 / 30);
        for (const { x, y, width, height } of this.quads()) {
          const reach = Math.hypot(width, height) / 2;
          left = Math.min(left, x - reach);
          top = Math.min(top, y - reach);
          right = Math.max(right, x + reach);
          bottom = Math.max(bottom, y + reach);
        }
      }
    });
    if (this.failed) return;
    this.resetPlayback();
    if (left > right) return;
    camera.frame(
      { x: left, y: top, width: right - left, height: bottom - top },
      app.get(Render).size,
    );
  }

  /** The world point under a point of the page. */
  worldAt(clientX: number, clientY: number, container: HTMLElement) {
    const { left, top } = container.getBoundingClientRect();
    return this.app.get(Render).screenToWorld(clientX - left, clientY - top);
  }

  dispose(): void {
    if (this.frameRequest !== 0) {
      globalThis.cancelAnimationFrame?.(this.frameRequest);
      this.frameRequest = 0;
    }
    if (this.gridSurface !== null) {
      this.gridSurface.texture.dispose();
      this.gridSurface = null;
    }
    closeEditorScope(this.scope);
  }

  private measure(): void {
    if (this.failed) return;
    const quads = this.quads();
    const room = this.app
      .get(Particles)
      .views.reduce(
        (sum, view) => sum + ("effect" in view ? view.effect.max : view.program.capacity),
        0,
      );
    this.numbers.set({ alive: quads.length, room, ...overdrawOf(quads) });
  }

  private readonly tick = (): void => {
    this.frameRequest = requestAnimationFrame(this.tick);
    const now = performance.now();
    const { playing, speed } = this.settings.state;
    const dt = playing ? Math.min(0.1, (now - this.last) / 1000) * speed : 0;
    this.last = now;
    this.advanceFrame(dt, false);
    if (this.failed || now - this.measuredAt < MEASURE_EVERY) return;
    this.measuredAt = now;
    this.measure();
  };

  private ensureGridSurface(render: RenderApi): GridSurface {
    const { width, height, pixelRatio } = render.size;
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const dpr = Math.max(1, pixelRatio);
    const current = this.gridSurface;
    if (current && current.width === w && current.height === h && current.pixelRatio === dpr) {
      return current;
    }
    current?.texture.dispose();
    const canvas = this.platform.createCanvas(Math.round(w * dpr), Math.round(h * dpr));
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("[particles] cannot create 2D canvas context for preview grid");
    }
    const texture = render.createCanvasTexture(canvas, {
      width: w,
      height: h,
      pixelRatio: dpr,
      scaleMode: "nearest",
      label: "editor.particles.grid",
    });
    const next: GridSurface = { width: w, height: h, pixelRatio: dpr, ctx, texture, lastKey: "" };
    this.gridSurface = next;
    return next;
  }

  private updateBackgroundGrid(render: RenderApi, showGrid: boolean, clearColor: number): void {
    const gridEntity = this.gridEntity;
    if (gridEntity === null) return;
    const { world } = this.app;
    if (!world.isAlive(gridEntity)) return;
    if (!showGrid || render.size.width <= 0 || render.size.height <= 0) {
      world.setField(gridEntity, Sprite, "visible", false);
      return;
    }
    const cam = this.camera.state;
    const surface = this.ensureGridSurface(render);
    const invZoom = 1 / cam.zoom;
    world.mutate(gridEntity, Transform2D, (t) => {
      t.x = cam.x;
      t.y = cam.y;
      t.scaleX = invZoom;
      t.scaleY = invZoom;
    });
    for (const comp of [GlobalTransform2D, PrevGlobalTransform2D]) {
      world.mutate(gridEntity, comp, (m) => {
        m.a = invZoom;
        m.b = 0;
        m.c = 0;
        m.d = invZoom;
        m.tx = cam.x;
        m.ty = cam.y;
      });
    }
    world.mutate(gridEntity, Sprite, (s) => {
      s.texture = surface.texture.handle;
      s.visible = true;
    });
    const key = `${surface.width}x${surface.height}@${surface.pixelRatio}:${cam.x}:${cam.y}:${cam.zoom}:${clearColor}`;
    if (surface.lastKey === key) return;
    surface.lastKey = key;
    this.gridDebug.clear();
    drawGrid(this.gridDebug, cam, render.size, PREVIEW_GRID_SIZE, inkOn(clearColor));
    const { ctx } = surface;
    ctx.setTransform(surface.pixelRatio, 0, 0, surface.pixelRatio, 0, 0);
    ctx.clearRect(0, 0, surface.width, surface.height);
    for (const shape of this.gridDebug.shapes) {
      if (shape.kind !== "path" || shape.points.length < 4) continue;
      const p0 = render.worldToScreen(shape.points[0]!, shape.points[1]!);
      const p1 = render.worldToScreen(shape.points[2]!, shape.points[3]!);
      ctx.strokeStyle = rgbaOf(shape.color, shape.alpha);
      ctx.lineWidth = shape.width;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
    }
    surface.texture.markDirty();
  }

  private draw(): void {
    const render = this.app.get(Render);
    const { background, guides, grid = false } = this.settings.state;
    const clearColor = BACKGROUNDS[background];
    render.setViews([this.camera.view(render.size, clearColor)]);
    this.updateBackgroundGrid(render, grid, clearColor);
    const def = this.shown.get(this.path);
    if (guides && def) drawGuides(render.debug, def, 1 / this.camera.state.zoom);
  }
}

/** `pixel` is the size of one on screen. */
function drawGuides(debug: DebugDraw, def: ParticleEffectDef, pixel: number): void {
  const { shape = { kind: "point" } } = def;
  const cross = (x: number, y: number) => {
    debug.line(x - 5 * pixel, y, x + 5 * pixel, y, GUIDE);
    debug.line(x, y - 5 * pixel, x, y + 5 * pixel, GUIDE);
  };
  switch (shape.kind) {
    case "point":
      cross(0, 0);
      break;
    case "circle":
      debug.circle(0, 0, shape.radius, GUIDE);
      if (shape.inner) debug.circle(0, 0, shape.inner, GUIDE);
      break;
    case "rect":
      debug.rect(-shape.width / 2, -shape.height / 2, shape.width, shape.height, GUIDE);
      break;
    case "line":
      debug.path(shape.points, shape.closed ?? false, GUIDE);
      break;
    case "points":
      for (let i = 0; i < shape.points.length; i += 2) {
        cross(shape.points[i] as number, shape.points[i + 1] as number);
      }
  }
  for (const { x, y, radius } of def.attractors ?? []) {
    cross(x, y);
    debug.circle(x, y, radius, GUIDE);
  }
  for (const { x, y, normal } of def.collision?.planes ?? []) {
    const length = Math.hypot(normal[0], normal[1]);
    const [nx, ny] = [normal[0] / length, normal[1] / length];
    const far = 5000;
    debug.line(x - ny * far, y + nx * far, x + ny * far, y - nx * far, GUIDE);
    debug.line(x, y, x + nx * 12 * pixel, y + ny * 12 * pixel, GUIDE);
  }
}
