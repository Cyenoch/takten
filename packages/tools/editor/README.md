# @takten/editor

The visual editor: a page in the browser and the local service behind it.

```bash
takten editor
takten editor ./my-game
takten editor --web [dir] [--port 4310]
```

Without a path the desktop launcher opens. Pass a directory to open a project directly. The browser command (--web or an explicit --port) defaults to the current project and prints a link. The part behind `#` is the right to change the project, new for every run.

## How it fits together

```text
browser page                             local service (Bun, Effect)
  EditorService (EditorServiceKey)         EditSession of @takten/commands
  SessionClient  <----- WebSocket ----->   @takten/session: loads, saves, conflicts
  edit view, play run: the game's App      @takten/editor: page, code, assets
```

- Every change is a command that runs in the service. The page has no other way to write, and never sees a file.
- The page contains the project's own code: `registry` from `src/authoring.ts`, and `configure` and `inputs` from the entry module.
- The edit view and the running game are made from the documents and thrown away. Neither is ever saved.
- When code changes, the page reloads. If components changed and there are unsaved edits, that waits until they are saved, because they might not fit the new components. The undo steps are gone after that.

The socket protocol is described in [../session/README.md](../session/README.md).

| Folder                 | What                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------- |
| `src/index.ts`         | The `takten editor` command. Loads the rest only when it runs.                                          |
| `src/page.ts`          | Bundles the page, serves it, follows changes of code and assets.                                        |
| `src/styles.ts`        | Compiles the StyleX styles for the page.                                                                |
| `src/query.ts`         | The query language of the entity list: `Collider2D & !Sprite`, `Health.max > 40`.                       |
| `src/client/editor.ts` | `EditorServiceKey`: what is open and selected, running commands, extension points.                      |
| `src/client/api.ts`    | Everything that plugins may import.                                                                     |
| `src/client/panels/`   | Entities, components, problems, history.                                                                |
| `src/client/assets/`   | Kinds of files: their names, icons and pictures, new ones, and what they become where they are dropped. |
| `src/client/layout/`   | Where panels are: presets, moving, splitting, windows of their own.                                     |
| `src/client/console/`  | What the editor, the edit view and the game log.                                                        |
| `src/client/viewport/` | The edit view and the types for its tools.                                                              |
| `src/client/play/`     | Running, recording and scrubbing the game.                                                              |
| `src/ui/`              | Every control, and the tokens for colours, sizes and motion.                                            |
| `src/plugins/`         | One folder for each feature; `transform` has the move, rotate and scale tools.                          |

## Extending it

A built-in plugin is an Effect `ToolPlugin` (`definePlugin`) in its own folder in `src/plugins`, registered in `src/plugins/index.ts`. It imports only `../../client/api`, `effect`, the controls of `../../ui` and the tokens of `../../ui/tokens.stylex`. Whatever it adds is registered into the plugin's Effect `Scope` and disappears automatically when unloaded. The built-in panels and tools use the same calls; `src/plugins/transform` is a complete example.

### Project-level editor plugins and custom inspectors

Consuming projects can register custom panels, custom component inspectors, custom document/table/asset inspectors, and UI style writeback adapters by adding `plugins/editor.tsx` (or `plugins/editor.ts`, `plugins/editor/index.tsx`, `plugins/editor/index.ts`) inside the project root. Files in `plugins/` are covered by `.takten/tsconfig.plugins.json`, excluded from game builds, and automatically loaded into the browser editor when present.

```tsx
// plugins/editor.tsx
import { Effect, Layer } from "effect";
import {
  definePlugin,
  EditorServiceKey,
  useEditor,
  type ComponentCardProps,
  type DocumentInspectorProps,
} from "@takten/editor/api";
import { Button, FieldList, FieldRow } from "@takten/editor/ui";

function HealthCard({ entities, file, live }: ComponentCardProps) {
  const editor = useEditor();
  return (
    <FieldList>
      <FieldRow>
        <span>{`${entities.length} selected in ${file}${live ? " (live)" : ""}`}</span>
        {!live && (
          <Button
            onClick={() =>
              void editor.run("component.set", {
                file,
                entity: entities[0]!,
                component: "Health",
                fields: { max: 100 },
              })
            }
          >
            Reset Max
          </Button>
        )}
      </FieldRow>
    </FieldList>
  );
}

function BalanceTableInspector({ file }: DocumentInspectorProps) {
  return <div>{`Custom summary for ${file}`}</div>;
}

export const editorPlugins = [
  definePlugin({
    name: "project-tools",
    requires: [EditorServiceKey],
    layer: () =>
      Layer.effectDiscard(
        Effect.gen(function* () {
          const editor = yield* EditorServiceKey;
          const owner = "project-tools";
          yield* editor.panel(
            {
              id: "project.notes",
              title: "Project Notes",
              icon: "info",
              area: "right",
              render: () => <div>Project overview</div>,
            },
            owner,
          );
          yield* editor.componentCard({ component: "Health", render: HealthCard }, owner);
          yield* editor.documentInspector(
            {
              id: "project.balance-table",
              title: "Balance Summary",
              target: "asset",
              matches: (path) => path.endsWith(".csv"),
              render: BalanceTableInspector,
            },
            owner,
          );
        }),
      ),
  }),
];
```

Each project plugin loads in an isolated Effect `Scope`, and custom panel/inspector renderers are wrapped in `PluginErrorBoundary`. Invalid registrations, colliding IDs, load-time failures, and compile errors in `plugins/editor.*` report explicit diagnostics to `editor.pluginDiagnostics` (shown in the Problems panel and error notices) without crashing the rest of the editor.

