import { parseTexturePath } from "@takten/assets";
import { parseColor as parseRgba } from "@takten/math";

import type { TextAlign, TextGradient } from "./contract";
import { lastIndexWhere } from "./lastIndex";

/** One `[ul]`, `[ol]` or `[indent]`; every line in it is an item. Compared by identity. */
export interface ListTag {
  readonly kind: "ul" | "ol" | "indent";
  readonly bullet?: string;
  /** Numbering of `[ol type=a]`. */
  readonly type?: "1" | "a" | "A" | "i" | "I";
  readonly start?: number;
}

export interface TableTag {
  readonly columns: number;
  /** Logical pixels between the edge of a cell and its text. */
  readonly padding?: number;
  readonly background?: number;
  readonly border?: number;
  readonly align?: TextAlign;
}

/** One `[cell]`. Compared by identity. */
export interface CellTag {
  readonly table: TableTag;
  /** Share of the width the table leaves over. */
  readonly expand?: number;
  readonly background?: number;
  readonly border?: number;
}

const ROMAN = [
  ["m", 1000],
  ["cm", 900],
  ["d", 500],
  ["cd", 400],
  ["c", 100],
  ["xc", 90],
  ["l", 50],
  ["xl", 40],
  ["x", 10],
  ["ix", 9],
  ["v", 5],
  ["iv", 4],
  ["i", 1],
] as const;

function roman(n: number): string {
  let rest = n;
  let text = "";
  for (const [digits, value] of ROMAN) {
    while (rest >= value) {
      text += digits;
      rest -= value;
    }
  }
  return text;
}

/** a, b, … z, aa, ab, … */
function letters(n: number): string {
  let rest = n;
  let text = "";
  while (rest > 0) {
    text = String.fromCharCode(97 + ((rest - 1) % 26)) + text;
    rest = Math.floor((rest - 1) / 26);
  }
  return text;
}

/** What stands in front of item `count` (from 1) of a list. */
export function listMarker(list: ListTag, count: number): string {
  if (list.kind === "indent") return "";
  if (list.kind === "ul") return list.bullet ?? "•";
  const n = (list.start ?? 1) + count - 1;
  const { type = "1" } = list;
  const isLetters = type.toLowerCase() === "a";
  // Roman numerals end at 3999, and letters need a number that is still exact.
  if (type === "1" || n > (isLetters ? Number.MAX_SAFE_INTEGER : 3999)) return `${n}.`;
  const text = isLetters ? letters(n) : roman(n);
  return `${type === "A" || type === "I" ? text.toUpperCase() : text}.`;
}

export interface SpanStyle {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly strike?: boolean;
  readonly color?: number;
  readonly alpha?: number;
  readonly background?: number;
  readonly size?: number;
  /** Path of a font asset. */
  readonly font?: string;
  readonly link?: string;
  readonly hint?: string;
  readonly outline?: { readonly color: number; readonly width: number };
  readonly gradient?: TextGradient;
  readonly align?: TextAlign;
  /** The lists around it, outermost first. */
  readonly lists?: readonly ListTag[];
  /** The table cells around it, outermost first. */
  readonly cells?: readonly CellTag[];
  readonly effects?: readonly {
    readonly name: string;
    readonly args: Readonly<Record<string, number>>;
  }[];
}

export interface TextSpan extends SpanStyle {
  readonly text: string;
  /** Size in logical pixels. The default is one font size high, as wide as the shape of the path's region asks for. */
  readonly image?: { readonly path: string; readonly width?: number; readonly height?: number };
  /** Inline icon token parsed from `[icon=name]`. */
  readonly icon?: { readonly name: string; readonly size?: number; readonly color?: number };
  /** Inline key hint parsed from `[key=action]`. */
  readonly keyHint?: { readonly action: string; readonly fallback?: string };
  /** The tab or newline after a table cell, so copied text keeps its columns. */
  readonly separator?: true;
}

