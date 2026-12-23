import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import { useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

import { useHeldKey } from "./held";
import { withKey, withNewKey, type Key } from "./keys";
import type { Drag } from "./numberField";
import { shared } from "./shared";
import { color, radius } from "./tokens.stylex";

/** Half of a key, and what is free around the track for those at its edges. */
const KEY_RADIUS = 6;
/** Pixels the pointer has to move before a press on a key becomes a drag. */
const DRAG_START = 3;
/** Share of the track that an arrow key moves a key by. */
const ARROW = 0.01;

const styles = stylex.create({
  box: { padding: KEY_RADIUS, borderRadius: radius.control, backgroundColor: color.field },
  track: { position: "relative", touchAction: "none", userSelect: "none" },
  key: (left: string, top: string) => ({ left, top }),
  handle: {
    position: "absolute",
    width: 2 * KEY_RADIUS,
    height: 2 * KEY_RADIUS,
    marginInlineStart: -KEY_RADIUS,
    marginTop: -KEY_RADIUS,
    padding: 0,
    borderRadius: KEY_RADIUS,
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: color.accent,
    backgroundColor: color.raised,
    cursor: "default",
    touchAction: "none",
  },
  chosen: { backgroundColor: color.accent },
  readOnly: { borderColor: color.muted },
});

/** Keys from t = 0 to 1 that are dragged, moved with the arrow keys, added with a double click and removed. */
export function KeyTrack<K extends Key>({
  label,
  keys,
  chosen,
  readOnly,
  style,
  nameOf,
  topOf,
  move,
  create,
  onChoose,
  onChange,
  onDrag,
  children,
}: {
  readonly label: string;
  readonly keys: readonly K[];
  readonly chosen: number;
  readonly readOnly: boolean;
  readonly style?: StyleXStyles;
  nameOf(key: K): string;
  /** Place of a key as a share of the height. */
  topOf(key: K): number;
  /** The key after it went this share of the width to the right and of the height up. */
  move(key: K, right: number, up: number): K;
  /** A new key on the track. */
  create(t: number): K;
  onChoose(index: number): void;
  onChange(keys: readonly K[]): void;
  onDrag(): Drag<readonly K[]>;
  /** What is drawn behind the keys. */
  readonly children: ReactNode;
}) {
  const held = useHeldKey(onDrag);
  const track = useRef<HTMLDivElement>(null);
  const handles = useRef<(HTMLButtonElement | null)[]>([]);
  const press = useRef<{
    readonly pointer: number;
    readonly x: number;
    readonly y: number;
    /** What is dragged, and from where, once it is a drag. */
    drag: (Drag<readonly K[]> & { readonly from: readonly K[] }) | null;
  } | null>(null);

  const pointerMove = (event: PointerEvent, i: number) => {
    const at = press.current;
    if (at?.pointer !== event.pointerId || !track.current) return;
    const [dx, dy] = [event.clientX - at.x, event.clientY - at.y];
    if (!at.drag && Math.max(Math.abs(dx), Math.abs(dy)) < DRAG_START) return;
    // Not from the press: that takes the focus from a field, whose number arrives only after it.
    at.drag ??= { ...onDrag(), from: keys };
    const { from } = at.drag;
    const { width, height } = track.current.getBoundingClientRect();
    at.drag.update(withKey(from, i, move(from[i] as K, dx / width, -dy / height)));
  };
  const release = (event: PointerEvent, how: "commit" | "bail") => {
    if (press.current?.pointer === event.pointerId) end(how);
  };
  const end = (how: "commit" | "bail") => {
    const { drag } = press.current ?? {};
    press.current = null;
    drag?.[how]();
  };
  const remove = (i: number) => {
    if (keys.length === 1) return;
    const next = Math.min(i, keys.length - 2);
    onChoose(next);
    handles.current[next]?.focus();
    onChange(keys.toSpliced(i, 1));
  };
  const keyDown = (event: KeyboardEvent, i: number) => {
    const arrow = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, 1],
      ArrowDown: [0, -1],
    }[event.key];
    const isRemoving = event.key === "Delete" || event.key === "Backspace";
    const isDragging = press.current?.drag != null;
    const isEscape = event.key === "Escape" && (isDragging || held.end("bail"));
    if (!arrow && !isRemoving && !isEscape) return;
    // The same keys mean something else for the rest of the editor.
    event.preventDefault();
    event.stopPropagation();
    if (isEscape) return end("bail");
    if (readOnly || isDragging) return;
    if (!arrow) return remove(i);
    const [right, up] = arrow as [number, number];
    const by = ARROW * (event.shiftKey ? 10 : event.altKey ? 0.1 : 1);
    held.press(event.key, keys, keys, (last) =>
      withKey(last, i, move(last[i] as K, right * by, up * by)),
    );
  };
  return (
    <div {...stylex.props(styles.box)}>
      <div
        ref={track}
        role="group"
        aria-label={label}
        {...stylex.props(styles.track, style)}
        onDoubleClick={(event) => {
          if (readOnly || (event.target as Element).closest("button")) return;
          const { left, width } = event.currentTarget.getBoundingClientRect();
          const t = Math.min(1, Math.max(0, (event.clientX - left) / width));
          const added = withNewKey(keys, create(t));
          if (!added) return;
          onChoose(added.index);
          onChange(added.keys);
        }}
      >
        {children}
        {keys.map((key, i) => (
          <button
            key={i}
            ref={(element) => void (handles.current[i] = element)}
            type="button"
            aria-label={nameOf(key)}
            aria-pressed={i === chosen}
            {...stylex.props(
              styles.handle,
              styles.key(`${key.t * 100}%`, `${topOf(key) * 100}%`),
              readOnly && styles.readOnly,
              i === chosen && !readOnly && styles.chosen,
              shared.focus,
            )}
            onFocus={() => onChoose(i)}
            onPointerDown={(event) => {
              // One finger at a time.
              if (readOnly || event.button !== 0 || press.current) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              // Safari does not focus a button that is pressed, and Escape has to arrive here.
              event.currentTarget.focus();
              const { pointerId: pointer, clientX: x, clientY: y } = event;
              press.current = { pointer, x, y, drag: null };
            }}
            onPointerMove={(event) => pointerMove(event, i)}
            onPointerUp={(event) => release(event, "commit")}
            onPointerCancel={(event) => release(event, "bail")}
            onKeyDown={(event) => keyDown(event, i)}
            onKeyUp={held.release}
            onBlur={() => held.end("commit")}
          />
        ))}
      </div>
    </div>
  );
}