```tsx
import { Effect, Layer } from "effect";

import { definePlugin, EditorServiceKey, fieldHandles } from "../../client/api";

export const lightPlugin = definePlugin({
  name: "editor-light",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const owner = "editor-light";
        // A dot at the edge of the light. Dragging it is one undo step, and the range can be typed beside it.
        yield* editor.viewportHandles(
          fieldHandles("PointLight2D", ({ viewport, id, number }) => {
            const at = viewport.matrix(id);
            if (!at) return [];
            return [
              {
                at: { x: at.tx + number("range"), y: at.ty },
                cursor: "ew-resize",
                shows: { fields: ["range"] },
                fieldsAt: ({ x, y }) => ({
                  range: Math.round(Math.hypot(x - at.tx, y - at.ty)),
                }),
              },
            ];
          }),
          owner,
        );
        yield* editor.action(
          {
            id: "light.off",
            title: "Turn off selected light",
            shortcut: "Mod+L",
            menu: "entity",
            run: () => editor.runAll("component.set", [/* commands */]),
          },
          owner,
        );
      }),
    ),
});
```

| Call                                                                      | Adds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `editor.panel({ id, title, icon, area, render })`                         | A tab that starts at the `left`, `right` or `bottom`; the user can move it. With `when` it is a tool: only there while that is true, e.g. while a tile layer is selected. `badge` shows something next to its title. While `empty` is true, an open place with nothing else folds to its tab. `ownScroll` is for a panel that scrolls its parts itself. A panel can be in a window of its own, so use `ownerDocument` instead of `document`.                                                                                                                                                             |
| `editor.componentCard({ component, render })`                             | Replaces the generated fields of one component. `render` receives `{ component, entities, file, live }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `editor.documentInspector({ id, title, target, order, matches, render })` | Registers a custom document, table, data-file, or asset inspector. `target: "asset"` (default) adds a section inside Assets Details; `"view"` overrides the center document view for matching files; `"both"` provides both.                                                                                                                                                                                                                                                                                                                                                                             |
| `editor.uiWriteback({ id, title, order, canWriteBack, writeBack })`       | Registers a pluggable source-writeback adapter for active Play-mode UI Inspector style overrides.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `editor.action({ id, title, shortcut, menu, tool, blocked, run })`        | An entry of the command palette, with a shortcut. `menu: "entity"` also adds it to the context menu. With `tool` it only exists while that tool is active, and its shortcut wins over the same one elsewhere. `blocked` returns what is missing while it cannot be used, e.g. `Select an entity first`. With `deletes` the palette never offers it first, unless the search names the deletion.                                                                                                                                                                                                          |
| `editor.viewportTool({ id, title, icon, create })`                        | A tool in the bar of the viewport. `when` names a component the selection must have, `options` renders its settings in the bar.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `editor.viewportHandles({ component, create })`                           | Something to drag in the viewport while the selection has the component, with any tool. `fieldHandles(component, handlesOf)` makes it from fields of one selected entity, for the tool that selects; `src/plugins/handles` has those of the engine. `canvasHandles` is for what is not a field, see "The canvas". Several plugins can have handles for the same component.                                                                                                                                                                                                                               |
| `editor.entityBounds({ component, rect, hit, background })`               | What is special about the size of entities with the component; the rest follows from what they draw. `hit` leaves out empty parts, `background` is for what fills the level.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `editor.entityOutline({ component, outlines, always })`                   | Shows what the game does not draw: the frame of a camera, the range of a light.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `editor.entityIcon({ component, icon, when, always })`                    | What an entity with the component is, in lists and on the canvas if nothing else shows where it is. `when` limits it to some values, e.g. to colliders that are sensors. If several fit an entity, the one that was added last counts.                                                                                                                                                                                                                                                                                                                                                                   |
| `editor.fileKind({ files, asset, title, icon, view, create, place })`     | Everything about one kind of file, see "Files" below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `editor.dataFiles({ suffix, compiled, apply, valueName })`                | Hands unsaved data files to the edit view and the running game; with `compiled` also saved ones, because the game only loads what is compiled from them. `valueName(path)` gives the title and unit of a value, for the history; `describe(commands)` says what commands of its own did, e.g. where somebody painted.                                                                                                                                                                                                                                                                                    |
| `editor.fieldControl({ fits, render, locked })`                           | A small control at the end of the name of a field in the inspector, e.g. nine places to choose an anchor from. `fits(component, fields)` says for which lines; `render` gets the selected `entities` and `set(values)`, which changes all of them as one undo step, or the running game. Two fields in one line, such as `anchorX` and `anchorY`, come together. `locked(entity, component, field)` returns why a field can't be changed now, or null: the inspector shows it read only with the reason, and the canvas has no handle or tool that would change it (`editor.lockOf` asks every control). |
| `editor.listItems({ component, field, names })`                           | Names for the numbers of a list that a system writes, e.g. the parameters of a state machine.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

To read: `editor.document` (the open document with its prefabs expanded, or the running game), `editor.selected` (the selected entities in it), `editor.ui` (file, selection), `editor.connection.state` (all documents, data files, history, status). In React use the hooks in `src/client/hooks.ts`.

To change: `editor.run(name, input)` for one command, `editor.runAll(label, commands)` for several as one undo step, `editor.drag(label)` for something that goes through many values, finished with `editor.commit`, and `commandGesture` for a drag on the canvas. Each tells the user if the service refuses; throw a `UserError` for what cannot work in the first place. `editor.open(file)` and `editor.showPanel(id)` change what is shown; `editor.goTo(file, entities, focus)` leads to entities and one of their fields, e.g. from a problem.

While a game runs, `editor.document` is `live` and has the values of the game. `editor.running.state.edits` sets them there, with undo steps of its own: `set` for one change, `drag` for one that goes through many values, `canSet` for what is possible. Commands still change the documents, which the running game does not see.

Something that `save` cannot write yet, e.g. a row that is not filled in, belongs into `editor.unfinished` with what is missing: the file then counts as unsaved, and saving says why it was left out.

Files of the assets folder have two names: `assets/maps/cave.tilemap.json` for commands, `data` and `open`, and `maps/cave.tilemap.json` in components and the game. `editor.assetPathOf(file)` and `editor.assetFileOf(path)` translate.

## Files

What the editor knows about a kind of file stands in one place, and fields, the canvas, the entity list, the palette and the list of documents follow it. `src/client/assets/kinds.ts` has those without tools of their own, such as images and sounds; the others are in their plugins.

```tsx
editor.fileKind({
  files: ".particle.json", // how they end, or a pattern
  asset: "particle", // what fields that name one call it
  title: t.particles.title,
  icon: "particles",
  view: EffectView, // opens them in the place of the viewport
  create: {
    path: editor.assetFileOf("particles/effect"), // a number is added if it is taken
    templates: [{ title: t.files.empty, document: NEW_EFFECT }],
  },
  place: (effect) => [{ preset: "particles/emitter", components: { ParticleEmitter: { effect } } }],
});
```

- Each of the `templates` becomes a command of the palette and an entry of the fields that can name such a file. From a field, the file and the value are one undo step. `createFile(editor, kind, template)` makes one and opens it, or names it in a notice if its kind has no `view`. Files that need answers first have a `form` instead, which makes and opens the file itself.
- `place` says what a file becomes in a scene or prefab. `placeFiles(editor, files, { at, parent })` puts several beside each other as one undo step, and `canPlace` says whether that works now. `createEntities` is the same for anything else that makes entities.
- To drag files, call `dragFiles(event, ["assets/torch.png"])` in `onDragStart` of something `draggable`. The canvas, the rows of the entity list and the fields take them. `useFileDrop(accepts, onDrop)` is for another place that does: spread its `handlers`, and outline it while `isOver`. Files are named as in the project, `assets/torch.png` and not `torch.png`.
- `AssetField` chooses a file, with pictures, new ones and drops. `assetNames(editor)` has every file of the assets folder, also what is not saved yet; `assetsOfKind(editor, "texture")` those of one kind.
- `framesOf` cuts an image into columns and rows, `sheetOf` finds them again in a list of frames, and `SheetRows` are the two fields for that.

### 2D characters

[Bind a 2D arm and rehearse an action](characters.md) covers layered art, weight painting, rig prefabs and game-supplied action tracks in Play.

### 3D sequences

Open a spatial `.timeline.json` asset or create **3D sequence → Blank sequence**. Under **Sequence**, select the scene, any scene parameters, the game's step rate and the length in steps. The game binds the file with `Animations.bindSpatialSequence`. See [Spatial sequences](../../features/animation/README.md#spatial-sequences) for the document and runtime contract. The preview starts a separate game with the current project snapshot, isolated saves and game input disabled.

Drag the ruler or enter a frame. Left and Right step one frame, Shift steps ten, Up and Down jump between cuts, Home and End select the first and last frames, and Space toggles playback. Scrubbing is silent. For a long jump, the monitor shows the displayed frame and the requested one until the scene is ready.

Choose **Cut here** and select a camera under **Properties**. Use **Duplicate camera** for an independent path or reuse an existing camera. Edit position, aim, lens or focus at the playhead. **Track** takes a game-defined subject ID and turns the aim coordinates into offsets. Enable **Depth of field** to set aperture and blur. Auto focus follows the aim point. **All cameras** reveals paths outside the active cut.

Use **Add** for actor or prop paths, actions, dialogue keys, sound clips, one-shot cues and events. A clip's start, length and source in-point use steps. A cue's source offset uses seconds. Decoded peaks include every channel and follow the source interval and rate. Choose **Contacts** to locate the current pose's solved points and inspect joint error, penetration and reachability.

Shift-click to extend a selection, drag to move, Alt-drag to copy or use Alt with the arrow keys to nudge. Each gesture commits a single project edit. Escape cancels the gesture. Use the project's undo, redo and save commands. Zoom at the pointer with Command or Control and the wheel. Press 0 to fit the sequence.

**Export MP4** uses the accepted editor revision, including unsaved edits, and reports progress or a failure. Cancel an active export from the same control. The finished path under `.takten/exports/movies/` appears with the frame count and rate. For encoder requirements and custom output settings, see [Spatial sequence movies](../cli/README.md#spatial-sequence-movies).

### Layered visual effects

In projects that include `vfxKind` from `@takten/animation/authoring` (also in `animationKinds`), open a `.vfx.json` file or use **Layered Effect** in the command palette. Choose **Planar** for particle files and registered recipes or **Spatial** for models, textured planes and billboards. **Add layer** picks the source. The arrow beside **Source** opens the asset or the recipe registration entry in `src/authoring.ts`. A registration may import the recipe from another module.

Choose **Program** to edit a local emitter, behavior or material graph. **Stage** selects the ordered modules. **Extract stack** replaces the current stage with a reference. Choose **Add module** on another emitter and search for **Reuse stack** to share it. Edits to the source affect every use, while each use can bind its own values or exposed inputs. Projects that include `vfxLibraryKind` can also open and create shared `.vfxlib.json` files. **Simulation passes** shows each read and write generation, target and maximum visits per tick.

Use **Insert** to add a sprite outline, masked dissolve, lens distortion or hit flash. The outline samples four neighboring texels inside the padded sprite. Dissolve uses a packed emission and mask map. Distortion reads its source texture, so bind a completed camera target to refract the background. Hit flash adds RGB proportional to the original alpha. Each preset becomes an editable planar graph with independent input overrides.

Choose **Compare quality** to hold the current time, camera, seed and layer selection across three renders. The columns show each picture, backend, measured costs, batch breaks and omitted contributions. The original tier returns after sampling. The [Afterglow tutorial](../../../examples/afterglow/README.md) uses the same `VfxSubject.stage` plugins, render layers and parameter bindings in Play and inspection.

Search **Add node** for an operation or a subgraph. Drag from a value handle to an input, or choose the source in the inspector. Select a node with the picker or the pointer, use arrow keys to move it and choose **Output** to publish its value. Drag the background to pan and scroll to zoom. Escape cancels a drag. Changes go through the same revision-checked [vfx.edit](../../../docs/commands/vfx.edit.md) command as CLI and MCP. The editor uses controlled React Flow for the canvas. The project stores node IDs, expressions and positions, and owns validation and history.

Drag an interval to move its start. Alt-drag copies it, Shift-click toggles selection and dragging empty space selects a range. The inspector edits the duration, copy count, ring radii and angle in radians. Each copy starts one delay after the preceding copy. Expand a spatial layer to see its channels. Choose a channel and press **+** at the playhead, then edit the key's local time, value and easing. The layer keeps its keys when its start moves. Each completed gesture is one undo step. Escape cancels a drag, and a concurrent revision discards the draft.

With keyboard focus on the timeline, Space toggles playback, Left and Right step one frame, Shift steps ten, and Home and End seek to the boundaries. Alt with an arrow nudges a selection. Cmd/Ctrl+D duplicates the active layer, K adds a spatial key and Delete removes the selection. Use the project save and undo shortcuts as usual.

The silent preview uses the game's effect player with a locked seed. M hides a layer and S isolates it. Change the quality tier to compare admitted copies, particle or triangle counts and drops for the active layer. Drag the spatial preview to orbit and scroll to zoom. These controls are local to the preview. During a seek or dependency replacement the playhead marks the requested time and the counter reports the last completed frame. If loading fails, correct the reported asset to resume from the requested time.

#### Inspect a sample

Open `assets/shield.vfx.json` in the VFX example and choose **Inspect**. In **Anchor**, set X and yaw at two times to record motion. Click opposite sides of the shell at different times or use **Add hit** to aim through the center. **Replay** starts at zero. Step backward and forward to recover each impact's age and local direction. Select **curtain** to see its contribution alone, then **All outputs**. A held frame keeps its seed, trace and time when you edit the gain graph or switch quality or renderer. **Clear trace** removes recorded motion and contacts.

Projects can export `vfxSubjects` from `src/authoring.ts`, indexed by asset-relative path. Each [VfxSubject](../../features/animation/src/vfx/types.ts) mounts in the preview App and draws from its public sample. Its optional hit test converts a world ray into an event. Its contribution names join the layer visibility controls. The draw callback returns `true` for each submitted contribution and an omission reason for each skipped contribution. Declare isolated subject contributions in `bakeable`. A single noninteractive document layer can be baked directly.

For spatial effects, choose **Orthographic** in **Inspect** and set the height and pitch in radians. **Bake** uses these settings and lets you adjust them before comparing frames. For a reviewed layer, switch between **Baked layer** and **Live source** to compare the same playhead, camera and trace. The inspector lists any layers skipped by the renderer or subject.

On a program layer, choose **Follow particle**. Copy index, cycle and birth ID start at zero. The inspector keeps up to 128 recent trajectory points. A dead particle stays expired when another birth reuses its row. Choose a CPU execution profile for per-birth attributes. Frame CPU measures sampling and submission. The draw and timing counters describe shared work. Particle coverage is a projected estimate in pixels. Unavailable GPU time and overdraw are labeled.

**Capture PNG** saves the displayed frame. **Save request** exports the same camera, trace, time and selection for [CLI and MCP inspection](../cli/README.md#inspect-a-visual-effect). The two actions support canvases up to 2048 pixels on each axis.

## The canvas

`Viewport` and the types of tools and handles are in `src/client/viewport/types.ts`. The world in `viewport.app` is made from the documents and never saved, and its entities can be replaced after each change, so ask for them by id every time. A tool may change how something looks there (dim the other layers): set it in `draw`, which runs every frame, and put it back in `dispose`. Anything else goes through a command.

A tool or handle shows the values it changes beside it with `viewport.showValues`, or `showTransform` for position, rotation and scale. They are the fields of the inspector, and a digit typed on the canvas goes into the first one. `viewport.overlay` draws for as long as a drag lasts. `viewport.boxesBeside(ids)` is what a drag can line up with.

Handles for something else than fields, e.g. the points of a data file, come from `canvasHandles`. Look, reach, dragging and undo are the same, but each says which commands it runs and what stands beside it:

```tsx
editor.viewportHandles(
  canvasHandles("PathFollow", ({ viewport, value }) => {
    const file = editor.assetFileOf(String(value("path")));
    const matrix = /* from the space of the points to the world */;
    return pointsOf(file).map((point, index) => ({
      at: toWorld(matrix, point.x, point.y),
      cursor: "move",
      label: "data.set", // name of the undo step, as in `t.command`
      tag: { content: tagOf(index) }, // a component with a `FieldRow alone="two"`, or fields like `fieldHandles`
      commandsAt: (pointer) => {
        const { x, y } = pointIn(viewport, matrix, pointer); // on the grid
        const at = ["points", String(index)];
        return [
          { name: "data.set", input: { file, path: [...at, "x"], value: x } },
          { name: "data.set", input: { file, path: [...at, "y"], value: y } },
        ];
      },
      remove: () => [/* commands of a click with Alt */],
    }));
  }),
);
```

- `adds: true` draws it fainter, for what a drag or a click makes. A click asks `commandsAt` with the place of the handle. `tether` draws a line to another point, e.g. from the handle of a curve to its point.
- `commandsAt` is asked of the handle that was pressed, as it was then, with the place of the pointer now. So it starts from the old list each time and does not add a point for every move.
- `content` reads the file again whenever it is drawn, and shows nothing if its point is gone. Keep the same component while the handle is dragged. A button in it that removes the point calls `viewport.showValues(null)` first, because the next point gets its index.
- The session only has data files of the kinds in `dataKinds` of the project (`src/authoring.ts`). For paths, register `pathKind` and `authoring` from `@takten/path/authoring`.

### Curve terrain in 2D

Create **Path Terrain** and choose **New: Hill**, **New: Road** or **New: Bank** in its **Path** field. To draw from scratch, leave the field empty, press **Shift+P** and place points. **Enter** creates the file and assigns it in one undo step. **Escape** discards the draft. Select **Terrain profile** beside **Path** to edit width, texture repeats, joins, collision and navigation.

To reuse a motion path, select its file in **Assets** and set **Surface** before assigning it to terrain. **Path Follow** accepts both kinds of path and keeps **New: Empty** for drawing motion paths. Use **Make Unique Copy** to edit one instance of a shared path.

For textured Play previews, register `pathTerrainPlugin` after the path, shapes and physics plugins, and `pixiShapes()` after `pixiRender()`. Assign **Fill texture** and **Edge texture** on the terrain entity. See the [path setup](../../features/path/README.md).

### Spatial editing

Register `graphics3D()` before the renderer and include the authoring definitions from `@takten/transform/authoring`, `@takten/camera/authoring` and `@takten/graphics3d/authoring`. For GLB and voxel models, add `@takten/media/models` to the project plugins.

- Choose **3D** or **2D** in the viewport. Drag to orbit, right-drag to pan and scroll to dolly. Press **F** to frame the selection or **Shift+F** to frame everything. Switch between perspective and orthographic projection. Select an active game camera and toggle the camera button to preview its view and return to the inspection pose.
- Alt-click an eye in the hierarchy to isolate a branch. For a drawable with a `VisibilityRange3D.chunk` reference, right-click it and choose **Solo Visibility Group** to see the matching parts of this prefab occurrence across branches. **Shift+F** frames the group. Manual hiding and locks still apply. **Exit Solo** restores the previous view. Play and saved documents use the full scene.
- Click a surface or a marker for an empty transform, camera or light. Use **Q** to select, **W** to move, **E** to rotate and **R** to scale. Choose **Local** or **World**. Snap compares the handle with the nearest candidate within five logical pixels. Hold Command or Control to bypass it. A drag commits one undo step. Escape, lost capture, a competing revision or a transform that requires shear discards the preview.
- Drag a GLB or voxel model from Assets onto the XZ plane at Y = 0. Drops outside the camera's clip range or beyond the horizon create nothing. Open the GLB to choose a scene, scrub two clips and blend their poses without starting the game. The Inspector offers clips and material slots for the selected model scene. Set the environment image on the camera's Environment 3D component.

#### Terrain brush

Register `terrainKind` from `@takten/graphics3d/authoring` in the project’s `dataKinds`. For terrain that fixed steps read, register `simulationTerrainKind()` instead. Select one editable `Terrain3D` tile with a `.terrain.json` source and choose **Terrain brush**. Set **Radius** in local meters and choose a round or square footprint. **Raise**, **Lower**, **Level** and **Smooth** change heights. **Paint** changes the vertex tint.

Choose **Foliage** to see seeded placements on each visible use of this source. **Density** sets the target probability. **Strength** sets how far the brush moves each sample toward it, with less influence near the edge. Toggle **Erase foliage** to target zero and toggle it again to restore the previous value. Hold Alt and drag to orbit. Leaving the tile breaks the line. Escape cancels the stroke. Release to record a single [terrain.stroke](../../../docs/commands/terrain.stroke.md) edit, then save the shared source.

The preview uses seed 430, 0.5 m spacing and scales from 0.8 to 1.2 on the full-resolution triangles. On larger tiles the preview follows the brush over a patch up to 64 m across. Heights, tint and collision stay independent of density. Use the [scatter example](../../features/graphics3d/README.md#scatter-from-painted-density) in Play to place the project’s own models.

#### Reviewing collision recipes

Enable [collision baking](../media/README.md#review-and-refresh) and open the scene or prefab that owns the colliders. Select a rigid body and choose **Review collision**. Check the recipes to refresh together. Each row shows the destination body. Click a selected row to inspect its geometry and cost. Choose **Destination** for a new placement. If a renamed part needs to preserve an override, select the part and choose its previous entity under **Keep child**.

Close the panel to discard the preview. **Accept** applies the entire selection in one edit. Undo restores all affected children and their accepted geometry. In 2D, select a local transform to review one mask and adjust its pivot in untrimmed pixels.

#### Bake and compare lighting

In a 3D scene, select a directional `Light3D` or a `LightProbeVolume3D`. Choose **Bake shadow** or **Bake probes** in the viewport. Check the fixed occurrences to include. The review uses their current placements and prefab overrides, including unsaved edits. Solo, camera visibility and display LOD do not change this selection.

- For shadows, enable **Cast shadow** on opaque casters. Aim the light downwards and check its texel size and height step. Choose a page side and a new `.layers.png` path. Enable **Receive shadow** on surfaces where you want to see the result.
- For probes, set **Size (m)** and the grid counts along X, Y and Z. The volume can rotate and scale uniformly. If a parent introduces nonuniform scale or shear, place the volume under an unscaled parent and adjust the box dimensions. Select the fixed surfaces and stationary point, spot or directional lights. Choose a new `.probes` path. Editing only the lights reuses the surface capture.

Choose **Bake**, then switch between **Current** and **Baked**. Closing the panel restores the current view. A changed input expires the review. Check the named source and bake again. **Save field** adds the reviewed bytes to Assets. To inspect an existing file, choose it in the **New field** menu and click **Open field**.

For shadows, **Assign to light** sets `Light3D.bakedShadow` as a separate edit. Undoing that edit restores the old binding and keeps the saved asset. Save the scene to include the assignment in a disk build. For probes, use the displayed file and source name with the project's [probe registration](../../features/graphics3d/README.md#indirect-diffuse-lighting). See the [bake coordinates](../media/README.md#bake-a-diffuse-probe-field) for matching an offline bake.

#### Terrain attachments

An editor plugin can ground static display branches with the same local feet as the game. Register the synchronous viewport callback inside the plugin scope.

```ts
import type { EditorService } from "@takten/editor/api";
import { terrainPreview3D } from "@takten/editor/viewport";
import { terrainPlacements } from "@takten/graphics3d";

