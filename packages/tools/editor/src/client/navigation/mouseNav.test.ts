import { describe, expect, test } from "bun:test";

import { bindMouseNavigation } from "./mouseNav";

type ListenerEntry = {
  readonly fn: (event: unknown) => void;
  readonly capture: boolean;
};

function createFakeEventTarget() {
  const listeners = new Map<string, ListenerEntry[]>();
  return {
    listeners,
    addEventListener(
      type: string,
      fn: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) {
      const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
      const list = listeners.get(type) ?? [];
      list.push({ fn: fn as (event: unknown) => void, capture });
      listeners.set(type, list);
    },
    removeEventListener(
      type: string,
      fn: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ) {
      const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn || entry.capture !== capture),
      );
    },
    dispatch(type: string, event: unknown, captureOnly?: boolean) {
      for (const entry of (listeners.get(type) ?? []).slice()) {
        if (captureOnly !== undefined && entry.capture !== captureOnly) continue;
        entry.fn(event);
      }
    },
  };
}

function createFakePage() {
  const win = createFakeEventTarget();
  const doc = createFakeEventTarget();
  const page = {
    hidden: false,
    defaultView: win as unknown as Window,
    addEventListener: doc.addEventListener,
    removeEventListener: doc.removeEventListener,
  } as unknown as Document;

  const emitMouse = (type: "mousedown" | "mouseup" | "auxclick", button: number) => {
    let prevented = false;
    let stopped = false;
    const event = {
      button,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
    } as unknown as MouseEvent;
    doc.dispatch(type, event, true);
    return { prevented, stopped };
  };

  return { page, doc, win, emitMouse };
}

describe("bindMouseNavigation", () => {
  test("prevents default and stops propagation on mousedown, mouseup, and auxclick in capture phase, firing once on matching mouseup", () => {
    const { page, doc, emitMouse } = createFakePage();
    let backCount = 0;
    let forwardCount = 0;

    const unbind = bindMouseNavigation(page, {
      back: () => {
        backCount += 1;
      },
      forward: () => {
        forwardCount += 1;
      },
    });

    expect(doc.listeners.get("mousedown")?.[0]?.capture).toBe(true);
    expect(doc.listeners.get("mouseup")?.[0]?.capture).toBe(true);
    expect(doc.listeners.get("auxclick")?.[0]?.capture).toBe(true);

    // Button 3 (Back)
    const down3 = emitMouse("mousedown", 3);
    expect(down3).toEqual({ prevented: true, stopped: true });
    expect(backCount).toBe(0);

    const up3 = emitMouse("mouseup", 3);
    expect(up3).toEqual({ prevented: true, stopped: true });
    expect(backCount).toBe(1);
    expect(forwardCount).toBe(0);

    const aux3 = emitMouse("auxclick", 3);
    expect(aux3).toEqual({ prevented: true, stopped: true });
    expect(backCount).toBe(1);

    // Button 4 (Forward)
    expect(emitMouse("mousedown", 4)).toEqual({ prevented: true, stopped: true });
    expect(emitMouse("mouseup", 4)).toEqual({ prevented: true, stopped: true });
    expect(emitMouse("auxclick", 4)).toEqual({ prevented: true, stopped: true });
    expect(backCount).toBe(1);
    expect(forwardCount).toBe(1);

    // Regular buttons (left/middle/right) are never intercepted.
    for (const button of [0, 1, 2]) {
      expect(emitMouse("mousedown", button)).toEqual({ prevented: false, stopped: false });
      expect(emitMouse("mouseup", button)).toEqual({ prevented: false, stopped: false });
      expect(emitMouse("auxclick", button)).toEqual({ prevented: false, stopped: false });
    }
    expect(backCount).toBe(1);
    expect(forwardCount).toBe(1);

    unbind();
  });

  test("disarms on window blur, visibilitychange, or mismatching buttons without skipping browser prevention", () => {
    const { page, doc, win, emitMouse } = createFakePage();
    let backCount = 0;
    let forwardCount = 0;

    const unbind = bindMouseNavigation(page, {
      back: () => {
        backCount += 1;
      },
      forward: () => {
        forwardCount += 1;
      },
    });

    // Window blur resets armedButton.
    emitMouse("mousedown", 3);
    win.dispatch("blur", {});
    expect(emitMouse("mouseup", 3)).toEqual({ prevented: true, stopped: true });
    expect(backCount).toBe(0);

    // Document hidden resets armedButton.
    emitMouse("mousedown", 4);
    (page as unknown as { hidden: boolean }).hidden = true;
    doc.dispatch("visibilitychange", {});
    expect(emitMouse("mouseup", 4)).toEqual({ prevented: true, stopped: true });
    expect(forwardCount).toBe(0);

    // Mismatching mouseup without matching mousedown does not fire.
    emitMouse("mousedown", 3);
    expect(emitMouse("mouseup", 4)).toEqual({ prevented: true, stopped: true });
    expect(backCount).toBe(0);
    expect(forwardCount).toBe(0);

    // Left click between side mousedown and side mouseup disarms.
    emitMouse("mousedown", 3);
    emitMouse("mousedown", 0);
    expect(emitMouse("mouseup", 3)).toEqual({ prevented: true, stopped: true });
    expect(backCount).toBe(0);

    unbind();
  });

  test("suppresses navigation when isBlocked() is true while still blocking browser back/forward", () => {
    const { page, emitMouse } = createFakePage();
    let blocked = true;
    let backCount = 0;
    let forwardCount = 0;

    const unbind = bindMouseNavigation(page, {
      back: () => {
        backCount += 1;
      },
      forward: () => {
        forwardCount += 1;
      },
      isBlocked: () => blocked,
    });

    expect(emitMouse("mousedown", 3)).toEqual({ prevented: true, stopped: true });
    expect(emitMouse("mouseup", 3)).toEqual({ prevented: true, stopped: true });
    expect(emitMouse("auxclick", 3)).toEqual({ prevented: true, stopped: true });
    expect(backCount).toBe(0);

    blocked = false;
    expect(emitMouse("mousedown", 4)).toEqual({ prevented: true, stopped: true });
    expect(emitMouse("mouseup", 4)).toEqual({ prevented: true, stopped: true });
    expect(forwardCount).toBe(1);

    unbind();
  });

  test("cleanup unbind removes all listeners and stops handling side buttons", () => {
    const { page, doc, win, emitMouse } = createFakePage();
    let backCount = 0;

    const unbind = bindMouseNavigation(page, {
      back: () => {
        backCount += 1;
      },
      forward: () => {},
    });

    unbind();

    expect(doc.listeners.get("mousedown")).toEqual([]);
    expect(doc.listeners.get("mouseup")).toEqual([]);
    expect(doc.listeners.get("auxclick")).toEqual([]);
    expect(doc.listeners.get("blur")).toEqual([]);
    expect(doc.listeners.get("visibilitychange")).toEqual([]);
    expect(win.listeners.get("blur")).toEqual([]);

    expect(emitMouse("mousedown", 3)).toEqual({ prevented: false, stopped: false });
    expect(emitMouse("mouseup", 3)).toEqual({ prevented: false, stopped: false });
    expect(backCount).toBe(0);
  });
});
