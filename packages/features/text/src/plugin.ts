import { defineRawResource, type World } from "@takten/ecs";
import type { App, Plugin } from "@takten/core";
import type { PlatformApi } from "@takten/platform";

import { Text2D, Typewriter, TypewriterFinished } from "./components";
import type { MessageSource, TextEffect } from "./contract";
import { BUILTIN_EFFECTS } from "./effects";
import type { GlyphSource } from "./faces";
import { provideText, type MessageKey } from "./layer";
import { parseMarkup } from "./markup";
import { TextService } from "./service";
import { TextStrings, textString } from "./strings";

export interface TextPluginOptions {
  /** Loads font files and measures on a canvas. Without it (or `Platform` layer) there are only made-up sizes, see `fixedGlyphs`. */
  readonly platform?: Pick<PlatformApi, "createCanvas" | "loadFont" | "fetchText">;
  /** Replaces the sizes of scalable fonts, e.g. with `fixedGlyphs` in tests. */
  readonly glyphs?: GlyphSource;
  /** Path of the font for handle 0. It also draws what other fonts do not have. Default: fonts of the device. */
  readonly defaultFont?: string;
  /** More markup effects, by tag name. */
  readonly effects?: Readonly<Record<string, TextEffect>>;
  /** Room in the World for the strings of `Text2D`, about 2 bytes per character plus 16 per string. Default 65536. */
  readonly stringBytes?: number;
  /** Where `Text2D` messages get their text, e.g. the def of `@takten/i18n`'s `defineI18n`. */
  readonly messages?: MessageKey;
}

const DEFAULT_STRING_BYTES = 0x10000;

function handlesInUse(world: World): () => ReadonlySet<number> {
  const q = world.query(Text2D);
  const [t] = q.cursors;
  return () => {
    const handles = new Set<number>();
    for (let i = 0, n = q.count(); i < n; i++) {
      q.seek(i);
      handles.add(t.text);
      handles.add(t.params);
    }
    return handles;
  };
}

function typewriterSystem(app: App, effectNames: ReadonlySet<string>) {
  const { world } = app;
  const q = world.query(Text2D, Typewriter);
  const [t, writer] = q.cursors;
  // Keyed by content hash, so there is nothing to roll back.
  const markupLengths = new Map<number, number>();
  const lengthOf = (handle: number, markup: boolean): number => {
    if (!markup) return textString(world, handle).length;
    let length = markupLengths.get(handle);
    if (length === undefined) {
      const spans = parseMarkup(textString(world, handle), effectNames);
      length = spans.reduce((sum, span) => sum + span.text.length, 0);
      markupLengths.set(handle, length);
    }
    return length;
  };
  return (_world: World, dt: number) => {
    for (let i = 0, n = q.count(); i < n; i++) {
      const entity = q.seek(i);
      if (!writer.playing) continue;
      if (writer.duration > 0) {
        if (t.visibleRatio >= 1) continue;
        t.visibleRatio = Math.min(1, t.visibleRatio + dt / writer.duration);
        if (t.visibleRatio < 1) continue;
      } else {
        if (t.message) {
          throw new Error(
            `[text] entity ${entity}: a Typewriter on a message needs a duration; the length of the text depends on the player's language`,
          );
        }
        if (t.visibleCharacters < 0) continue;
        t.visibleCharacters += writer.speed * dt;
        if (t.visibleCharacters < lengthOf(t.text, t.markup)) continue;
        t.visibleCharacters = -1;
      }
      writer.playing = false;
      world.events.emit(TypewriterFinished, (ev) => {
        ev.entity = entity;
      });
    }
  };
}

/** Fonts, the `Text` contract, and the components for text in the world. `pixiText()` of `@takten/render-pixi` draws them. */
export function textPlugin(options: TextPluginOptions = {}): Plugin {
  const { stringBytes = DEFAULT_STRING_BYTES } = options;
  const effects = { ...BUILTIN_EFFECTS, ...options.effects };
  const effectNames = new Set(Object.keys(effects));
  const stringData = defineRawResource("TextStringData", stringBytes);
  return {
    name: "text",
    requires: ["assets"],
    build(b) {
      b.component(Text2D, Typewriter).event(TypewriterFinished).resource(stringData, TextStrings);
      provideText(b, options, (app, assets, fonts) => {
        const { world } = app;
        const strings = world.getResource(TextStrings);
        strings.attach(world.rawResource(stringData), world, handlesInUse(world));
        // Texts that are visuals have their strings in their own World: `pinText(app.presentation, ...)`.
        if (app.hasPresentation) {
          const shown = app.presentation;
          shown
            .getResource(TextStrings)
            .attach(shown.rawResource(stringData), shown, handlesInUse(shown));
        }
        const { messages } = options;
        let source: MessageSource | undefined;
        const lookup = messages && (() => (source ??= app.get(messages)));
        return new TextService(assets, fonts, effects, lookup, (text) =>
          strings.intern(text, true),
        );
      });
      b.system("postUpdate", "text.typewriter", (app) => typewriterSystem(app, effectNames));
    },
  };
}