/** Stands for an inline image in the plain text, so every image takes one offset. */
export const IMAGE_CHAR = "\ufffc";

const COLORS: Readonly<Record<string, number>> = {
  black: 0x000000,
  white: 0xffffff,
  gray: 0x808080,
  red: 0xff0000,
  orange: 0xffa500,
  yellow: 0xffff00,
  green: 0x00ff00,
  cyan: 0x00ffff,
  blue: 0x0000ff,
  purple: 0x800080,
  pink: 0xffc0cb,
};

function parseColor(
  value: string,
): { readonly color: number; readonly alpha?: number } | undefined {
  if (Object.hasOwn(COLORS, value)) return { color: COLORS[value] as number };
  const hex = /^#([\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i.exec(value)?.[1];
  if (hex === undefined) return undefined;
  const full = hex.length <= 4 ? hex.replace(/./g, "$&$&") : hex;
  const rgba = parseRgba(`#${full}`);
  const color = rgba >>> 8;
  return full.length === 8 ? { color, alpha: (rgba & 0xff) / 255 } : { color };
}

const positive = (value: string | undefined): number | undefined => {
  const n = Number(value);
  return value !== undefined && value !== "" && n > 0 && Number.isFinite(n) ? n : undefined;
};

interface Tag {
  readonly name: string;
  /** What follows "=" right after the name. */
  readonly value: string;
  readonly args: Readonly<Record<string, string>>;
}

const FLAGS: Readonly<Record<string, SpanStyle>> = {
  b: { bold: true },
  i: { italic: true },
  u: { underline: true },
  s: { strike: true },
  left: { align: "left" },
  center: { align: "center" },
  right: { align: "right" },
  justify: { align: "justify" },
  start: { align: "start" },
  end: { align: "end" },
};

/** The style a tag turns on, or undefined when it is not a valid tag. */
function tagStyle({ name, value, args }: Tag, effects: ReadonlySet<string>): SpanStyle | undefined {
  if (Object.hasOwn(FLAGS, name)) return value === "" ? FLAGS[name] : undefined;
  if (name === "color") return parseColor(value);
  if (name === "bgcolor") {
    const parsed = parseColor(value);
    return parsed && { background: parsed.color };
  }
  if (name === "size") {
    const size = positive(value);
    return size === undefined ? undefined : { size };
  }
  if (name === "font") return value === "" ? undefined : { font: value };
  if (name === "link") return value === "" ? undefined : { link: value };
  if (name === "hint") return value === "" ? undefined : { hint: value };
  if (name === "outline") {
    const color = parseColor(value)?.color;
    const width = args.width === undefined ? 2 : positive(args.width);
    return color === undefined || width === undefined ? undefined : { outline: { color, width } };
  }
  if (name === "gradient") {
    const comma = value.indexOf(",");
    if (comma <= 0 || comma >= value.length - 1 || value.indexOf(",", comma + 1) !== -1) {
      return undefined;
    }
    const from = parseColor(value.slice(0, comma).trim())?.color;
    const to = parseColor(value.slice(comma + 1).trim())?.color;
    if (from === undefined || to === undefined) return undefined;
    const rawDir = (args.dir ?? args.direction)?.toLowerCase();
    const direction =
      rawDir === undefined || rawDir === "v" || rawDir === "vertical"
        ? "vertical"
        : rawDir === "h" || rawDir === "horizontal"
          ? "horizontal"
          : undefined;
    return direction === undefined ? undefined : { gradient: { from, to, direction } };
  }
  if (!effects.has(name) || value !== "") return undefined;
  const numbers: Record<string, number> = {};
  for (const [key, text] of Object.entries(args)) {
    const n = Number(text);
    if (text === "" || !Number.isFinite(n)) return undefined;
    numbers[key] = n;
  }
  return { effects: [{ name, args: numbers }] };
}

function imageSpan({ value, args }: Tag): TextSpan["image"] {
  try {
    parseTexturePath(value);
  } catch {
    // Not a texture path, so not a tag: like every other invalid tag it is shown as written.
    return undefined;
  }
  const width = positive(args.width);
  const height = positive(args.height);
  return {
    path: value,
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
  };
}

