# @takten/story

Author one step per decision the game remembers. A step can be discovered in several places. Its pages can branch, return to an earlier question, or let the player leave. Completing a step records exactly one named outcome. The same definitions serve many players or save slots.

## Author a conversation

```ts
import { compileStory, defineStep, ended } from "@takten/story";
import { defineBinaryResource, u16 } from "@takten/ecs";

const anchors = { jetty: "landing/sign", keeper: "lodge/desk" } as const;
const step = defineStep<keyof typeof anchors, "open", { tickets: number }>();

const ticket = step("ticket", {
  at: ["jetty"],
  title: "Check the timetable",
  pages: {
    start: {
      lines: [["Notice", "Two sailings left."]],
      choices: [
        { label: "Take the last seat", end: "sailing" },
        { label: "Walk home", end: "walking" },
      ],
    },
  },
});

const berth = step("berth", {
  title: "See the keeper",
  at: ["keeper"],
  after: [ended(ticket, "sailing")],
  when: "open",
  pages: {
    start: {
      lines: [["Keeper", "Coming aboard?"]],
      choices: [
        { label: "When do we leave?", next: "time" },
        { label: "Take my ticket", end: "aboard", action: { tickets: 1 } },
        { label: "Later", leave: true },
      ],
    },
    time: {
      lines: [["Keeper", "Just before dusk."]],
      choices: [{ label: "Back", next: "start" }],
    },
  },
});

const trips = compileStory(anchors, [ticket, berth]);
const Traveller = defineBinaryResource("Traveller", { ...trips.fields, tickets: u16(1) });
```

Each entry in `after` must be satisfied. Use `after: [ticket]` to accept either ending. A choice can also have its own `after` and `when`. List independent clues as separate steps. Require both only on the conversation that brings them together. The compiler checks anchor names, prerequisite cycles, missing results, broken page links and structural reachability. Check each anchor's actual scene and entity in the game's content checks. Treat definitions as immutable.

## Show and settle

Read the current owner's cursor in a simulation system. Index candidates with `trips.at(anchor)`, then use `available` to select eligible steps in author order. `missing` returns unsatisfied story prerequisites. The game decides location, distance, combat rules and inventory capacity.

```ts
const player = world.resource(Traveller);
const context = {
  at: (id: keyof typeof anchors) => withinReach(anchors[id]),
  test: (rule: "open") => rule === "open" && isDay,
  apply: ({ tickets }: { tickets: number }) => {
    if (player.tickets < tickets) return "You need a ticket";
    player.tickets -= tickets;
    return undefined;
  },
};
trips.open(player, "berth", "keeper", context);
```

Draw `trips.current(player)?.page.lines` using the game's text renderer. For each choice in that page, check `trips.allows(player, choice, context)`. Send the original array index and the displayed page's `key` through normal input. Resolve them with `trips.choose(player, key, index, context)` in simulation. The result distinguishes an advanced page, completion, rejection with a reason, cancellation and stale input. To leave any page directly, call `trips.close(player)`.

Keep `at` and `test` pure. Implement `apply` as one synchronous game transaction. Validate costs and capacity first, then apply all effects exactly once. Return a reason on refusal. Never reopen dialogue or edit story fields inside these callbacks. Rendering only reads state. The World snapshot retains both results and the open page. Stable step, page, anchor and ending names identify the saved data. Version the game's save when changing their meaning.
