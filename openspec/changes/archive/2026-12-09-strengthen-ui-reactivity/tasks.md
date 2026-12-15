## 1. Atomic keyed lists (`@takten/ui` control flow)

- [x] 1.1 Process `For` updates in two passes: validate keys first, then reuse, build and dispose rows and set `item`/`index` inside one `batch` before `commit`
- [x] 1.2 Report the duplicate key that `by` returned, and suggest `by` only when it is absent
- [x] 1.3 Test: duplicate key leaves the list untouched (no setup or leaked row for `c`, indices 0 and 1, drawn `a, b`)
- [x] 1.4 Test: duplicate item without `by` gives the hint
- [x] 1.5 Test: reorder `a, b, c` → `c, b, a` runs `a`'s and `c`'s bindings once with final indices, does not run `b`'s, and keeps all nodes

## 2. Nested stores (`@takten/signals`, `@takten/ui`)

- [x] 2.1 `createStore(initial)` → `[state, setStore]` with lazily created property, index, length and iteration sources; direct writes throw with the path
- [x] 2.2 `reconcile(next, { key })` with value comparison of leaves and keyed array matching that keeps item identity
- [x] 2.3 `pollStore(read, { key })` in `@takten/ui` on `useFrame`
- [x] 2.4 Test: one slot does not wake another
- [x] 2.5 Test: direct writes are rejected with `slots.2.count`
- [x] 2.6 Test: reconciling polled simulation data (changed count, swapped stacks, rows kept and moved, no new row setup)
- [x] 2.7 Test: a frame without changes is silent
- [x] 2.8 `createStore` fails with a clear error where the engine has no `Proxy`. WeChat lists `Proxy` as missing in some older clients and impossible to polyfill; Douyin lists it for iOS 10+ and Android. Running a store-backed `For` on devices is unverified: there is no AppID or device

## 3. Motion boundary, profiling and docs

- [x] 3.1 Test: 666 looping `animate` rows run 60 frames without running a `watch` or style binding on a shared signal, with no layout placement, and with the drawn `x` changing every frame
- [x] 3.2 Test: a bound `opacity` with `transition: "spring"` retargeted halfway continues from its drawn value and velocity (if this fails, report it to the motion owner instead of editing `motion/*`)
- [x] 3.3 Document stores, `pollStore`, `width={hp}` against `width={() => hp() * 2}` against the one-time read `width={hp()}`, and "signals carry intent, motion carries poses" in the `@takten/signals` and `@takten/ui` READMEs; run `bun run docs` and `bun run check`

## 4. Paint-only bindings

- [x] 4.1 Add a bench beside `motion/motion.bench.ts` for bound `x` against `animate` at 500 / 1,000 / 2,000 nodes, profile it, and record how the cost divides between binding, `restyle`, paint-target resolution and the rest
- [x] 4.2 Route changed paint-only keys in `bindBox` to a narrow update that keeps `sources.own` current, yields to higher-priority sources, and writes `targets`/`paint` or retargets an existing transition
- [x] 4.3 Test: 666 bound `x` values change with no layout placement and no restyle, and are drawn on the same update
- [x] 4.4 Test: hover colour wins over a bound colour, and the bound colour returns after hover ends
- [x] 4.5 Re-run the bench and record ms/frame against `animate`; do allocation-free dependency re-tracking only if the profile shows it matters