function iconSpan({ value, args }: Tag): TextSpan["icon"] {
  if (value === "") return undefined;
  const size = args.size === undefined ? null : positive(args.size);
  const color = optionalColor(args.color);
  if (size === undefined || color === undefined) return undefined;
  return {
    name: value,
    ...(size !== null && { size }),
    ...(color !== null && { color }),
  };
}

const VALUE = `"[^"]*"|[^\\s\\]"]*`;
const TAG = new RegExp(
  `\\[(/?)([a-z][\\w-]*)(?:=(${VALUE}))?((?:\\s+[a-z][\\w-]*=(?:${VALUE}))*)\\s*\\]`,
  "gi",
);
const ARGUMENT = new RegExp(`([a-z][\\w-]*)=(${VALUE})`, "gi");
const unquote = (value: string): string => value.replace(/^"|"$/g, "");
const INSERTED: Readonly<Record<string, string>> = { br: "\n", lb: "[", rb: "]" };

const isListType = (type: string): type is NonNullable<ListTag["type"]> => /^[1aAiI]$/.test(type);
/** Undefined for a value that is there but not valid. */
const optionalColor = (value: string | undefined): number | null | undefined =>
  value === undefined ? null : parseColor(value)?.color;

function listTag({ name, value, args }: Tag): ListTag | undefined {
  if (value !== "") return undefined;
  if (name === "indent" || name === "ul") {
    return { kind: name, ...(args.bullet !== undefined && { bullet: args.bullet }) };
  }
  const { type = "1" } = args;
  const start = args.start === undefined ? 1 : positive(args.start);
  if (!isListType(type) || start === undefined || !Number.isInteger(start)) return undefined;
  return { kind: "ol", type, start };
}

/** Background, border and one size of `[table]` and `[cell]`; undefined when one of them is not valid. */
function boxArgs({ args }: Tag, sizeName: "padding" | "expand") {
  const background = optionalColor(args.bgcolor);
  const border = optionalColor(args.border);
  const size = args[sizeName] === undefined ? null : Number(args[sizeName]);
  if (background === undefined || border === undefined) return undefined;
  if (size !== null && !(size >= 0 && Number.isFinite(size))) return undefined;
  return {
    ...(background !== null && { background }),
    ...(border !== null && { border }),
    ...(size !== null && { [sizeName]: size }),
  };
}

interface Open {
  readonly name: string;
  readonly style: SpanStyle;
  readonly table?: TableTag;
}

/** Collects spans while tags open and close. */
class MarkupBuilder {
  readonly spans: TextSpan[] = [];
  private readonly open: Open[] = [];
  private readonly cellCounts = new Map<TableTag, number>();
  private style: SpanStyle = {};
  private text = "";
  /** Nothing stands on the current line yet. */
  private lineStart = true;
  /** A block ended: the next text starts a new line. */
  private lineDue = false;
  /** The newline right after a block tag belongs to the tag. */
  private skipNewline = false;

  constructor(private readonly effects: ReadonlySet<string>) {}

  write(source: string): void {
    let added = source;
    if (added === "") return;
    if (this.open.at(-1)?.table) {
      // Between the cells of a table: layout of the markup, unless somebody forgot [cell].
      if (added.trim() === "") return;
      this.openCell({ name: "cell", value: "", args: {} });
    }
    if (this.skipNewline || this.lineDue) {
      const newline = /^\r?\n/.exec(added)?.[0] ?? "";
      added = added.slice(newline.length);
      if (this.lineDue) this.append("\n");
      this.skipNewline = false;
      this.lineDue = false;
    }
    this.append(added);
  }

