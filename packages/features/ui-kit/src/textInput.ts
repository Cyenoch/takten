import type { ConfirmType, TextInputSession } from "@takten/platform";
import { caretAt, selectionRects, type TextRect } from "@takten/text";

import {
  batch,
  onCleanup,
  signal,
  type Reactive,
  Box,
  createInteraction,
  type BoxProps,
  For,
  useTouchSize,
  useUi,
  type UiNode,
  Text,
  textLayoutOf,
} from "@takten/ui";
import { DISABLED } from "./button";
import { useValue, type ValueProps } from "./value";
import { FOCUS_RING, NO_RING, onLayout } from "@takten/ui/compose";

const BLINK_SECONDS = 0.53;

export interface TextInputProps extends BoxProps, ValueProps<string> {
  readonly placeholder?: Reactive<string>;
  /** Enter adds a line. Default false. */
  readonly multiline?: boolean;
  /** Smallest height of a multiline field in lines; it grows up to `maxHeight`. Default 4. */
  readonly lines?: number;
  readonly maxLength?: number;
  /** Shows dots instead of the text. */
  readonly secret?: boolean;
  /** Label of the confirm key on phones. Default "done". */
  readonly confirmType?: ConfirmType;
  /** Enter, or the confirm key. The field closes unless it has several lines. */
  readonly onSubmit?: (value: string) => void;
}

/**
 * Text the player types. The platform's keyboard does the editing (IME, clipboard, the phone's own text box);
 * this shows the result, the caret and the selection.
 */
