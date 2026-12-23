# `@takten/ai`

Decisions for entities: behavior trees, state machines, utility scoring, and senses to decide on. Everything runs in the simulation, is deterministic and rolls back with the World.

```ts
const guard = defineBrain({
  name: "guard",
  board: { goal: { x: 0, y: 0 }, energy: 1, owner: "entity" },
  actions: {
    chase: {
      params: { reach: 24 },
      tick({ world, entity }, { reach }) {
        const { known, lastX, lastY } = world.get(entity, Senses);
        if (!known) return "failure";
        setDestination(world, entity, lastX, lastY);
        return isNear(world, entity, lastX, lastY, reach) ? "success" : "running";
      },
      stop: ({ world, entity }) => stopAgent(world, entity),
    },
    bite: { tick: ... },
    patrol: { tick: ... },
  },
  checks: { knows: { test: ({ world, entity }) => world.getField(entity, Senses, "known") } },
  scores: { energy: { value: ({ board }) => board.get("energy") } },
});

app.use(perceptionPlugin()).use(aiPlugin({ brains: [guard], readText: platform.fetchText }));

const tree = app.get(Ai).define(
  "guard",
  guard,
  priority(
    guard.guard("knows", sequence(guard.act("chase", { reach: 16 }), cooldown(60, guard.act("bite")))),
    guard.act("patrol"),
  ),
);
world.add(e, Senses, { targets: LAYER_PLAYER });
world.add(e, AiAgent, { tree });
```

- A brain is a blackboard with the functions that use it. Its keys, names and parameters are checked by the compiler, and again when a tree is read from a file.
- Actions and checks keep no state of their own. What must last goes to the blackboard or to components; structural changes go through `world.commands`.
- Agents think every `every` steps (6 by default) and take turns by entity slot. Steering between two thoughts is the job of `@takten/navigation`, physics or a system of yours.
- All times are simulation steps. A `wait(10)` of an agent that thinks every 6 steps ends at its first thought after 10.
- A tree has at most 64 nodes, 32 cells of memory and a blackboard of 16 numbers (a point takes two). Beyond that, defining it throws.

## Nodes

| Node                            |                                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| `sequence`, `selector`          | In order until one fails / succeeds; go on at the child that was running                       |
| `priority`                      | A selector that tries the first children again at every thought and stops a later one for them |
| `parallel("all" \| "one", ...)` | All at once                                                                                    |
| `brain.guard(check, child)`     | Runs the child only while the check holds                                                      |
| `utility(momentum, ...options)` | Does what scores highest. `option(child, [brain.consider("energy", 1, 0)])`                    |
| `machine(start, states, ...)`   | States are behaviors. Transitions by check, by time, and by how a state ended                  |
| `cooldown`, `timeout`, `repeat` | `repeat` runs one round per thought                                                            |
| `invert`, `succeed`, `wait`     |                                                                                                |
| `turn("melee", child)`          | Runs the child while the agent has a turn of its squad, see below                              |
| `{ type: "tree", file }`        | The tree of another file, as if it were written here. Only in files                            |

They nest in any way: a state can be a tree with a utility node in it.

Files hold the same nodes as JSON, `{ "brain": "guard", "root": { "type": "priority", "children": [...] } }`. Use `app.get(Ai).file("ai/guard.tree.json")` and wait for `assets.whenLoaded()` before simulating. A switch to a scene whose trees have not loaded is refused. Files that contain each other do not load. The limits count for the whole tree, with the files in it.

For the editor, list `behaviorTreeKind([guard])` from `@takten/ai/authoring` in the `dataKinds` of the project: tree files are then edited with the same checks and undo as scenes. Scenes store the layers of `Senses` by name, from the list `physics` of the registry.

A utility node multiplies its considerations and raises each a little, the more there are. Otherwise options with many of them would lose: three times 0.9 counts for more than once 0.8.

## Squads

A squad limits how many of its members attack at once. The others can wait around the target.

```ts
world.add(squad, Squad, { melee: 2, ranged: 3, interval: 20 }); // any entity, also the target itself
world.add(e, SquadMember, { squad });

priority(
  turn("melee", sequence(brute.act("approach", { reach: 24 }), brute.act("strike"))),
  brute.act("surround", { distance: 60 }), // actions: { surround: surround(knownTarget) }
);
```

- `turn` asks for a turn and fails while it waits. Turns go to the highest priority, then to who has waited longest. The winner thinks in the next step.
- A turn is over when the child ends or is stopped, when its holder dies, and after `limit` steps. The old attack has stopped before the next one can start.
- An agent asks for one turn at a time. Without a squad, or when the squad is destroyed, there is no limit.
- `surround` picks a place on rings around the target: in a straight line from it on the map, and apart from the places of all other members, of any squad. It keeps its place unless another one is clearly better. Ground that costs more than 1 counts as further away. It needs `NavAgent` and `SquadMember`, and `NavAvoidance` so that those who wait step aside for attackers.
- It sees walls of the navigation map, not colliders, and not agents without a `SquadMember`.
- A place in a straight line from the target is on the target's ground, so it can be reached whenever the target can. For a target out of reach, the member walks as close as it can and the action fails there.

