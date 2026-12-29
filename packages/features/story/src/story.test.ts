import { describe, expect, test } from "bun:test";
import { createWorld, defineBinaryResource, defineComponent, u8 } from "@takten/ecs";
import { compileStory, defineStep, ended } from "./index";

const step = defineStep<"river" | "cabin", "open", number>();
const anchors = { river: 1, cabin: 2 };
const read = step("map", {
  at: ["river"],
  title: "Read the map",
  pages: {
    start: { lines: [["Note", "The road bends."]], choices: [{ label: "Remember", end: "seen" }] },
  },
});
const key = step("key", {
  at: ["cabin"],
  title: "Look under the mat",
  pages: {
    start: {
      lines: [["You", "A key."]],
      choices: [
        { label: "Take", end: "kept" },
        { label: "Leave", end: "left" },
      ],
    },
  },
});
const gift = step("parcel", {
  at: ["cabin"],
  title: "Find the parcel",
  after: [read, ended(key, "kept")],
  when: "open",
  pages: {
    start: {
      lines: [["Warden", "Is this yours?"]],
      choices: [
        { label: "Look", next: "check" },
        { label: "Later", leave: true },
      ],
    },
    check: {
      lines: [["You", "My name is on it."]],
      choices: [
        { label: "Yes", end: "taken", action: 2 },
        { label: "Back", next: "start" },
      ],
    },
  },
});
// @ts-expect-error The key cannot be returned with a result that only exists on the map.
ended(key, "seen");
// @ts-expect-error Navigation and cancellation do not widen the allowed endings.
ended(gift, "kept");
const story = compileStory(anchors, [read, key, gift]);
const Progress = defineBinaryResource("Player", { ...story.fields, apples: u8() });
function player() {
  const world = createWorld({ maxEntities: 4, resources: [Progress] });
  const state = world.resource(Progress);
  const context = {
    at: (place: string) => place === "cabin" || place === "river",
    test: () => true,
    apply: (n: number) => {
      state.apples += n;
      return undefined;
    },
  };
  function resolve() {
    for (const [id, spot] of [
      ["key", "cabin"],
      ["map", "river"],
    ] as const) {
      expect(story.open(state, id, spot, context)).toBe(true);
      expect(story.choose(state, state.storyPage, 0, context).kind).toBe("completed");
    }
  }
  return { state, world, context, resolve };
}

