## Context

`@takten/signals` is a push-pull graph with an owner tree. It has no dependencies and is presentation state only. `@takten/ui` builds a retained tree from plain functions or JSX. Bun's native `react-jsx` transform produces lazy element descriptors (`jsx-runtime.ts`). Props are evaluated eagerly, and a prop is reactive when it is a function, such as a signal or `() => expr`. `bindBox` (`box.ts`) gives every reactive prop one `watch`, and each change calls `markStyle`. Motion (`animate`, `timeline`, transitions) writes `node.paint` from `MotionPool` tracks and calls `markPaint`, with no signals.

Timings on the headless pipeline at 2,000 nodes (666 rows; medians of 3 runs, Bun / Node, desktop CPU):

| Path                                                      |      ms/frame | Layout placements |
| --------------------------------------------------------- | ------------: | ----------------: |
| `animate` on every row's `x`                              | 0.072 / 0.076 |                 0 |
| bound `x` changed on every row                            |   2.41 / 4.46 |                 0 |
| bound `width` changed on 33 rows                          |   1.22 / 2.18 |                70 |
| the same 666 bindings re-run on a plain host (graph only) | 0.145 / 0.311 |                 — |

The signal graph is about 6% of a bound paint change. The rest is in the style and paint pipeline and has not been profiled.

The `For` defect reproduces as follows: keys `a, b` updated to `c, b, a, a`. The row for `c` is built and stays alive after the throw, and stays alive after the list is cleared. `a` and `b` read index 2 and 1 while `a, b` are still drawn.

## Goals / Non-Goals

**Goals:** atomic keyed list updates that notify only changed rows; leaf-level change notification for data polled from the simulation; a stated and tested boundary between motion and the signal graph; bound paint props at a per-change cost close to motion; no new build step.

**Non-Goals:** a JSX compile step; a runtime warning for eager reads in props (it cannot tell an intentional one-time read in setup from a frozen prop); allocation-free dependency re-tracking unless the profile shows it matters; `Match` (a computed key into `Switch` covers it); an error boundary (no failing game case has been found).

## Decisions

- **No JSX compile step.** A Babel-based JSX compile step was measured on 100 files / 9.8 k lines. Transform alone took 0.87–1.04 s warm, against 5.5–6.2 ms in total for `Bun.Transpiler`. It would have to run in both `Bun.build` and the per-file HMR path (`tools/build/src/hmrUi.ts`). Passing a signal (`width={hp}`) is already as short as an eager read, and the READMEs state the difference.
- **Atomic `For`.** The new list is processed in two passes. The first builds the key → index map and throws on a duplicate, before any row is built, disposed or written. The second reuses, builds and disposes rows inside `batch`, sets `item` and `index` (signal equality skips unchanged ones), then commits. The error reports the key that `by` returned, and the hint about `by` appears only when `by` is absent.
- **Stores in `@takten/signals`.** They are built on the existing graph, with no new dependency, as a `Proxy` over plain objects and arrays. A property gets its own source the first time it is read inside an observer. Reads outside observers allocate nothing. Arrays have a source for each index, one for `length`, and one for iteration, so `For` over `state.items` re-runs only when membership or order changes. The setter takes a path and a value, or an updater, and applies changes inside `batch`. `reconcile` walks old and new data together. Leaves are compared with `Object.is`, keyed arrays are matched through a map from key to old item, and matched items keep their proxy so `For` keeps the row. `Proxy` is ES2015, within the `ES2022` games target. The slice checks it on the WeChat and Douyin runtimes before landing. `pollStore` in `@takten/ui` reconciles on `useFrame`.
- **Motion boundary as a contract.** The requirement codifies how `MotionPool` tracks already behave, so that later binding or motion work cannot route poses through signals or restyle.
- **Paint-only bindings, profiled first.** A bench attributes the bound-`x` cost between binding, `restyle`, paint-target resolution and the rest, and the implementation follows the profile. Intended shape: `bindBox` routes a changed paint-only key (`x`, `y`, `scale`, `scaleX`, `scaleY`, `rotate`, `opacity`, colours) to a narrow update. The update stores the value in `sources.own`, so a later full restyle agrees. If a higher-priority source (`hover`, `focus`, `press`, `disabled`, `animated`, `placed`, `debug`) sets the key, it stops there. Otherwise it resolves only that key against the theme into `node.targets` and either writes `paint` and calls `markPaint`, or hands the new target to the node's existing transition retarget. Every other key keeps `markStyle`.

## Ownership and targets

- `@takten/signals`, the JSX runtime and control flow (`control.ts`, `mount.ts`, `create.ts`) belong to this change.
- Motion (`motion/*`) and widgets have other owners and are not edited without agreement through the coordinator. The motion tests added here only observe behaviour; if they fail, the owner is told.
- Everything is a runtime package for Web, WeChat and Douyin mini games: no Bun APIs, no `node:*`, no Effect in these per-frame paths. Nothing touches the World, snapshots or state hashes.

## Risks / Trade-offs

- `Proxy` reads cost more than plain property reads. Stores are meant for data shown in the interface, not for per-frame motion, and reads outside observers skip tracking.
- Keeping eager reads silent leaves the `width={hp()}` mistake to documentation and review.

## Delivery

Four slices, each committed on a branch, reviewed independently and then fast-forwarded onto local `main`: (1) atomic `For`, (2) stores and `pollStore`, (3) the motion boundary tests and the docs, (4) the profile and paint-only bindings.
