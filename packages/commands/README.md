# `@takten/commands`

The only way to change scenes, prefabs and data files such as tile sets. The editor, the command line and agents run the same commands, so each of their edits can be undone, logged and repeated.

```ts
const session = new EditSession({ registry, documents });
const file = "scenes/room.scene";

const me = "user:3f2a"; // one per browser tab

session.run(
  "entity.create",
  {
    file,
    entity: "lamp",
    preset: "sprite/sprite",
    components: { Transform2D: { x: 40 } }, // wins over the preset
  },
  me,
);

const drag = session.begin(me, "Move lamp");
for (const x of pointerPositions) {
  drag.run("component.set", { file, entity: "lamp", component: "Transform2D", fields: { x } });
}
drag.commit(); // one undo step; `drag.bail()` would leave no trace

session.undo(me);
```

- **All or nothing.** A command that fails, or would leave an invalid document, changes nothing. `CommandError` has a `code`, a message and the places in the documents.
- **Undo per source.** A source is `user:<id>`, `agent:<id>` or `file:<id>` (changes on disk), each with its own stack, so two browser tabs never undo each other's edits. `dropSource` forgets the stack of one that is gone; its changes stay. Undo is by field, so undoing your move keeps the colour an agent set since. It is refused with `CONFLICT` if another source changed the same field later. `undoStep` takes back one older step of anybody, as a new step of whoever asks, with the same checks.
- **One transaction at a time.** While one is open, everything else fails with `TRANSACTION_OPEN`.
- **Instances.** Setting a field of a prefab instance stores an override; a value equal to the prefab's drops it.
- **Reparenting.** `entity.reparent` keeps the local transform by default. Pass `keepGlobal: true` to preserve world space. A spatial branch requires `Transform3D` on the moved root for this option. It writes a complete local pose, walking through grouping parents to the nearest spatial ancestor. A singular parent or a result that requires shear rejects the move. Cycles, mixed 2D and 3D chains, dual transforms and zero quaternions reject the entire command batch before any preview or undo entry is published.
- **Presets.** `entity.create` with a `preset` creates ordinary components. A child of the preset gets the id `<entity>-<child>`.
- **Copies.** `copyEntities(documents, registry, file, ids)` returns plain JSON for the clipboard; `entity.paste` adds it to the same or another document. Ids are new (`lamp-2`) and references among the copied entities follow. A reference to something that was not copied is kept in the same document and refused in another. A prefab instance stays an instance; an entity from inside one is copied as a plain entity.
- **Prefabs.** `prefab.extract` saves a branch as a new prefab and leaves an instance; `prefab.makeLocal` does the opposite. In a prefab that is used elsewhere, the same step moves what variants and instances change about those entities to the new ids, through any number of nested prefabs. If some entity of some file would not be the same afterwards, e.g. because an instance has added one with the new id, the command is refused and names the files and entities.
- **Renamed layers.** `names.rename` replaces a layer or bus name in every document, after the code has the new one.
- **Files.** `asset.rename` renames or moves a file or folder of the project, with every reference in scenes, prefabs and data files, in one undo step. `asset.add` and `asset.delete` bring pictures, sounds and other files into the assets folder and out of it. See [Files](#files).
- **The log is JSON.** `replayLog(session, log)` repeats it on the same documents. Commands therefore depend on nothing but the documents, the registry and their input.

- **Changes are small.** An event has one op per changed value: `{ file, path: ["entities", "lamp", "Transform2D", "x"], before, after }`. `applyDocumentOps(documents, ops)` brings the copy of a client up to date, and entities that did not change stay the same objects.

`session.commands` lists every command with its description and Effect Schema input. Add your own with `defineCommand` (`emptyInput` for a command that takes no arguments) and `new EditSession({ commands })`.

## Data files

A component refers to a shared value (a particle effect, a path, a tile set) by asset path, so any number of components can use one file. To edit such files in the same session, with the same undo, give it their formats:

```ts
const kinds = [tilesetKind]; // a `DataKind` from the package that owns the format
const file = "maps/cave.tileset.json";
const data = new Map([[file, parseData(tilesetKind, text, file)]]);
const session = new EditSession({ registry, documents, kinds, data });

session.run("data.set", { file, path: ["grid", "width"], value: 32 }, me);
session.kindOf(file)?.serialize(session.data.get(file)!); // text to save
```

- A `DataKind` checks a file (`normalize`) and writes it (`serialize`). It runs after every command and after an undo under later edits, so a file is never left invalid.
- `readerKind({ suffix: ".curve.json", read: readCurve })` makes the `DataKind` of a format that the game reads with a `DataReader` function. The file keeps what was written: nothing is left out or added, keys are sorted.
- To capture geometry used in fixed steps, declare `simulationAssets` with `runtimeContent`. Return each placed part's simulation inputs from `placements(scene)`. Give `source` an asset-relative path for a required file, or explicitly set it to `null` for geometry derived entirely from the scene. Both forms affect replay and Play compatibility.
- Data files are in `session.data`, not `session.documents`: they may hold lists, scenes may not.
- Changes are per value: objects by key, lists by index. A list whose length changed is one change. `applyDataOps` applies the `ops` of an event to a client's copy, so a big file does not have to be sent again.
- `document.write` creates, replaces or deletes a file and `data.set` changes one value. A package can add commands for its format with `draft.dataFile`, `draft.setData` and `draft.replaceData`.
- In big files, keep the parts that did not change (`===`), in the command and in `normalize`: `normalize` gets the previous version and can skip them.
- References inside data files to entities are not followed by `entity.rename`. `names.rename` reaches the formats that have a `renameName`, `asset.rename` and `assetUses` those that have `assets`.

## Files

```ts
const session = new EditSession({ registry, documents, kinds, data, assetsDir: "assets", disk });

assetUses(session, "assets/slime.png"); // [{ file, entity: "slime", field: "Sprite.texture", path }]
session.run("asset.rename", { from: "assets/slime.png", to: "assets/foes/slime.png" }, me);
codeUses(texts, "assets/slime.png", { assetsDir: "assets", isFolder: false }); // [{ file, line, text }]
```

- **`disk` is a `ProjectDisk`,** whose functions work at once. The files move before the step is in the history. If one cannot be moved, the others are back where they were, and nothing else has changed. Undo and redo do the same. Without `disk` only documents and references are renamed, so a host that keeps its project on one has to pass it.
- **Refused, never guessed:** something else has the new name (`TARGET_EXISTS`), a file to move has unsaved edits (`UNSAVED_FILE`), the disk says no (`MOVE_FAILED`, with every file that could not be moved back), or `disk.ownerOf` says why a file has to keep its name, e.g. the picture of an imported map (`NOT_ALLOWED`; undo is refused too then). `document.write` with `null` asks `ownerOf` as well, and also refuses to delete a document that another one names; that does not hold for changes by `file:`, which have already happened on the disk. A change of case only (`a.png` to `A.png`) works, also for folders, unless files have come into the folder that would get another path too (`NOT_ALLOWED`).
- **Every file in the assets folder can be named.** A reference is `file#fragment`, as in `hero.png#xywh=0,0,8,8`, and a full URL is loaded as it is. So no file there gets a path with `#`, or one that begins like a URL, as `fx:boom.png` does right below the folder (`NOT_ALLOWED`, before anything moves). `canBeNamed` of `@takten/assets` is that rule, made of the functions that the loaders read references with. Every other name works, also with `?`, `%`, `&` or spaces. A file that came in with such a name from outside keeps it wherever it moves, also with its folder, and can get a better one. Only what is new in its path has to be a name for references, which is `canBeRenamed`: the folders that it stays in and the names that it keeps are as they were. So it gets no other name that references cannot hold, comes to no folder with such a name that it was not in, also not one that is called like its own, and to no place where its name begins a URL. Undo is never refused for it.
- **One path per file.** Every path that `disk` gives or gets is the one on disk; `disk.diskPathOf` says it for a document that the session has in another spelling. `disk.sameName` says which paths are one on this disk. Where upper and lower case are the same, `disk.spelling` says how a folder is written, and `asset.rename` and `asset.add` put files into that one. There, what would differ only in case from a document that is not on disk yet is refused with `TARGET_EXISTS`, for undo and redo too.
- **A rename by `file:`** has already happened on the disk: only documents and references follow.
- **A step of its own:** none of the three can be part of a transaction, because taking back a drag must not move files.
- **Adding and deleting are moves too,** from and to `.takten/files/<any new folder>/<name>` (`STAGED_FILES`), so undo has the same bytes. A host writes an upload there and then runs `asset.add`. It empties that folder when it starts, when no step can need it any more. Scenes, prefabs and data files are written and deleted with `document.write`.
- **`asset.add` never replaces a file** (`TARGET_EXISTS`); the host picks another name. **`asset.delete` is refused** while something names the file: in the session (`NOT_ALLOWED`, with every place), or only on disk (`UNSAVED_FILE`), because whoever quits without saving still has that scene. The latter holds for undoing `asset.add` too: save, then undo.
- **Somebody else can change those files between a step and its undo or redo.** If a file to move has another content than when it last moved, that is refused with `FILE_CHANGED`; if it is gone, with `NOT_FOUND`; if its old place is taken, with `TARGET_EXISTS`. The issues name the files, nothing has moved, and the step stays the next one until `discardUndo` gives it up. An undo or redo that would bring back the name of a file that somebody else has moved away since is refused with `CONFLICT`.
- **`moves` come before `ops`** in events and history entries, and `ops` use the new names. A client calls `applyMoves`, then `applyDocumentOps` and `applyDataOps`.
- **Moved files keep their bytes.** Files whose references changed are written again by whoever saves. After an undo, `session.documents` and `session.data` have the same objects as before the step, so a host that remembers the text of each can write that text again.
- **Code is not changed.** `codeUses` finds the lines of code and of `takten.json` that name the file. It does not find paths that are put together, except those that begin with a renamed folder, like `foes/${name}.png`. Files that name others in formats the session does not know, like the pages of a `.fnt` font, are not found either.
- **Which fields name files:** all with an `asset` hint, except the kinds `string`, `part` and `sequence`. A data format says it with `assets`, which `findAssets` helps to write.

## Documentation

`docs` has a page for every component and command of the engine and `llms.txt` as the index. They are generated from the authoring entries, the doc comments in the code and the command table:

```sh
bun packages/commands/scripts/docs.ts          # write
bun packages/commands/scripts/docs.ts --check  # fail if a page is outdated
```

`takten docs` does the same for a project, with its own components and commands, in `.takten/docs`.
