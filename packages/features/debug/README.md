# @takten/debug

For development: what the engine is doing, as data (`@takten/debug`) and as an overlay in the game (`@takten/debug/overlay`).

```ts
import { configureLogging, consoleSink, ringSink } from "@takten/log";

if (process.env.NODE_ENV !== "production") {
  const { debugPlugin } = await import("@takten/debug");
  const { debugOverlay } = await import("@takten/debug/overlay");
  const log = ringSink();
  configureLogging({ sinks: [consoleSink(), log] });
  const { physicsDebug } = await import("@takten/physics2d/debug");
  const { inputDebug } = await import("@takten/input/debug");
  const { aiDebug } = await import("@takten/ai/debug");
  const layers = [physicsDebug, inputDebug(actions), aiDebug];
  // The overlay needs `uiPlugin` and `pixiUi`.
  builder.use(debugPlugin({ platform, log, layers })).use(debugOverlay);
}
```

The button in the corner shows frames per second and draw calls, and opens the panel:

- **Time:** frame time, step time, what the renderer did in the last frame (`render.stats`), the slowest startup and loading spans when `traces` (`traceRing()` of `@takten/log/effect`) is provided, and the cost of every system and frame callback. The overlay's own work is in there as `ui.update` and part of `render.draw`.
- **World:** entities, size of a snapshot, entities per component.
- **Entity:** _Pick_, then touch something. Touching the same place again takes what is below. The panel follows its values and shows what layers know about it, e.g. the behavior tree of an agent.
- **Layers:** a switch for each layer that has something to show in this App: outlines in the world, or lines in the panel such as actions, bindings and device events. Below them, a switch for each `debug.channel(name)` the game draws on (see `@takten/render`).
- **Commands:** runtime game debug commands registered with `defineDebugCommand` (validated with Effect Schema, distinct from `@takten/commands` editor `Draft` commands). Supports quick-trigger presets, schema-derived parameter inputs, and an opt-in development automation bridge (`exposeGlobal: true` → `globalThis.__taktenDebug`). Disabled automatically in production builds.
- **Log:** the last records of the `ringSink`, newest first, with the step they were written in (add `logPlugin`). Buttons leave out everything below warnings or errors.

Tools such as the editor use the data without the overlay:

```ts
const debug = app.get(Debug);
debug.timings.list(); // [{ phase, name, enabled, ms }], the most expensive first
debug.timings.step.max();
debug.describe(debug.entitiesAt(x, y)[0]!);
debug.layers.find((l) => l.name === "physics")!.enabled = true;
```

- **It never writes to the World.** A test compares the state hash with and without the overlay, with outlines on and while picking.
- **Builds contain it only if they import it.** Keep the import behind a condition that the bundler resolves, as above.
- It turns on `app.setProfiler` for CPU timings. `app.get(Debug).frame3D()` returns the latest retained frame. Pass a frame ID to look up an earlier frame. `requestOwners` counts delivered requests in that display cycle, including shared host callbacks. `callbackOwners` lists the distinct callers. Explicit render captures supply asynchronous GPU timings when available.
- `app.get(Debug).snapshotCost()` returns the same byte breakdown as `inspectSnapshot(app.world)` from `@takten/ecs`. Add `fixedBytes` and each table's `bytes` to obtain `totalBytes`. This measures the packed snapshot, including alignment and reserved fixed columns.

## Layers

A package shows something about itself by exporting a `DebugLayer` (a type of `@takten/render`) from `@takten/<name>/debug`. `@takten/debug` knows none of these packages; the game passes the layers it wants.

| Layer             | From                       | Shows                                                             |
| ----------------- | -------------------------- | ----------------------------------------------------------------- |
| `physicsDebug`    | `@takten/physics2d/debug`  | Outlines of colliders; makes them pickable                        |
| `navigationDebug` | `@takten/navigation/debug` | Cells of the mesh, blocked cells of the grid                      |
| `lightsDebug`     | `@takten/light2d/debug`    | Ranges of lights, outlines of occluders                           |
| `inputDebug(...)` | `@takten/input/debug`      | Actions with bindings and their last 60 steps, device events      |
| `aiDebug`         | `@takten/ai/debug`         | For a picked agent: every node with its result, scores of options |
| `animationDebug`  | `@takten/animation/debug`  | Bones; for a picked entity: states, clips, weights, parameters    |

A layer has any of `draw` (outlines), `watch` (lines, collected only while it is on), `describe` (lines about a picked entity) and `entitiesAt` (for picking). All of them only read the World.

## Limits

- Outlines are drawn over the interface, the panel included.
- `entitiesAt` knows the size of sprites and primitives. Colliders are found by their shape if `physicsDebug` is there, everything else within 22 pixels of its position.
- Entities with `Parallax` are found where they are, not where they are drawn.
