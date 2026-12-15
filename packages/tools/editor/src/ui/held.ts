import { useEffect, useRef } from "react";

import type { Drag } from "./numberField";

/** A change with a key is one step in the history, however long the key is held. */
export function useHeldKey<T>(onDrag: () => Drag<T>) {
  const held = useRef<{ readonly drag: Drag<T>; value: T } | null>(null);
  const end = (how: "commit" | "bail") => {
    const now = held.current;
    held.current = null;
    now?.drag[how]();
    return now !== null;
  };
  // A field that goes away does not hear that the key is let go.
  useEffect(() => () => void end("commit"), []);
  return {
    /** For each press, also the repeated ones. The first starts at `from`. */
    press(shown: T | undefined, from: T, change: (value: T) => T) {
      const next = change(held.current ? held.current.value : from);
      if (next === (held.current ? held.current.value : shown)) return;
      held.current ??= { drag: onDrag(), value: from };
      held.current.value = next;
      held.current.drag.update(next);
    },
    /** False if no key was held. */
    end,
  };
}