export function TextInput(props: TextInputProps): UiNode {
  const {
    value,
    onChange,
    placeholder,
    multiline = false,
    lines = 4,
    maxLength,
    secret = false,
    confirmType,
    onSubmit,
    ...rest
  } = props;
  const ui = useUi();
  const touch = useTouchSize();
  const current = useValue({ value, ...(onChange && { onChange }) });
  const editing = signal(false);
  const selection = signal({ start: 0, end: 0 });
  const interaction = createInteraction();
  const caretOn = signal(true);
  const shown = () => (secret ? "•".repeat(current.get().length) : current.get());
  let session: TextInputSession | undefined;
  let stopOutside: (() => void) | undefined;
  let releaseKeys: (() => void) | undefined;
  let blinkAt = 0;

  const select = (start: number, end: number) => {
    selection.set({ start, end });
    caretOn.set(true);
    blinkAt = ui.time + BLINK_SECONDS;
  };

  /** Must run inside the raw input event: iOS opens its keyboard only then. */
  const open = (node: UiNode) => {
    if (session) return;
    const { scale } = ui.viewport.peek();
    const r = ui.rectOf(node);
    const start = current.get();
    select(start.length, start.length);
    const opened = ui.openTextInput(
      {
        value: start,
        multiline,
        ...(maxLength !== undefined && { maxLength }),
        ...(confirmType && { confirmType }),
        rect: { x: r.x * scale, y: r.y * scale, width: r.width * scale, height: r.height * scale },
      },
      (event) =>
        batch(() => {
          switch (event.type) {
            case "value":
              if (event.value !== current.get()) current.set(event.value);
              // Phones edit in a box of their own and never report a caret.
              select(event.value.length, event.value.length);
              break;
            case "selection":
              select(event.start, event.end);
              break;
            case "composition":
              break;
            case "confirm":
              onSubmit?.(event.value);
              if (!multiline) session?.close();
              break;
            case "close":
              session = undefined;
              stopOutside?.();
              releaseKeys?.();
              editing.set(false);
              if (event.error) {
                throw new Error("[ui] the keyboard could not be opened", { cause: event.error });
              }
          }
        }),
    );
    session = opened;
    releaseKeys = ui.holdKeys();
    editing.set(true);
    stopOutside = ui.dismissable({
      node,
      anchor: undefined,
      dismiss: () => session?.close(),
      swallow: false,
    });
  };
  onCleanup(() => session?.close());
  onCleanup(
    ui.onFrame(() => {
      if (!editing.peek() || ui.time < blinkAt) return;
      caretOn.update((on) => !on);
      blinkAt = ui.time + BLINK_SECONDS;
    }),
  );

  // The layout of the text is only known after layout, so the caret follows from there.
  const caret = signal<TextRect>({ x: 0, y: 0, width: 2, height: 0 });
  const bars = signal<readonly TextRect[]>([]);
  const shift = signal({ x: 0, y: 0 });
  const place = (rect: () => TextRect): BoxProps => ({
    position: "absolute",
    left: () => rect().x,
    top: () => rect().y,
    width: () => rect().width,
    height: () => rect().height,
  });
  const label = Text(shown, { textWrap: multiline ? "stable" : "none" });
  const content = Box(
    {
      x: () => shift().x,
      y: () => shift().y,
      // As long as its line, which must not make the field wider.
      ...(!multiline && { position: "absolute", left: 0, top: 0 }),
    },
    [
      For(bars, (bar) => Box({ ...place(bar), background: "focus/35" }), {
        by: (bar) => `${bar.y}:${bar.x}`,
        animate: false,
      }),
      label,
      Box({
        ...place(caret),
        background: "text",
        opacity: () => (editing() && caretOn() ? 1 : 0),
      }),
    ],
  );
  const view = Box({ overflow: "hidden", display: "stack", ...(multiline && { grow: 1 }) }, [
    // Keeps the height of an empty field.
    Text("\n".repeat(multiline ? lines - 1 : 0)),
    content,
    Text(placeholder ?? "", {
      position: "absolute",
      left: 0,
      right: 0,
      top: 0,
      color: "textMuted",
      textOverflow: "ellipsis",
      textWrap: "none",
      opacity: () => (current.get() === "" ? 1 : 0),
    }),
  ]);
  const sameBar = (a: TextRect, b: TextRect) =>
    a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  onCleanup(
    onLayout(ui, () => {
      const layout = textLayoutOf(label);
      const { start, end } = selection.peek();
      const at = caretAt(layout, end);
      const next = { x: at.x, y: at.y, width: 2, height: at.height };
      if (!sameBar(caret.peek(), next)) caret.set(next);
      const marked = editing.peek() ? selectionRects(layout, start, end) : [];
      const old = bars.peek();
      if (marked.length !== old.length || marked.some((b, i) => !sameBar(b, old[i] as TextRect))) {
        bars.set(marked);
      }
      const into = (from: number, size: number, offset: number, room: number) => {
        if (!editing.peek()) return 0;
        if (from + offset < 0) return -from;
        return from + size + offset > room ? room - from - size : offset;
      };
      const before = shift.peek();
      const x = multiline ? 0 : into(next.x, next.width, before.x, view.box.width);
      const y = into(next.y, next.height, before.y, Math.max(view.box.height, next.height));
      if (x !== before.x || y !== before.y) shift.set({ x, y });
    }),
  );

  const field: UiNode = Box(
    {
      role: "textbox",
      minHeight: 44,
      leastSize: () => touch(0),
      minWidth: 160,
      paddingX: 14,
      paddingY: 10,
      justify: multiline ? "start" : "center",
      radius: "md",
      background: "sunken",
      borderWidth: 1,
      transition: "fast",
      borderColor: () => (editing() ? "focus" : interaction.hovered() ? "text" : "borderStrong"),
      disabledStyle: DISABLED,
      ...rest,
      style: [
        NO_RING,
        () => (editing() || interaction.focused() ? FOCUS_RING : {}),
        rest.style,
      ].flat(),
      interaction,
      onPress() {
        open(field);
        rest.onPress?.();
      },
      onType() {
        open(field);
        rest.onType?.();
      },
    },
    view,
  );
  field.valueText = shown;
  return field;
}
