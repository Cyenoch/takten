# @takten/signals

Values that tell whoever read them when they change. `@takten/ui` draws from them; a package whose state belongs in an interface keeps it in one, and needs nothing else.

```ts
const hp = signal(80);
const low = computed(() => hp() < 25);
watch(() => console.log(low() ? "low" : "fine"));
hp.set(10);
```

- A computed or `watch` follows what it read in its last run. `peek()` and `untrack()` read without following.
- `batch` delays watchers until several writes are done.
- Watchers belong to the scope that made them and end with it: `createRoot`, `createScope`, `onCleanup`. Contexts pass values down the scopes.
- `createStore` holds nested data in which every property is followed on its own: a binding that reads `bag.slots[3].count` runs again only when that count changes. The state is read-only; it changes through its setter, `setBag((b) => void (b.slots[3].count = 4))`, or with `setBag(reconcile(data, { key: "id" }))`, which merges plain data, wakes only what changed and keeps items with the same key as they were.
- This is presentation state. It is in no snapshot and no state hash, so systems must not read it.
