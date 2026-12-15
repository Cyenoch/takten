import { describe, expect, test } from "bun:test";

import {
  attachTabListWheel,
  consumeTabListWheel,
  hasHorizontalOverflow,
  scrollActiveTabIntoView,
} from "./tabsModel";

describe("Tabs overflow & active visibility helpers", () => {
  test("hasHorizontalOverflow respects 1px subpixel tolerance", () => {
    expect(hasHorizontalOverflow({ scrollWidth: 200, clientWidth: 200 })).toBe(false);
    expect(hasHorizontalOverflow({ scrollWidth: 201, clientWidth: 200 })).toBe(false);
    expect(hasHorizontalOverflow({ scrollWidth: 202, clientWidth: 200 })).toBe(true);
    expect(hasHorizontalOverflow({ scrollWidth: 336, clientWidth: 191 })).toBe(true);
  });

  test("scrollActiveTabIntoView scrolls selected tab into view and safely handles missing DOM methods", () => {
    expect(() => scrollActiveTabIntoView(null)).not.toThrow();

    let calledWith: ScrollIntoViewOptions | boolean | undefined;
    const activeTab = {
      scrollIntoView(opts?: ScrollIntoViewOptions | boolean) {
        calledWith = opts;
      },
    } as unknown as HTMLElement;
    const listWithAria = {
      querySelector: (selector: string) =>
        selector === '[role="tab"][aria-selected="true"]' ? activeTab : null,
    } as unknown as HTMLElement;

    scrollActiveTabIntoView(listWithAria);
    expect(calledWith).toEqual({ block: "nearest", inline: "nearest" });

    // Falls back to [data-active] and safely no-ops when scrollIntoView is absent (headless/mock DOM).
    const headlessTab = {} as unknown as HTMLElement;
    const listHeadless = {
      querySelector: (selector: string) => (selector === "[data-active]" ? headlessTab : null),
    } as unknown as HTMLElement;
    expect(() => scrollActiveTabIntoView(listHeadless)).not.toThrow();
  });

  test("consumeTabListWheel prevents default and scrolls horizontally when overflowing", () => {
    const list = { scrollLeft: 10, scrollWidth: 320, clientWidth: 160 };
    let prevented = 0;
    const consumed = consumeTabListWheel(list, {
      deltaX: 0,
      deltaY: 42,
      preventDefault: () => {
        prevented += 1;
      },
    });
    expect(consumed).toBe(true);
    expect(prevented).toBe(1);
    expect(list.scrollLeft).toBe(52);

    // Non-overflowing tab list does not consume or preventDefault.
    const fitting = { scrollLeft: 0, scrollWidth: 160, clientWidth: 160 };
    let fittingPrevented = 0;
    expect(
      consumeTabListWheel(fitting, {
        deltaX: 0,
        deltaY: 42,
        preventDefault: () => {
          fittingPrevented += 1;
        },
      }),
    ).toBe(false);
    expect(fittingPrevented).toBe(0);

    // Horizontal-dominant or zero-deltaY wheels are left to native scrolling.
    let horizontalPrevented = 0;
    expect(
      consumeTabListWheel(list, {
        deltaX: 30,
        deltaY: 10,
        preventDefault: () => {
          horizontalPrevented += 1;
        },
      }),
    ).toBe(false);
    expect(horizontalPrevented).toBe(0);
  });

  test("attachTabListWheel registers a non-passive wheel listener that prevents default on cancelable events", () => {
    const target = new EventTarget();
    const calls: Array<{
      readonly type: string;
      readonly options: AddEventListenerOptions | boolean | undefined;
    }> = [];
    const origAdd = target.addEventListener.bind(target);
    const list = Object.assign(target, {
      scrollLeft: 0,
      scrollWidth: 320,
      clientWidth: 160,
      addEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: AddEventListenerOptions | boolean,
      ) {
        calls.push({ type, options });
        origAdd(type, listener, options);
      },
    }) as unknown as HTMLElement;

    const detach = attachTabListWheel(list);
    expect(calls).toEqual([{ type: "wheel", options: { passive: false } }]);

    const event = Object.assign(new Event("wheel", { cancelable: true }), {
      deltaX: 0,
      deltaY: 36,
    });
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(list.scrollLeft).toBe(36);

    detach();
    const afterDetach = Object.assign(new Event("wheel", { cancelable: true }), {
      deltaX: 0,
      deltaY: 20,
    });
    target.dispatchEvent(afterDetach);
    expect(afterDetach.defaultPrevented).toBe(false);
    expect(list.scrollLeft).toBe(36);
  });
});
