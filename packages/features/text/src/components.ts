import {
  NULL_ENTITY,
  bool,
  defineComponent,
  defineEvent,
  f32,
  f64,
  i32,
  u16,
  u32,
  u8,
  type EntityId,
  type ReadonlyCursor,
  type World,
} from "@takten/ecs";

import type { TextApi, TextLayout } from "./contract";
import { NO_TEXT, internText, textString } from "./strings";

export const TextAlignment = {
  Start: 0,
  Center: 1,
  End: 2,
  Justify: 3,
  Left: 4,
  Right: 5,
} as const;
export const TextDirection = { Auto: 0, LeftToRight: 1, RightToLeft: 2 } as const;
export const TextWrap = { Word: 0, Char: 1, None: 2 } as const;
export const TextOverflow = { Visible: 0, Clip: 1, Ellipsis: 2, EllipsisWord: 3 } as const;

/** Text at the entity's transform. The entity needs `addTransform`. Lengths are in world units. */
export const Text2D = defineComponent("Text2D", {
  /** Set it with `setText` or `setMessage`, or to a handle from `internText` / `pinText`. */
  text: f64(0),
  /**
   * `text` is a message key, looked up in the player's language when the text is drawn, so players with different
   * languages keep the same state. Needs `textPlugin({ messages })`.
   */
  message: bool(false),
  /** Handle of the message's parameters as JSON, or 0 for none. */
  params: f64(0),
  /** The string is markup, see `parseMarkup`. */
  markup: bool(false),
  /** Handle from `assets.asset("font", path)`; 0 is the default font. */
  font: u32(0),
  size: f32(24),
  bold: bool(false),
  italic: bool(false),
  /** Every digit takes the same width. */
  tabularNumbers: bool(false),
  /** Multiple of `size`. */
  lineHeight: f32(1.25),
  letterSpacing: f32(0),
  paragraphSpacing: f32(0),
  /** 0: no limit. */
  maxWidth: f32(0),
  /** 0: no limit. */
  maxLines: u16(0),
  /** `TextAlignment`. */
  align: u8(TextAlignment.Start),
  /** `TextDirection`. */
  direction: u8(TextDirection.Auto),
  /** `TextWrap`. */
  wrap: u8(TextWrap.Word),
  /** `TextOverflow`. */
  overflow: u8(TextOverflow.Visible),
  /** Point of the text box that sits on the transform: 0 is left / top, 1 is right / bottom. */
  anchorX: f32(0.5),
  anchorY: f32(0.5),
  /** Characters shown, as UTF-16 units of the string without markup; negative shows everything. */
  visibleCharacters: f64(-1),
  /** Part of the characters shown, 0 to 1, as well. Unlike a number of characters it does not depend on the language. */
  visibleRatio: f32(1),
  /** 0xRRGGBB. */
  color: u32(0xffffff),
  alpha: f32(1),
  /** How far the outline reaches out of the characters; 0 for none. */
  outlineWidth: f32(0),
  outlineColor: u32(0x000000),
  shadowX: f32(0),
  shadowY: f32(0),
  shadowColor: u32(0x000000),
  /** 0 for no shadow. The outline casts one too. */
  shadowAlpha: f32(0),
  /** `layers.index(name)`. */
  layer: u8(0),
  /** Higher is in front, within the layer. Ties are drawn in entity slot order. */
  zIndex: i32(0),
  visible: bool(true),
});

/**
 * Reveals `Text2D` character by character. Set `Text2D.visibleCharacters` to 0 to start from the beginning, or
 * `visibleRatio` with a `duration`.
 */
export const Typewriter = defineComponent(
  "Typewriter",
  {
    /** Characters per simulated second. */
    speed: f32(30),
    /**
     * Simulated seconds for the whole text, raising `Text2D.visibleRatio` instead; 0 uses `speed`. Messages need it,
     * because their length depends on the player's language.
     */
    duration: f32(0),
    /** Turns false by itself when everything is shown. */
    playing: bool(true),
  },
  { storage: "sparse", capacity: 256 },
);

/** A `Typewriter` showed the last character. Sent in `postUpdate`. */
export const TypewriterFinished = defineEvent(
  "TypewriterFinished",
  () => ({ entity: NULL_ENTITY }),
  (ev) => {
    ev.entity = NULL_ENTITY;
  },
);

/** Simulation state: call it from systems and setup code. */
export function setText(world: World, e: EntityId, text: string): void {
  world.setField(e, Text2D, "text", internText(world, text));
  world.setField(e, Text2D, "message", false);
  world.setField(e, Text2D, "params", NO_TEXT);
}

export type MessageParams = Readonly<Record<string, string | number>>;

/** Shows the message `key` in the player's language. Simulation state: call it from systems and setup code. */
export function setMessage(
  world: World,
  e: EntityId,
  key: string,
  params: MessageParams = {},
): void {
  // Sorted, so the same parameters give the same handle and state hash.
  const entries = Object.entries(params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name, value] of entries) {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error(`[text] message "${key}": parameter "${name}" is ${value}`);
    }
  }
  world.setField(e, Text2D, "text", internText(world, key));
  world.setField(e, Text2D, "message", true);
  const json = entries.length > 0 ? JSON.stringify(Object.fromEntries(entries)) : "";
  world.setField(e, Text2D, "params", internText(world, json));
}

/** The string of a `Text2D`, or the key of its message. */
export const getText = (world: World, e: EntityId): string =>
  textString(world, world.getField(e, Text2D, "text"));

const ALIGN = ["start", "center", "end", "justify", "left", "right"] as const;
const DIRECTION = ["auto", "ltr", "rtl"] as const;
const WRAP = ["word", "char", "none"] as const;
const OVERFLOW = ["visible", "clip", "ellipsis", "ellipsis-word"] as const;

type Text2DFields = ReadonlyCursor<(typeof Text2D)["schema"]>;

/** The layout a `Text2D` is drawn with, e.g. to fit a speech bubble around it. Presentation only: it depends on the font. */
export function layoutText2D(api: TextApi, world: World, t: Text2DFields): TextLayout {
  return layoutFields(api, textString(world, t.text), textString(world, t.params), t);
}

/** The same for a string and parameters (JSON, or "") that are in no World, e.g. those of a scene file. */
export function layoutFields(
  api: TextApi,
  text: string,
  json: string,
  t: Omit<Text2DFields, "text" | "params" | "layer">,
): TextLayout {
  const params = json === "" ? {} : (JSON.parse(json) as MessageParams);
  return api.layout(
    t.message ? api.message(text, params) : text,
    {
      font: t.font,
      size: t.size,
      lineHeight: t.lineHeight,
      letterSpacing: t.letterSpacing,
      weight: t.bold ? "bold" : "normal",
      italic: t.italic,
      tabularNumbers: t.tabularNumbers,
    },
    t.maxWidth > 0 ? t.maxWidth : undefined,
    {
      align: ALIGN[t.align] ?? "start",
      direction: DIRECTION[t.direction] ?? "auto",
      wrap: WRAP[t.wrap] ?? "word",
      overflow: OVERFLOW[t.overflow] ?? "visible",
      maxLines: t.maxLines,
      paragraphSpacing: t.paragraphSpacing,
      markup: t.markup,
    },
  );
}