Members can know things together:

```ts
const pack = defineSquadBoard("pack", { seen: false, at: { x: 0, y: 0 } });
const wolf = defineBrain({ name: "wolf", board: {}, squad: pack, actions: { howl: { tick({ squad }) { squad?.set("seen", true); ... } } }, ... });
app.get(Ai).squadBoard(squad, pack).get("at"); // in other systems
```

`wake(world, entity)` makes an agent think in the next step instead of when its time comes, e.g. after a hit. Seeing a new target, hearing a noise while it knows of nothing, and getting a turn do so by themselves.

## Ready-made actions

```ts
import { playClip } from "@takten/ai/animation";
import { patrolPath } from "@takten/ai/path";

actions: {
  chase: walkTo(lastSeen), // what `Senses` remembers
  goHome: walkTo<{ home: Point }>(({ board }) => board.get("home")),
  patrol: patrolPath(({ world, entity }) => world.getField(entity, Guard, "path")),
  play: playClip(),
}
// act("chase", { reach: 20 }), act("patrol", { reverse: true }), act("play", { clip: "guard/bite.json", fade: 0.1 })
```

- `walkTo` needs a `NavAgent`. It succeeds where navigation has arrived, or within `reach` of the place with nothing in between; use `reach` for places that move. Without a way it goes as close as it can and fails there.
- `patrolPath` walks along a path of `@takten/path` with navigation, so obstacles are walked around, and comes back to the closest point after a chase. The path must lie on walkable ground. Where a path crosses itself, the agent may take the other branch.
- `playClip` succeeds when the clip has ended, also between two thoughts. A looping clip plays until something else is done. Load the clip before: `app.get(Animations).clip(name)`, then `assets.whenLoaded()`.
- Nothing here turns the entity, and `Senses` looks along its x axis. In a system of yours, set `Transform2D.rotation` from `NavAgent.vx` and `vy`, or, if the picture stays upright, `Senses.lookX` and `lookY`. Leave them as they are while the entity stands still: 0, 0 is its x axis again.
- For actions of your own that move the same body: a `priority` node runs the new branch before it stops the old one. Call `claim("walk")` in `tick`, and do nothing in `stop` unless `owns("walk")`.

## Danger

A fire, or the warning of an attack, is a `NavObstacle` with an `area` that costs more. It is there as long as its entity is:

```ts
navigationPlugin({ backend, areas: { [FIRE]: { cost: 6, layers: 0b10 } } });
world.add(fire, NavObstacle, { radius: 40, carve: true, avoid: false, area: FIRE });
world.add(enemy, NavAgent, { layers: 0b11 });

// The closest ground without a fire, for whoever stands in one.
escape: walkTo(({ app, world, entity }) => {
  const { x, y } = world.get(entity, Transform2D);
  const radius = world.getField(entity, NavAgent, "radius");
  const nav = app.get(Navigation);
  if (nav.areaAt(x, y, radius) !== FIRE) return undefined;
  return nav.closestPoint(x, y, { radius, layers: 0b01 }) ?? undefined;
}),
```

- Walking goes around it where that costs less than going through, so a short crossing can win over a long detour, and a higher `cost` makes longer detours worth it. Once the entity is gone, the way is straight again. `surround` counts places in it as further away, so it takes them when there are no better ones.
- `closestPoint` finds safe ground because fires have a layer of their own. Put `act("escape")` before the other branches of a `priority` node; it fails where nothing burns.
- What counts is where the middle of the body is, so make the area larger than the fire by the radius of the bodies.

## Senses

`Senses` finds the closest collider on the `targets` layers that is in the cone and not hidden by `blockers`, keeps to it while it is in view, and remembers where it was last for `memory` steps. `makeNoise(world, x, y, radius, source)` in a system of `update` or later gives agents that see nothing a position; with `hearAlongPaths` it travels along navigation paths. All of it uses the queries of `@takten/physics2d` and `@takten/navigation`.

Pass a budget such as `perceptionPlugin({ rays: 8, hearing: 128 })` to bound work. Omitting the argument keeps synchronous planar sensing. The spatial entry `@takten/ai/spatial` exports `perception3DPlugin`, `Senses3D`, `makeNoise3D(world, point, radius, source)` and `perceptionStats3D(world)`. It uses committed 3D colliders, horizontal and vertical half-angles in radians and local −Z by default. Set `footOffset` to the height of the observer origin above the map. A zero sight range allows hearing alone.

