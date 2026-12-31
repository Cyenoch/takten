import { Read, type EntityId } from "@takten/ecs";
import { Assets, type AssetsApi } from "@takten/assets";
import { CurrentApp, Time, type App, type Plugin } from "@takten/core";
import { mat2d } from "@takten/math";
import { Platform, type PlatformApi } from "@takten/platform";
import { Render } from "@takten/render";
import {
  layoutFields,
  layoutText2D,
  Text,
  Text2D,
  type TextLayout,
  type TextStyle,
} from "@takten/text";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";
import { Context, Effect, Layer } from "effect";

import { PixiRender, worldOf, type PixiSync, type PixiSyncContext } from "./backend";
import { Part } from "./drawList";
import { FontPages } from "./fontPages";
import { densityOf } from "./pixelPicture";
import { createNumberFont, NUMBER_CHARACTERS, type NumberFont, type NumberPaint } from "./numbers";
import { GlyphAtlas } from "./glyphAtlas";
import { DEFAULT_MSDF_MIN_PX, MeshTextNode, type TextNode, type TextPaint } from "./textNode";
import { UiTextView } from "./uiTextPipe";
import { yieldWarmupTask } from "./warmupTask";

export interface PixiTextOptions {
  /** Registers a callback run after `atlas.beginFrame()` and before new glyphs are drawn, preserving static visible pages. */
  registerKeepalive?(fn: () => void): () => void;
  /** Minimum glyph size in device pixels for GPU MSDF; smaller glyphs use crisp hinted GlyphAtlas bitmaps. Default 14. */
  readonly msdfMinPx?: number;
}

export interface PixiTextApi {
  /** Registers a callback run after `atlas.beginFrame()` and before new glyphs are drawn, preserving static visible pages. */
  registerKeepalive?(fn: () => void): () => void;
  /** For other Pixi syncs (`Text2D`): draws layouts of the `Text` contract from the shared glyph atlas. */
  createNode(): TextNode;
  /** Registers a callback run after `atlas.beginFrame()` and before new glyphs are drawn, preserving static visible pages. */
  registerKeepalive?(fn: () => void): () => void;
  /** For UI sync: draws batched single-pass MSDF + hybrid bitmap text via `UiTextPipe`. */
  createUiNode(): UiTextView;
  /** Registers a callback run after `atlas.beginFrame()` and before new glyphs are drawn, preserving static visible pages. */
  registerKeepalive?(fn: () => void): () => void;
  /**
   * Draws the characters of `text` into the glyph atlas ahead of time, e.g. on a loading screen, so that the first frames
   * showing them upload nothing. Completes once all of them are in. `scale` as for `TextNode.draw`. Characters unused for
   * long may be cleared again, so prepare what the next screen shows rather than everything at once. Printable ASCII,
   * `…` and `•` are prepared as well, as the build's lists of characters by screen (`@project/characters`) leave them out.
   */
  warmUp(
    text: string,
    style: TextStyle,
    paint?: Pick<TextPaint, "outlineWidth">,
    scale?: number,
  ): Effect.Effect<void, Error>;
  /** Registers a callback run after `atlas.beginFrame()` and before new glyphs are drawn, preserving static visible pages. */
  registerKeepalive?(fn: () => void): () => void;
  /**
   * The same for every `Text2D` of a built scene (`documents[file]` of `@project/documents`): each with its own font,
   * size, scale, outline and markup, and messages in the player's language. `scale` is the camera's zoom. Texts that code
   * writes later are not in there.
   */
  warmUpScene(scene: SceneTexts, scale?: number): Effect.Effect<void, Error>;
  /** Registers a callback run after `atlas.beginFrame()` and before new glyphs are drawn, preserving static visible pages. */
  registerKeepalive?(fn: () => void): () => void;
  /**
   * A font for many short texts that change every frame, such as damage numbers: its characters are drawn now, onto an
   * atlas page that is never cleared, and its labels write their quads from them without layout. Every label of one
   * font batches into one draw call. `scale` is the zoom the labels are mostly shown at, e.g. that of the world view.
   * Undefined while the page of a bitmap font loads: ask again in the next frame. A bitmap font counts as loaded, and
   * `Text.version` goes up, before its pages are there.
   */
  numbers(
    style: TextStyle,
    paint?: NumberPaint,
    characters?: string,
    scale?: number,
  ): NumberFont | undefined;
}