  tag(tag: Tag, closing: boolean): boolean {
    if (closing)
      return tag.value === "" && Object.keys(tag.args).length === 0 && this.close(tag.name);
    const { name, value, args } = tag;
    if (Object.hasOwn(INSERTED, name) && value === "" && Object.keys(args).length === 0) {
      this.write(INSERTED[name] as string);
      return true;
    }
    if (name === "img") return this.image(tag);
    if (name === "icon") return this.icon(tag);
    if (name === "key") return this.key(tag);
    if (name === "ul" || name === "ol" || name === "indent") return this.openList(tag);
    if (name === "table") return this.openTable(tag);
    if (name === "cell") return this.openCell(tag);
    const style = tagStyle(tag, this.effects);
    if (style) this.push({ name, style });
    return style !== undefined;
  }

  finish(): TextSpan[] {
    while (this.open.some((o) => o.name === "table")) this.close("table");
    this.flush();
    return this.spans;
  }

  private append(text: string): void {
    if (text === "") return;
    this.text += text;
    this.lineStart = text.endsWith("\n");
  }

  private flush(): void {
    if (this.text !== "") this.spans.push({ ...this.style, text: this.text });
    this.text = "";
  }

  private push(open: Open): void {
    this.open.push(open);
    this.restyle();
  }

  private restyle(): void {
    this.flush();
    let style: SpanStyle = {};
    for (const { style: s } of this.open) {
      const effects = [...(style.effects ?? []), ...(s.effects ?? [])];
      // A cell starts afresh: the lists around its table do not number its lines.
      const lists = s.cells ? [] : [...(style.lists ?? []), ...(s.lists ?? [])];
      const cells = [...(style.cells ?? []), ...(s.cells ?? [])];
      const { lists: _l, cells: _c, effects: _e, ...rest } = { ...style, ...s };
      style = {
        ...rest,
        ...(effects.length > 0 && { effects }),
        ...(lists.length > 0 && { lists }),
        ...(cells.length > 0 && { cells }),
      };
    }
    this.style = style;
  }

  private settleInline(): void {
    // Settles lines and cells exactly as text would without writing IMAGE_CHAR into plain text.
    this.write(IMAGE_CHAR);
    this.text = this.text.slice(0, -IMAGE_CHAR.length);
    this.flush();
  }

  private image(tag: Tag): boolean {
    const image = imageSpan(tag);
    if (!image) return false;
    this.settleInline();
    this.spans.push({ ...this.style, text: IMAGE_CHAR, image });
    return true;
  }

  private icon(tag: Tag): boolean {
    const icon = iconSpan(tag);
    if (!icon) return false;
    this.settleInline();
    this.spans.push({ ...this.style, text: IMAGE_CHAR, icon });
    return true;
  }

  private key(tag: Tag): boolean {
    if (tag.value === "") return false;
    const fallback = tag.args.fallback;
    this.settleInline();
    this.spans.push({
      ...this.style,
      text: fallback ?? tag.value,
      keyHint: { action: tag.value, ...(fallback !== undefined && { fallback }) },
    });
    return true;
  }

  private startBlock(): void {
    if (this.lineDue || !this.lineStart) this.append("\n");
    this.lineDue = false;
  }

  private openList(tag: Tag): boolean {
    const list = listTag(tag);
    if (!list) return false;
    if (this.open.at(-1)?.table) this.openCell({ name: "cell", value: "", args: {} });
    this.startBlock();
    this.push({ name: tag.name, style: { lists: [list] } });
    this.skipNewline = true;
    return true;
  }

  private openTable(tag: Tag): boolean {
    const columns = Number(tag.value);
    const box = boxArgs(tag, "padding");
    if (!Number.isInteger(columns) || columns < 1 || columns > 64 || !box) return false;
    if (this.open.at(-1)?.table) this.openCell({ name: "cell", value: "", args: {} });
    this.startBlock();
    const { align } = this.style;
    const table: TableTag = { columns, ...box, ...(align && { align }) };
    this.cellCounts.set(table, 0);
    this.push({ name: "table", style: {}, table });
    return true;
  }