export function registerGround(editor: EditorService) {
  const preview = terrainPreview3D(editor.registry, (scene) => {
    const tile = terrainPlacements(scene)[0];
    if (tile) return { ...tile, feet: { crate: { x: 0, y: -0.4, z: 0 } } };
  });
  return editor.viewportOffsets3D(preview, "terrain");
}
```

By default the factory selects the first terrain in each scene. A custom rule can select another tile, supply a survey and transform when no tile exists, or skip a document by returning `undefined`. Its optional `supports` callback receives the current preview app, field, source, pose and a world matrix lookup. Return a `contains(x, z)` predicate to exclude regions such as indoor floors, or additional `planes` to support props on a bridge. For a bridge on the same branch as its props, declare `supportParts` with the bridge’s presentation part IDs. The viewport reads the latest brush revision before drawing and applies the offset to handles and visual descendants. The Inspector keeps the authored transform. The same callback works with a headless merged preview.

#### Paint and deliver a voxel model

Open a `.voxel` asset in Assets. Select the part to edit and a palette swatch. Drag to draw, Alt-drag to orbit, right-drag to pan and scroll to zoom. On an empty grid, choose a plane and layer for the first stroke. Use a slice to reach a covered cell. Select a color role to change every use, or remap only the selected cells. The [voxel recipes](../voxel/README.md#edit-recipes) cover repeated parts, stamps, extrusion and protected regions.

In **Parts**, use the arrow keys to move between parts and fold branches. Press **F2** to edit a label. Scroll the tree horizontally to inspect long names. The controls below stay in place.

Use **Split part** to [divide a solid](../voxel/README.md#split-a-panel) along X, Y or Z. Set the number of sections or enter the grid positions of the cuts. For a frame with moving panels, select the cells inside the frame first. Preview the result and choose **Apply** to record one undo step. The cut lines follow the touching faces. Turn them off for a smooth surface.

To [add a hand](../voxel/README.md#pose-a-hand), open **New part** and choose **Left hand** (−X) or **Right hand** (+X). Set the wrist, accent color and an optional **Palm ID**, then choose **Preview**. At 1 cm per cell the hand reaches 19 cm from the wrist. **Apply** adds all fifteen parts together. Select a finger base to move its three segments, or select just the tip.

Choose **Delivery** to compare the drawing with the mesh, inspect changed cells and check triangles, geometry and texture bytes. The default exact profile preserves every cell. For a fitted copy, set a ceiling and review the differences before export. A failed fit leaves the drawing available for edits. Save the model and drag it from Assets into the scene.

#### Key a model action

Choose **Animate** from a model or its placement. A selected voxel part leads to its joint. Use **Rig** to set pivots, assign parts and add sockets. For imported characters, use **Copy take** to start from a supplied action. Author smooth skin weights in a DCC tool such as Blender before importing the GLB.

Select a joint, move the playhead and adjust a local transform under **Pose**. **Key** writes that channel. **Auto Key** records subsequent changes. Drag selected keys together or use **Curve** to inspect interpolation. Compare neighboring poses with **Ghosts** and check the trajectory with **Path**. Save, reopen the take and scrub it to check the result. If the imported skeleton changes, inspect the target mapping before **Confirm remap**.

**Game** links a take to a game clip or state machine and previews its parameters. The [runtime guide](../../features/animation/README.md#game-clips-for-3d-models) describes masks, cues, root movement and fixed-step playback.

In **Review**, choose **Sprite** for the game-size image or **Source** for the same pose rendered at twice the resolution. Choose the heading, integer zoom and background. **Placement** includes the listed attachments. **Lock framing** holds the scale and pivot across edits. **Publish** writes the full eight-direction set for this take. Use **Previous** at the same sample to compare with the accepted image. The [media guide](../media/README.md#directional-sprites) describes the generated paths and timing.

Use **Add plant** for each supporting socket. Enter the support name and inclusive sample range, then inspect the peak on the timeline. For a straight stride along +X, enter the trial distance per cycle in meters and confirm **Steady +X**. Choose the peak to select the socket target and its ancestors. Adjust the pose and choose **Key pose** to accept. Return to **Review** to compare at the same time or choose **Undo**. Use **?** for the sampling conventions and Escape to return focus. Leave contacts empty for props and airborne actions.

#### 3D physics

Register `physics3dAuthoring(geometry)` from `@takten/physics3d/authoring` with the same catalog as the game. Choose a physics preset or select a collider in the hierarchy. Its marker works even without a mesh. **Body** selects the owning rigid body.

- **R** edits physical dimensions along the shape's local axes. Box handles change half-extents in metres. Spheres use one radius. For capsules and cylinders, X or Z changes the radius and Y changes the half-height. Capsule half-height excludes the rounded ends. Catalog shapes take their dimensions from the geometry asset.
- With **W** or **E**, switch between **Transform** and **Collider** to move or rotate the entity or the shape's local offset. Select a joint and press **W**. Click **Anchor A** or **Anchor B** to switch ends. Each anchor uses its own body's frame. Release to commit one undoable change. Escape or loss of pointer capture cancels the drag.
- During Play, enable **Display → 3D Physics**. Green outlines show solids, blue-grey outlines show sleeping solids, purple shows sensors and their overlaps, blue crosses mark joint anchors, and red marks contacts and normals. The overlay reads the last committed step and follows the game's screen cameras. It starts after the first physics step.
- Pause and choose **This step** in the Inspector to change a field at the selected boundary. Drag a position or dimension label to see the candidate in yellow alongside the committed shape. Escape discards the preview. Release to record the edit, then step forward to resolve contacts. Moving a dynamic body or a character teleports it and preserves its velocity.
- Choose **Initial value** to set linear or angular velocity in `Velocity3D`. This changes the starting configuration and replays up to the selected step. **This step** shows the velocities published by physics as read-only values.

#### 3D navigation

In a scene with a `navigation3D` recipe, open **Navigation** in the 3D toolbar. Choose a map if the scene has several profiles. The preview uses the current document revision, including unsaved edits. Hover over the revision to see the map digest.

- Select a floor to isolate its walkable polygons and the links attached to it. Blue outlines mark ordinary ground and purple outlines mark cost areas. The yellow cylinder at the start shows the profile's radius and height. The panel also gives the maximum climb and slope.
- Enter world coordinates in metres under **From** and **To**. The query projects each endpoint within one agent radius horizontally and the climb plus two cell heights vertically. The orange corridor shows the polygons used by the yellow path. A partial result gives the last reachable point. **Reverse** tests the opposite direction.
- During Play, enable **Display → 3D Navigation** and choose an agent from the panel or hierarchy. Green arrows indicate open links and red arrows indicate closed links. The lower blue arrow shows requested horizontal velocity and the upper green arrow shows the current motor’s solved velocity when the agent controls it. Each arrow represents one second of motion.
- Pause and scrub the timeline to inspect the committed route, traversal action, pending searches and node budget at a step. For an agent with `Senses3D`, check the last sight sample, pending reason, blocking body and the position and step of the latest sight or noise. The perception row counts sight rays and queued hearing checks.

In a scene with a baked navigation map, open **Navigation** in the 3D toolbar to inspect walkable floors and test routes across the map, or start Play and enable **Display → 3D Navigation** to inspect agents, velocity vectors and perception while scrubbing the timeline.

## Poses

A pose is what a scene or prefab shows instead of its document for a while, e.g. a moment of an animation:

```ts
editor.showPose({
  file, // only while it is open, and no game runs
  of: "hero hero-strike.clip.json", // what it is a moment of: the inspector draws a field again only if this or its value changes
  apply: (app, entity) => showPose(app, entity("hero")!, "hero-strike.clip.json", 0.1),
  rewrite: (commands) => commands.flatMap(toKeys), // clip.record for fields with a track, the others stay
});
editor.showPose(null); // the document again
```

- Pass a new object for every moment. `apply` gets the world as the document made it, so nothing stays of the moment before, and it runs again after every change of a document or data file. It must not need a step.
- `editor.document`, `editor.selected` and `useDocument` then have the values of the pose, and with them the inspector, the tools, the handles and the values on the canvas. `editor.sourceDocument(file)` has those that are saved. `editor.activePose` is the one on the screen.
- `editor.run`, `runAll` and `drag` pass their commands to `rewrite` once, as a whole. One `component.set` can have fields with and without a track: split it, and both are one undo step. A drag keeps the pose it began with. `sendAll` goes around it, for values that are not those on the screen.
- If `apply` throws, the message is shown on the canvas with the document as it is.

`src/client/pose.ts` has the type and how the values are laid over the document, `viewport/editView.ts` writes it into the world and takes it out again.

All texts are in `src/client/messages.ts` and, for single features, in one file each of `src/client/messages/`, with the names of their commands and drags. A plugin reads them as `t.tilemap.title`. `src/client/issues.ts` turns the problems that the scene package reports into them; a message it does not know stays as it is, and `issues.test.ts` breaks scenes to find those.

## Who changes what in step 6

The editor workspaces use dedicated folders, text files and task registrations. See the [editor specification](../../../openspec/specs/module-editor-launcher/spec.md).

| Package            | Changes                                                                                                                                                                                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A resources        | `src/plugins/assets/`, `src/client/assets/drag.ts` for files from outside the browser, `messages/assets.ts`, `scripts/tasks/assets.ts`; adding and deleting files in `@takten/session` and `@takten/commands`, and the texts of their errors in `messages.ts` |
| B animation        | `src/plugins/animation/`, `src/ui/timeline*`, `messages/animation.ts`, `scripts/tasks/animation.ts`; `features/animation`                                                                                                                                     |
| C performance, log | `src/plugins/performance/`, `src/client/console/`, `src/client/play/`, `messages/performance.ts`, `console.ts` and `play.ts`, `scripts/tasks/performance.ts`; `features/debug`                                                                                |
| D paths, anchors   | `src/plugins/paths/`, `src/plugins/anchor/`, `messages/paths.ts` and `anchor.ts`, `scripts/tasks/paths.ts` and `anchor.ts`; `features/path`                                                                                                                   |
| E tiles, particles | `src/plugins/tilemap/`, `src/plugins/particles/`, `messages/tilemap.ts` and `particles.ts`, `scripts/tasks/tilemap.ts` and `particles.ts`; the commands of `features/tilemap`                                                                                 |

Everything else in this package belongs to its owner: say what is missing instead of adding it, above all in `editor.ts`, `app.tsx`, `fields.tsx`, `viewport/`, `layout/`, `api.ts`, `package.json` and the shared lists (`plugins/index.ts`, `messages.ts`). Controls that are missing in `src/ui` can be added there as files of their own.

- Panels at the bottom are in the order problems, console, performance, history, tiles, generated tiles, animation. Every preset has them in `below` in `layout/presets.ts`.
- Fields of files look like those of components: the unit stands muted beside the label and is the one the inspector has (`px`, `px/s`, `s`), X and Y or width and height are one line (`FieldPair`), and what means the same as a field of a component has the title of that (`fieldName`).
- An icon that `src/ui/icon.tsx` doesn't have can be `{ path }`, as in `src/plugins/wfc`.
- `PlayServiceKey` provides the running game for plugins that require it. `play.state.state.run` is null while nothing runs, otherwise `run.app` is the game, `run.state` has the steps, and `run.seek(step)` pauses there.
- The menu for what is drawn over the running game goes to the top left of the canvas, where the tools are while editing. C writes it in `src/client/play/` and adds one line for it beside `<ToolBar>` in `viewport/plugin.tsx`.

## Moving and going back

The arrow keys move the selection by a pixel, with Shift by the size of the grid. Presses that follow each other closely are one undo step. The first of them waits until everything before it is done, e.g. an undo, because only then it is known what moves, and from where (`viewport/nudge.ts`). For the same reason the shortcuts of undo, redo and save are not blocked while an answer of the service is on its way (`follows` of an action).

A click on an own step in the history goes to the state after it, by undoing or redoing the steps between. Steps of somebody else stay as they are; the menu of a step takes back only that one. Undo and redo say what they changed.

A field that differs from the prefab has a pink mark with a menu: back to the value of the prefab, or into the prefab and all its instances. A new entity gets the layer above what is drawn in front at its place.

## Playing

In the Console, choose **Replay events** in the Source menu to inspect inputs, scene switches, edits, service observations, hash mismatches and faults. Filter by event type or search the list. Select a step to navigate the current run. A fault at 37 that restored step 36 shows both numbers and opens step 36. Scene changes, overrides and failures also appear on the timeline. The [CLI and MCP replay tools](../cli/README.md#read-only-replay-inspection) open their own copy of the recording.

Play starts from the authenticated session's accepted scene, prefab, data, table and translation edits. `PlayService.start(scene, { source: "disk" })` selects saved inputs. Pass `expectedRevision` to require a specific revision. `run.revision` identifies the captured input, including for a replay import. A new start captures later changes.

The page must have the same executable code as the selected input. If Play lists modified source buffers, save or discard those edits and reload, or select disk. Play checks the version of assets loaded later and reports a stale asset by path if its contents have changed.

The viewport footer shows the drawn step, game time and playback status. A separate marker shows a pending destination. Use F9 or press Space on the timeline to play or pause. Left and Right move one step, Shift moves ten, and Home and End jump to the retained endpoints. F10 steps forward and Shift+F10 steps back. Click the game to give it keyboard input and press Escape to return to playback. Open the status for details and recovery, or the recording menu to import and export a `.takten-repro`.

Playing from history consumes the recorded inputs up to the last step and pauses. Playing again starts at the first retained step. **Return to live** restores the captured live frame when available. **Take over** starts a separate attempt at the displayed step. **Return to original** restores the original cursor and recording. Changes in the Inspector also use a separate attempt. **Initial value** replays from the edited starting state when the recording includes it. **This step** applies a temporary override at the current step. Export the recording to retain step overrides.

`edits.ts` keeps what was set apart from what the game did with it later. The list outlives a reload of the page, which comes with every change of the code. Stopping and starting again ask about it first (`offer.ts`, `writeBack.tsx`), and it is only emptied once it is written or given up. After a reload there is no run to go back to, so the question stays until it is answered. `keep.ts` compares it with what the documents have now, and writes it into the entity or its prefab as one undo step. Fields that are state, e.g. a velocity, are never chosen by themselves. Two instances cannot write different values into the same field of one prefab: the dialog says so, and one of them has to be given up first. A value can only refer to an entity that is there where the value goes: one that the game created or that was deleted since is not in the scene, and a prefab only knows its own. The row says so and cannot be ticked. Prefabs are written before everything that uses them, and then every instance gets what was ticked for it, so no order of the rows changes the result.

Lists, texts, what systems write themselves and files that steps read cannot be set in a running game.

### Inspect a light during Play

Pause on the step you want to compare. Open **Performance → Frame Debugger → Capture Frame**. Under **Lighting**, choose a camera or texture target. The heatmap shows local light candidates for each tile. Choose a depth band to narrow the candidates. Open **Light source** to search by ID, light type or exclusion reason.

Click the heatmap, use the arrow keys for single pixels or enter X and Y in physical view pixels. **Sample pixel** requests a new capture at that position. The RGB controls show how much the selected lamp contributes and how much light its shadow blocks. The samples exclude editor helpers such as physics contact markers. Check **Intensity** for a lamp set to zero. Particle lights with a birth ID can be sampled again while the same particle is alive. Check **Geometry reference** for material, depth, range, cone, sky and probe weights. A mapped spot or point light shows the projected depth in one or six views. Bright pixels are closest to the light. The projection details show static and dynamic reuse. A dash marks unavailable timing. **Recapture** clears the sample and refreshes the tables independently of other tools sampling the same frame.

Use the same camera, source and pixel in the [CLI lighting audit](../cli/README.md#check-a-light-at-a-pixel) to repeat the comparison.

## Layout

`editor.workspace` keeps two things apart. The `Layout` is what the user arranged: regions with their size, groups of tabs, closed and pinned panels. `arrange` derives from it what is on the screen, given the selection and the size of the window, and nothing of that goes back into the layout. So a small window folds regions, and a larger one shows them again.

- A region is `open`, `auto` (there while one of its tools fits the selection) or `edge` (folded to a strip).
- From a strip at the side, a panel opens above the canvas. The bottom always docks. Until the user gives it a size, it is only as high as its panels need when they open.
- Panels the user opened (`choices`) stay, whatever is selected. Others make room while they are `empty`.
- Nothing moves while a pointer is down.
- `src/client/layout/presets.ts` has the presets. Changed and named layouts are kept in the browser, for each project. Layout changes have their own undo, `Undo layout change` in the command palette.
- Every move is in the menu of the panel and in the command palette, not only a drag.

## Controls and styles

`src/ui` is the only place that uses Base UI. The rest of the editor and its plugins take every button, field, list and popup from there, so that keyboard, focus and looks are the same everywhere. What is missing is added there, not next to the panel that needs it.

### Labels and contextual help

Show what a tool does through its control, selection state and direct feedback. Keep visible text for decisions, ambiguous actions, measurements and consequences. Give icon buttons accessible names and short tooltips. Avoid repeating the tool, selection or instructions across the toolbar, canvas and status area.

Put extra guidance behind a small **?** button near the relevant controls. Use the shared popover with short action and gesture pairs. Support pointer and keyboard activation, Escape and focus return. Opening help must preserve the canvas, selection and layout. Keep errors and the impact of a pending edit visible at the decision point.

### Style tokens

Styles are written with StyleX and use only the tokens:

```tsx
import * as stylex from "@stylexjs/stylex";