describe("authored campaign", () => {
  test("independent clues, delayed and rejected transactions, and mid-page rollback", () => {
    const { state, world, context, resolve } = player();
    const stranger = player();
    expect(story.missing(state, "parcel").map((r) => r.id)).toEqual(["map", "key"]);
    resolve();
    expect(story.open(state, "parcel", "cabin", { ...context, test: () => false })).toBe(false);
    expect(story.open(state, "parcel", "cabin", context)).toBe(true);
    expect(story.choose(state, state.storyPage, 1, context).kind).toBe("closed");
    expect(story.open(state, "parcel", "cabin", context)).toBe(true);
    const first = state.storyPage;
    expect(story.choose(state, first, 0, context).kind).toBe("advanced");
    expect(story.choose(state, first, 0, context).kind).toBe("stale");
    const page = state.storyPage;
    const before = world.stateHash();
    expect(story.choose(state, page, 0, { ...context, at: () => false }).kind).toBe("stale");
    expect(story.choose(state, page, 0, { ...context, apply: () => "No room" })).toEqual({
      kind: "declined",
      reason: "No room",
    });
    expect(world.stateHash()).toBe(before);
    const snapshot = world.snapshot();
    expect(story.choose(state, page, 0, context).kind).toBe("completed");
    const after = world.stateHash();
    expect(story.outcome(state, "parcel")).toBe("taken");
    expect(story.choose(state, page, 0, context).kind).toBe("stale");
    expect(state.apples).toBe(2);
    expect(story.open(state, "parcel", "cabin", context)).toBe(false);
    expect(story.outcome(stranger.state, "parcel")).toBeUndefined();
    world.restore(snapshot);
    expect(story.current(state)?.page.lines[0]?.[1]).toBe("My name is on it.");
    story.choose(state, page, 0, context);
    expect(world.stateHash()).toBe(after);
    expect(compileStory(anchors, [gift, key, read]).outcome(state, "parcel")).toBe("taken");
    stranger.world.dispose();
    world.dispose();
  });

  test("a player who leaves the area can still dismiss the conversation", () => {
    const { world, state, context, resolve } = player();
    resolve();
    story.open(state, "parcel", "cabin", context);
    const lost = { ...context, test: () => false, at: () => false };
    expect(story.choose(state, state.storyPage, 0, lost).kind).toBe("stale");
    expect(story.choose(state, state.storyPage, 1, lost).kind).toBe("closed");
    expect(story.current(state)).toBeUndefined();
    expect(story.outcome(state, "parcel")).toBeUndefined();
    world.dispose();
  });

  test("two owners inspect their own choices from read-only component queries", () => {
    const sign = step("sign", {
      at: ["river", "cabin"],
      title: "Check a sign",
      pages: {
        start: {
          lines: [["Sign", "River closed."]],
          choices: [
            { label: "Use the path", end: "walk", after: [read], when: "open" },
            { label: "Turn back", leave: true },
          ],
        },
      },
    });
    const trip = compileStory(anchors, [read, sign]);
    const Journal = defineComponent("Journal", trip.fields);
    const world = createWorld({ maxEntities: 4, components: [Journal] });
    const first = world.spawn(),
      second = world.spawn();
    world.add(first, Journal);
    world.add(second, Journal);
    const context = { at: () => true, test: () => true, apply: () => undefined };
    world.mutate(first, Journal, (s) => {
      trip.open(s, "map", "river", context);
      trip.choose(s, s.storyPage, 0, context);
      trip.open(s, "sign", "cabin", context);
    });
    world.read(first, Journal, (s) => {
      const page = trip.current(s)!;
      expect(page.anchor).toBe("cabin");
      expect(trip.allows(s, page.page.choices[0]!, context)).toBe(true);
      expect(trip.allows(s, page.page.choices[0]!, { test: () => false })).toBe(false);
      expect(trip.outcome(s, "map")).toBe("seen");
      expect(trip.missing(s, "sign")).toHaveLength(0);
    });
    world.read(second, Journal, (s) => {
      expect(trip.available(s, trip.at("river")[0]!, context)).toBe(true);
      expect(trip.allows(s, sign.pages.start.choices[0], context)).toBe(false);
      expect(trip.current(s)).toBeUndefined();
    });
    world.mutate(first, Journal, (s) => trip.close(s));
    expect(world.read(first, Journal, (s) => trip.current(s))).toBeUndefined();
    world.dispose();
  });

  test("reports the exact broken link before play", () => {
    expect(() => compileStory(anchors, [read, read])).toThrow(/map.*duplicate/i);
    expect(() => compileStory(anchors, [gift])).toThrow(/parcel.*map/);
    expect(() =>
      compileStory(anchors, [read, { ...key, after: [{ id: "map", outcome: "lost" }] }]),
    ).toThrow(/key.*map.*lost/);
    expect(() =>
      compileStory(anchors, [
        { ...key, after: [read] },
        { ...read, after: [key] },
      ]),
    ).toThrow(/cycl/i);
    expect(() => compileStory({ river: true }, [key])).toThrow(/key.*cabin/);
    const malformed = {
      ...read,
      pages: { start: { ...read.pages.start, choices: [{ label: "Oops" }] } },
    };
    // @ts-expect-error JavaScript callers still get a useful path at compile time.
    expect(() => compileStory(anchors, [malformed])).toThrow(/map\/start\/choices\/0.*transition/);
    const locked = step("fixedPoint", {
      title: "Closed loop",
      at: ["river"],
      pages: {
        start: {
          lines: [["Guide", "Stop."]],
          choices: [{ label: "Go", end: "ok", after: [{ id: "fixedPoint" }] }],
        },
      },
    });
    expect(() => compileStory(anchors, [locked])).toThrow(/fixedPoint.*cycle/i);
    const empty = {
      lines: [["You", "Hello"]],
      choices: [{ label: "Again", next: "start" }],
    } as const;
    expect(() => compileStory(anchors, [{ ...read, pages: { start: empty } }])).toThrow(
      /map.*start.*exit/i,
    );
    expect(() =>
      compileStory(anchors, [{ ...read, pages: { ...read.pages, lost: empty } }]),
    ).toThrow(/map.*lost.*unreachable/i);
    expect(() =>
      compileStory(anchors, [
        { ...read, pages: { start: { ...empty, choices: [{ label: "Go", next: "lost" }] } } },
      ]),
    ).toThrow(/map.*start.*lost/);
  });
});