/** Printable ASCII, the ellipsis of shortened texts and the bullet of lists. */
export const EVERYWHERE = `${String.fromCharCode(...Array.from({ length: 95 }, (_, i) => 0x20 + i))}…•`;

/** The part of `SceneData` that `warmUpScene` reads. */
export interface SceneTexts {
  readonly entities: readonly {
    /** Registers a callback run after `atlas.beginFrame()` and before new glyphs are drawn, preserving static visible pages. */
    registerKeepalive?(fn: () => void): () => void;
    /** Index into `entities`, or -1. */
    readonly parent: number;
    readonly components: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  }[];
}

interface WarmUp {
  readonly node: MeshTextNode;
  readonly font: number;
  /** Registers a callback run after `atlas.beginFrame()` and before new glyphs are drawn, preserving static visible pages. */
  registerKeepalive?(fn: () => void): () => void;
  /** Made once the font is there: until then, characters would come from another one. */
  readonly layout: () => TextLayout;
  made: { readonly layout: TextLayout; readonly version: number } | undefined;
  readonly paint: TextPaint;
  readonly scale: number;
  resolve(): void;
  reject(error: Error): void;
}

export class PixiText extends Context.Service<PixiText, PixiTextApi>()(
  "@takten/render-pixi/PixiText",
) {}

interface Label {
  readonly node: TextNode;
  seenAt: number;
  layout: TextLayout | undefined;
  key: string;
  version: number;
}

const scaleOf = (a: number, b: number, c: number, d: number): number =>
  Math.sqrt(Math.max(a * a + b * b, c * c + d * d));