import { Button, FieldList } from "../../ui";
import { color, space } from "../../ui/tokens.stylex";

const styles = stylex.create({
  form: { display: "grid", gap: space.l, padding: space.xl },
  hint: { color: color.muted },
});
```

- Light and dark are the two halves of `light-dark()` in a token. The density replaces the tokens of `size`. No component asks for either.
- Tokens have to be in a file that ends with `.stylex.ts`, and are imported by that name. StyleX turns the path of the file into the names of the variables.
- `src/styles.ts` compiles only files in `src` of this package. The engine and projects cannot use StyleX.
- `src/ui/reset.css` is the only plain CSS.

`bun run overview` shows every component in every state. The part behind `#` chooses the look, e.g. `#dark,roomy`; `PORT` sets the port.

The page contains the production build of React (`src/react.ts`), although the game in it is a development build. The overview has React's own checks, so it is the place to look for its warnings.

## Looking at the whole editor

```bash
bun run looks <folder> [--only 1440-light-compact]  # pictures of states and layouts, contrast, cut-off texts
bun run tasks [folder] [--only 7,8,tilemap]         # tasks, with their clicks, drags and keys
bun run handles [folder]                            # drags every kind of handle and compares what is saved
bun run labels                                      # whether the inspector cuts off the name of any field
```

They need Chrome, and work in a copy of the checkout with a server of their own. `scripts/page.ts` uses the page like a person does; `scripts/editor.ts` opens the editor in it.

`scripts/tasks/everyday.ts` has the tasks with numbers. Every other file there has those of one feature and goes by its name; a new file is found by itself. It exports `tasks(person)`, which returns a list of `{ title, run }`. What `person` does is counted, what `page` and `editor` do is not.