  private openCell(tag: Tag): boolean {
    if (this.open[this.wall()]?.name === "cell") this.close("cell");
    const table = this.open.at(-1)?.table;
    const box = boxArgs(tag, "expand");
    if (!table || tag.value !== "" || !box) return false;
    this.push({ name: "cell", style: { cells: [{ table, ...box }] } });
    this.lineStart = true;
    this.skipNewline = true;
    return true;
  }

  /** The innermost open cell or table: tags cannot reach out of it. */
  private wall(): number {
    return lastIndexWhere(this.open, (o) => o.table !== undefined || o.name === "cell");
  }

  private close(name: string): boolean {
    const at = lastIndexWhere(this.open, (o) => o.name === name);
    if (at < 0) return false;
    const isList = this.open[at]?.style.lists !== undefined;
    const wall = this.wall();
    if (at < wall && name !== "table" && name !== "cell") return false;
    if (name === "table") {
      if (wall > at) this.close("cell");
      this.endTable(this.open[at]?.table as TableTag);
      this.flush();
      this.open.length = at;
    } else if (name === "cell") {
      this.endCell(at);
    } else {
      if (isList) this.endList();
      this.open.splice(at, 1);
    }
    this.restyle();
    return true;
  }

  private endList(): void {
    this.text = this.text.replace(/\r?\n$/, "");
    this.skipNewline = false;
    this.lineDue = true;
    this.lineStart = false;
  }

  private endCell(at: number): void {
    this.text = this.text.replace(/\r?\n$/, "");
    this.lineDue = false;
    this.skipNewline = false;
    this.flush();
    this.open.length = at + 1;
    this.restyle();
    const { table } = (this.style.cells as readonly CellTag[]).at(-1) as CellTag;
    const count = (this.cellCounts.get(table) as number) + 1;
    this.cellCounts.set(table, count);
    const text = count % table.columns === 0 ? "\n" : "\t";
    this.spans.push({ ...this.style, text, separator: true });
    this.open.length = at;
  }

  private endTable(table: TableTag): void {
    const last = this.spans.at(-1);
    // A row that is not full ends as well.
    if (last?.separator && last.cells?.at(-1)?.table === table) {
      this.spans[this.spans.length - 1] = { ...last, text: "\n" };
    }
    this.lineStart = true;
    this.lineDue = false;
    this.skipNewline = true;
  }
}

/**
 * Parses `[b]`, `[i]`, `[u]`, `[s]`, `[color=#f80]`, `[bgcolor=#000]`, `[outline=#000 width=2]`, `[size=24]`, `[font=path]`, `[link=id]`,
 * `[hint="some text"]`, `[left]` / `[center]` / `[right]` / `[justify]`, `[img=path width=32 height=32]`, `[br]`, `[lb]`, `[rb]`,
 * `[ul]`, `[ol type=a]` and `[indent]` with one item per line, `[table=2]` with `[cell]`, and the given effects.
 *
 * Anything that is not a valid tag is ordinary text, so a typo shows up on screen and a player's name cannot break a message.
 * Tags still open at the end close there. Plain string work only: simulation code gets the same answer on every engine.
 */
export function parseMarkup(markup: string, effects: ReadonlySet<string> = new Set()): TextSpan[] {
  const builder = new MarkupBuilder(effects);
  let end = 0;
  for (const match of markup.matchAll(TAG)) {
    const [source, slash, name = "", value = "", rest = ""] = match;
    builder.write(markup.slice(end, match.index));
    end = match.index + source.length;
    const args: Record<string, string> = {};
    for (const [, key = "", arg = ""] of rest.matchAll(ARGUMENT)) args[key] = unquote(arg);
    const tag = { name: name.toLowerCase(), value: unquote(value), args };
    if (!builder.tag(tag, slash === "/")) builder.write(source);
  }
  builder.write(markup.slice(end));
  return builder.finish();
}

/** Makes text from outside (a player's name) safe to put into markup. */
export const escapeMarkup = (text: string): string => text.replace(/\[/g, "[lb]");