/** Mirrors every `Text2D` entity into a text node. */
function createLabelSync(
  ctx: PixiSyncContext,
  atlas: GlyphAtlas,
  pages: FontPages,
  pixiText: PixiTextApi,
  warmUps: WarmUp[],
  keepalives: Set<() => void>,
): PixiSync {
  const { app, drawList } = ctx;
  const world = worldOf(ctx);
  // The atlas, its pages and what is warmed up are shared with the sync of the other World. The one of the game,
  // which is updated first, keeps them going: once a frame, whatever asks for glyphs.
  const ownsAtlas = ctx.world === undefined;
  const render = app.get(Render);
  const text = app.get(Text);
  const assets = app.get(Assets);
  const q = world.query(Read(Text2D), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const [t, global, prev] = q.cursors;
  const labels = new Map<EntityId, Label>();
  const m = mat2d.identity();
  const drawn = new DrawnTransforms(world);
  let frame = 0;

  const labelFor = (e: EntityId): Label => {
    let label = labels.get(e);
    if (!label) {
      label = { node: pixiText.createNode(), seenAt: 0, layout: undefined, key: "", version: -1 };
      labels.set(e, label);
    }
    return label;
  };

  const layoutFor = (label: Label): TextLayout => {
    const key = `${t.text}|${t.message}|${t.params}|${t.markup}|${t.font}|${t.size}|${t.bold}|${t.italic}|${t.lineHeight}|${t.letterSpacing}|${t.tabularNumbers}|${t.paragraphSpacing}|${t.maxWidth}|${t.maxLines}|${t.align}|${t.direction}|${t.wrap}|${t.overflow}`;
    if (!label.layout || label.key !== key || label.version !== text.version) {
      label.layout = layoutText2D(text, world, t);
      label.key = key;
      label.version = text.version;
    }
    return label.layout;
  };

  function drawWarmUps(time: number) {
    for (let i = warmUps.length - 1; i >= 0; i--) {
      const warm = warmUps[i] as WarmUp;
      if (warm.font !== 0 && assets.status(warm.font).state === "pending") continue;
      if (warm.made?.version !== text.version) {
        try {
          warm.made = { layout: warm.layout(), version: text.version };
        } catch (error) {
          warm.node.destroy();
          warmUps.splice(i, 1);
          warm.reject(error as Error);
          continue;
        }
      }
      warm.node.draw(warm.made.layout, warm.paint, warm.scale, time);
      if (!warm.node.ready) continue;
      warm.node.destroy();
      warmUps.splice(i, 1);
      warm.resolve();
    }
  }

  return {
    async prepareStartup(signal) {
      const renderer = ctx.renderer();
      if (!ownsAtlas || !renderer) return;
      // Respect the same glyph budget as a live frame. A font still loading
      // needs its normal asset notification, so only yield for budget pressure.
      while (warmUps.length && !signal.aborted && ctx.renderer() === renderer) {
        atlas.beginFrame();
        drawWarmUps(0);
        atlas.upload(renderer);
        if (!atlas.behind) return;
        await yieldWarmupTask();
      }
    },
    update(alpha) {
      frame++;
      if (ownsAtlas) {
        atlas.beginFrame();
        for (const fn of keepalives) fn();
      }
      const time = world.resource(Time).elapsed + alpha * app.stepDt;
      const { pixelRatio } = render.size;
      const screenZoom = render.screenLayerTransform
        ? Math.hypot(render.screenLayerTransform.a, render.screenLayerTransform.b)
        : 1;
      // Drawn once for all views, so the closest one decides how sharp.
      const views = render.views.filter((v) => v.kind === "2d");
      const zooms = render.layers.defs.map((def) =>
        def.space === "screen"
          ? screenZoom
          : !views.length
            ? 1
            : Math.max(...views.map((v) => densityOf(v, def, pixelRatio) / pixelRatio)),
      );
      for (let i = 0, n = q.count(); i < n; i++) {
        const e = q.seek(i);
        if (!t.visible || t.text === 0) continue;
        const label = labelFor(e);
        label.seenAt = frame;
        const layout = layoutFor(label);
        const onScreen = render.layers.defs[t.layer]?.space === "screen";
        drawn.between(m, e, prev, global, alpha);
        const scale = scaleOf(m.a, m.b, m.c, m.d) * (zooms[t.layer] ?? 1);
        // On whole device pixels, so unscaled text is as sharp as the atlas drew it.
        const density = scale > 0 ? pixelRatio * scale : pixelRatio;
        const left = -Math.round(t.anchorX * layout.boxWidth * density) / density;
        const top = -Math.round(t.anchorY * layout.height * density) / density;
        let tx = m.a * left + m.c * top + m.tx;
        let ty = m.b * left + m.d * top + m.ty;
        if (onScreen && !render.screenLayerTransform && m.b === 0 && m.c === 0) {
          tx = Math.round(tx * pixelRatio) / pixelRatio;
          ty = Math.round(ty * pixelRatio) / pixelRatio;
        }
        m.tx = tx;
        m.ty = ty;
        // Outlines, shadows and moving letters leave the box by about their own size.
        const reach =
          Math.hypot(Math.max(layout.boxWidth, layout.width), layout.height) + 2 * t.size;
        const { container } = label.node;
        if (drawList.show(container, e, t.layer, t.zIndex, m, Part.Text, reach)) {
          label.node.draw(layout, t, scale, time);
        }
      }
      for (const [e, label] of labels) {
        if (label.seenAt === frame) continue;
        labels.delete(e);
        label.node.destroy();
      }
    },
    pending: () => ownsAtlas && atlas.behind,
    afterUpdate(alpha) {
      if (!ownsAtlas) return;
      // Only spend the remaining glyph budget on upcoming screens.
      if (warmUps.length) drawWarmUps(world.resource(Time).elapsed + alpha * app.stepDt);
      const renderer = ctx.renderer();
      if (renderer) atlas.upload(renderer);
    },
    dispose() {
      for (const { node } of labels.values()) node.destroy();
      labels.clear();
      if (!ownsAtlas) return;
      for (const warm of warmUps.splice(0)) {
        warm.node.destroy();
        warm.reject(new Error("[render-pixi] the app was disposed before the text was warmed up"));
      }
      atlas.dispose();
      pages.dispose();
    },
  };
}

const DEFAULTS = Object.fromEntries(
  Object.entries(Text2D.schema).map(([name, field]) => [name, field.defaultValue]),
) as Parameters<typeof layoutFields>[3];

const STILL = { rotation: 0, scaleX: 1, scaleY: 1 };

/** The `Text2D`s of a scene file, and how large each is drawn in the world. */
function textsOf({ entities }: SceneTexts, assets: AssetsApi) {
  const pathOf = (value: unknown) => (value as { readonly path: string } | undefined)?.path ?? "";
  return entities.flatMap(({ components }, i) => {
    const own = components["Text2D"];
    const text = pathOf(own?.["text"]);
    if (!own || text === "") return [];
    const m = mat2d.identity();
    for (let at = i; at >= 0; at = entities[at]?.parent ?? -1) {
      const { rotation, scaleX, scaleY } = {
        ...STILL,
        ...(entities[at]?.components["Transform2D"] as Partial<typeof STILL> | undefined),
      };
      mat2d.multiply(m, mat2d.fromTRS(mat2d.identity(), 0, 0, rotation, scaleX, scaleY), m);
    }
    const size = scaleOf(m.a, m.b, m.c, m.d);
    const font = pathOf(own["font"]);
    const fields = {
      ...DEFAULTS,
      ...own,
      font: font === "" ? 0 : assets.byPath("font", font),
    } as Omit<typeof DEFAULTS, "layer"> & { readonly layer: number | { readonly value: string } };
    return [{ text, params: pathOf(own["params"]), fields, size }];
  });
}

function createPixiText(
  app: App,
  platform: Pick<PlatformApi, "createCanvas">,
  msdfMinPx = DEFAULT_MSDF_MIN_PX,
): PixiTextApi {
  const render = app.get(Render);
  if (!(render instanceof PixiRender)) {
    throw new Error("[render-pixi] pixiText() needs pixiRender() as the render backend");
  }
  let loaded: PixiSyncContext["textureOf"] | undefined;
  const textureOf = (handle: number) => loaded?.(handle);
  const pages = new FontPages(platform, textureOf);
  const atlas = new GlyphAtlas(platform, pages.image);
  const createNode = () =>
    new MeshTextNode(atlas, pages, textureOf, () => render.size.pixelRatio, msdfMinPx);
  const createUiNode = () =>
    new UiTextView(atlas, pages, textureOf, () => render.size.pixelRatio, msdfMinPx);
  const warmUps: WarmUp[] = [];
  const keepalives = new Set<() => void>();
  const warm = (
    font: number,
    layout: () => TextLayout,
    outlineWidth: number,
    scale: number,
  ): Effect.Effect<void, Error> =>
    Effect.callback<void, Error>((resume) => {
      const paint = { color: 0xffffff, outlineWidth };
      const entry: WarmUp = {
        node: createNode(),
        font,
        layout,
        made: undefined,
        paint,
        scale,
        resolve: () => resume(Effect.void),
        reject: (error) => resume(Effect.fail(error)),
      };
      warmUps.push(entry);
      return Effect.sync(() => {
        const at = warmUps.indexOf(entry);
        if (at >= 0) {
          warmUps.splice(at, 1);
          entry.node.destroy();
        }
      });
    });
  const api: PixiTextApi = {
    createNode,
    createUiNode,
    registerKeepalive: (fn) => {
      keepalives.add(fn);
      return () => keepalives.delete(fn);
    },
    warmUp: (text, style, paint, scale = 1) =>
      warm(
        style.font ?? 0,
        () => app.get(Text).layout(EVERYWHERE + text, style),
        paint?.outlineWidth ?? 0,
        scale,
      ),
    warmUpScene: (scene, scale = 1) =>
      Effect.suspend(() => {
        const texts = textsOf(scene, app.get(Assets));
        return Effect.forEach(
          texts,
          ({ text, params, fields, size }) => {
            const { layer } = fields;
            const index = typeof layer === "number" ? layer : render.layers.index(layer.value);
            const zoom = render.layers.defs[index]?.space === "screen" ? 1 : scale;
            const layout = () => layoutFields(app.get(Text), text, params, fields);
            return warm(fields.font, layout, fields.outlineWidth, size * zoom);
          },
          { concurrency: "unbounded", discard: true },
        );
      }),
    numbers: (style, paint = {}, characters = NUMBER_CHARACTERS, scale = 1) =>
      createNumberFont(
        atlas,
        app.get(Text),
        style,
        paint,
        characters,
        render.size.pixelRatio * scale,
      ),
  };
  render.addSync(
    (ctx) => {
      loaded = ctx.textureOf;
      return createLabelSync(ctx, atlas, pages, api, warmUps, keepalives);
    },
    { presentation: true },
  );
  return api;
}

/** Draws `Text2D`, and provides `PixiText` for syncs that draw text of their own. */
export function pixiText(
  options: PixiTextOptions = {},
): Plugin<never, CurrentApp | Platform | Render> {
  const msdfMinPx = options.msdfMinPx ?? DEFAULT_MSDF_MIN_PX;
  return {
    name: "render-pixi.text",
    requires: ["render", "text"],
    build(b) {
      b.provide(PixiText, {
        backend: "pixi",
        capabilities: { deterministic: false, rollback: false, presentationOnly: true },
        layer: Layer.effect(
          PixiText,
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const platform = yield* Platform;
            return createPixiText(app, platform, msdfMinPx);
          }),
        ),
      });
    },
  };
}