Budgeted sensing defaults to 32 scans, 128 candidate checks, 32 rays and 256 hearing expansions per step. The scheduler rotates observers by full entity ID. Each scan starts with the prior target, then orders the others by distance and ID. A deferred scan keeps that order through movement and rollback. Each test uses current collider layers, positions, view angles and blockers. New or recycled targets join the next scan. The previous observation can expire while the scan is pending.

Each dimension can hold up to `maxEntities` pending observer/target pairs. If the remaining candidates might exceed that capacity, the scan waits for space. Check `pending`, `deferred`, `sampled` and `blocker` on the observer. A `deferred` value of `capacity` counts toward `sightQueueFull` in `perceptionStats(world)` or `perceptionStats3D(world)`.

Emit gameplay noise in `update` or later. Direct hearing resolves in `last` of the same step, even when path hearing has exhausted its budget. A noise wakes an agent only when it had no memory. Seeing a different target also wakes it. Current sight and newer memories take precedence.

The path queue holds 128 listener/noise pairs by default. It admits one candidate per listener before taking a second, nearest first, with ties broken by source ID and emission order. Listeners take turns sharing the expansion budget. Each dimension keeps at most two active searches, one per listener. Removing the senses component cancels its queued noises. The listener checks its current hearing factor and distance before accepting a noise. A factor of zero makes it deaf.

Path hearing follows directed links from the original source position to the listener. A complete route must fit the noise radius multiplied by the current hearing factor. Planar mesh sources inside a carved obstacle pay the distance to the nearest walkable point. If the listener moves, a valid final leg can extend the route within the same cost limit. Otherwise the search runs to the new position. All attempts for one pair share the `maxSearch` limit of 4096 expansions by default. On restore each active search rebuilds its paid prefix before stepping. The stats report fresh expansions, work repeated at restore, queue overflow, search limits and expired or stale records.

## Debugging

`app.get(Ai).explain(entity)` lists every node with its last result, the current state of machines, and what the options of utility nodes score now. `watch(entity)` keeps its last 120 thoughts with the nodes each one reached, so you can see which check changed its mind.

`aiDebug` from `@takten/ai/debug` is the layer for `@takten/debug`. For a picked agent it shows the tree, its turn, and why it last did something else. In the world it draws what agents see and remember, who has a turn or waits for one, and the places around targets.

## Measured

500 agents with sight, thinking and movement among 60 obstacles, 1200 steps in Bun on an Apple M5 Pro, whole steps:

| Think and look every | Median  | p99     | Median without both |
| -------------------- | ------- | ------- | ------------------- |
| 6 steps              | 0.50 ms | 1.11 ms | 0.21 ms             |
| step                 | 1.00 ms | 1.70 ms | 0.25 ms             |

Squads around one target that walks, with navigation and avoidance (`bench/squad.bench.ts`, 3000 steps):

| Members | Whole step, median | p99     | Thinking, median |
| ------- | ------------------ | ------- | ---------------- |
| 20      | 0.04 ms            | 0.12 ms | 0.01 ms          |
| 100     | 0.32 ms            | 0.89 ms | 0.12 ms          |
| 200     | 0.87 ms            | 3.10 ms | 0.46 ms          |

Every member compares its place with those of all others, so the cost grows with the square of their number.

`bun packages/features/ai/bench/ai.bench.ts`. `bench/hash.ts` prints state hashes for comparing engines.

## Next to the other state machines

App states in `@takten/core` switch systems for the whole game. State machines in `@takten/animation` mix clips. A `machine` here belongs to an entity and its states act. They have no code in common beyond choosing a transition, which here is one `find`.

## vs packages

Versions and licenses are from npm on 2026-12-02. For mistreevous and yuka the READMEs were read; the other two rows are from memory. None was run or measured.

| Package                                                             | What it has                                                                                                                       | Why not                                                                          |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [mistreevous](https://www.npmjs.com/package/mistreevous) 4.3.1, MIT | Behavior trees in JSON or a small language, guards, seedable random numbers. Also retry and random choice, which are missing here | Each tree is an object that keeps its own state, so it is not in snapshots       |
| [yuka](https://www.npmjs.com/package/yuka) 0.7.8, MIT               | Steering, navigation meshes, goals, fuzzy logic, perception, saving as JSON. Last published 2022                                  | Its own entities and time, next to the World and `@takten/navigation`            |
| [xstate](https://www.npmjs.com/package/xstate) 5.33.4, MIT          | Statecharts with a visual editor; state can be saved as JSON                                                                      | An actor object per entity; made for application flow, not for 500 agents a step |
| [behavior3js](https://www.npmjs.com/package/behavior3js) 0.2.2, MIT | Trees shared by agents, with the state in a separate blackboard                                                                   | Last published 2017; blackboards are plain objects outside the Arena             |

The common reason: the state of every agent must be numbers in the Arena, so that it rolls back and is hashed with the World.
