# `@takten/assets`

Files by handle. A handle is a whole number made from the kind and the path, the same on every machine, so it can stand in components, snapshots and hashes.

```ts
const assets = app.get(Assets);
const hero = assets.texture("hero.png"); // starts loading
const cell = assets.texture(regionPath("sheet.png", 32, 0, 32, 32));
const jump = assets.asset("sound", "jump.mp3");
assets.defineSequence("walk", ["walk1.png", "walk2.png"]);
yield * assets.whenLoaded(); // fails with AssetLoadError naming every path that failed
yield * assets.whenLoaded([hero, cave]); // only these and what they need, such as the images of a tile map
```

The backend that uses a kind of file loads it: `setLoader("texture", loader)`. Simulation code must not ask for `status`, because loading ends at a different step on every machine. Files that the simulation reads (tile sets, behaviour trees) go through `createDataAssets`.

## Freeing memory

For effects that must play immediately even after a memory warning, retain their handles on scene entry.

```ts
context.onCleanup(assets.retain([impact, pickup]));
```

Each call protects the handles and their dependencies until its cleanup runs. Replacement loads keep both generations protected until the swap. The last cleanup schedules the usual scene release. Retaining restarts released files, so wait for `whenLoaded` before playback.

```ts
assets.release(oldScene, nextScene); // handles; frees what only the old one needs, and what is still drawn stays
assets.releaseUnused(30); // everything that was not used for 30 seconds
builder.use(memoryPlugin(platform.lifecycle)); // the same when the host runs out of memory
```

`memoryPlugin` frees what was unused for 30 seconds on `low`, and everything that the last frame did not use on `critical`. Games started by the build have it already.

A freed asset has the status `released`. Its handle stays valid, and it loads again as soon as something draws, plays or names it; until then it is missing on screen. To have it in time, wait for `whenLoaded(handles)` before the scene starts, which loads again what was freed. Nothing in the World changes.

| Kind                              | Freed when                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------------------- |
| Images                            | No region of the image was drawn. The pages of an atlas and the frames of a sequence too |
| Pictures that a camera draws into | Never: there is no file to load them from                                                |
| Sounds                            | No voice plays them                                                                      |
| Fonts                             | Never: hosts cannot take a font back. The pages of bitmap fonts are images               |
| Files that the simulation reads   | Never: a step cannot wait for a file                                                     |

## Scoped prefetch

Use `assets.declare(kind, path)` to obtain a stable handle without starting I/O. Inside an Effect scope call `yield* assets.prefetch({ id, revision, roots: [{ asset: kind, path }] })`. Concurrent readers share the loader. Closing the final speculative reader interrupts pending work. Ready readers pin installed dependency versions through replacement until their scope closes. Check `lease.inspect()` for terminal invalidation before use. The revision labels the requested group. Runtime validity tracks the installed values.

Ordinary requests and `assets.retain(handles)` take priority. A renderer that needs files for a declared set passes `priority: "preparation"` to `prefetch`. A visible detail level or shadow uses `assets.retain(handles, { priority: "detail", excess })`. Other prefetches are speculative. The model loader chooses the strongest remaining reader when a slot opens, including readers inherited through the loader's `needs` callback. It breaks ties by largest excess and then logical path. A later reader can promote queued work. Releasing it removes its demand without interrupting a shared load.

The Pixi model loader runs up to `residency.maxLoads` model loads at once (default 2). Additional models wait for a slot before starting I/O or reserving bytes. Requests for the same model share a load. Its source, staging and estimated device limits default to 256, 128 and 384 MiB. Configure them through `residency`. A streamed image or geometry group larger than the per-frame allowance (default 2 MiB) fails mandatory preparation or keeps optional detail on its base.

Before reading the parts, the loader reserves the declared buffer lengths and decoded RGBA8 image bytes against both source and staging limits. After parsing, it checks the device estimate before publishing the model. This covers the shared geometry buffers and every bound texture with its mip chain. Samplers and UV transforms can share pixels. Color and linear data require separate storage, as do different mip policies. A rejected load releases its reservations. A published model releases staging immediately and keeps its source and device reservations through its last reader. A capacity failure reports the path and required and available bytes. A deferred level can try again once the failed reservation fits. A pinned old revision continues to count until its last reader leaves.

## When the network is gone

A file that does not come because of the network, or because the server is busy (408, 429, 5xx), is tried again after 1, 2, 4, 8, 15 and 30 seconds. Its status stays `pending`, so `whenLoaded` and `prepareScene` go on waiting. A missing file (404) or one that cannot be read fails at once, with its name. A kind that nothing loads is a mistake in the game: `whenLoaded` rejects at once with a `NoLoaderError`. While a game starts, the error also names the entity and field, if the scene names the file, and the plugin to add.

`connectionPlugin(platform)` ends the pause as soon as the device is online again or the player is back, with a new minute of attempts, and nothing is tried in the background. Games started by the build have it already.

```ts
const lost = assets.failures().filter(({ state }) => state !== "broken");
const seconds = (Date.now() - Math.min(...lost.map(({ since }) => since))) / 1000;
if (lost.length > 0 && seconds > 2) showNoConnection();
```

| `state`    | What it means                      | What a game can do                                                          |
| ---------- | ---------------------------------- | --------------------------------------------------------------------------- |
| `retrying` | Another attempt runs or follows    | Show that it waits. `retry(handle)` tries now                               |
| `stopped`  | The minute is over                 | Offer "try again": `retry(handle)`, or `whenLoaded(handles)`/`prepareScene` |
| `broken`   | No such file, or it cannot be read | Nothing: the makers have to repair it                                       |

Steps never wait for a file. A game that has to wait holds its time, and a switch to a scene is refused as long as files are missing that steps read.

A loader gets this by letting the `DownloadError` of `platform.fetchText` and the others through in the Effect error channel, or as the `cause` of its own error.

## Writing a loader

A file that names other files asks for them within the second parameter of `load`, as in `load: (path, needs) => Effect.map(read(path), (text) => needs(() => parse(text)))`. Without it `whenLoaded(handles)` does not know them. `createDataAssets` does it for its `parse`.

Tools can replace a file, publish several files together or supply an immediate value from an unsaved document.

| Who                                  | Call                                       | When it is there                                                                      |
| ------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------- |
| A tool that saw a file change        | `registry.reload(kind, file)`              | At the start of the frame after it loaded; a file that cannot be read changes nothing |
| A tool updating connected files      | `registry.reloadGroup(group, observer)`    | Together at a frame boundary after validation and device preparation                  |
| An editor with content not saved yet | `binding.replace(path, () => parse(data))` | At once; if it throws, nothing changes                                                |

Use `reload` for a single changed file, including a first load already in progress. The loader must implement `fileChanged`. All active regions of one image follow the same replacement. Use `binding.replace` for immediately available data that a frame cannot still be drawing. `createDataAssets` exposes this operation.

Pass `{ id, revision, roots: [{ asset, path }, …] }` to `reloadGroup`. The registry returns `false` before staging if a file lacks a reloadable loader or an installed handle, or if an active region is still loading or failed. Declare cold siblings separately and let their first consumer load them. The editor groups installed model levels with their source and supplies the same proposed clips and machines in `observer.related.model3d`.

Each loader can use `stageReplacement(previous)` to prepare its candidate privately and report whether its device is still current. The registry waits for external dependencies and calls `observer.ready()` when all candidates are staged. At the next `advance`, it checks their dependencies and device generations, runs each loader's `validateReplacement` and calls `observer.commit()` once. Validate any associated data before changing it in this synchronous callback. Returning `true` installs every member before retiring any old value. Returning `false`, losing a dependency or superseding a candidate cancels the group. `failed(error)` reports the group and revision on error. `cancelled()` and `failed(error)` allow tools to discard their private changes.

`missingInSteps(handles)` names which of these assets have not loaded, for an error before the step that would need them. Whoever calls it knows which files steps read; for a scene that is the hint `inSteps` of each field. Of the files that these need, it names the kinds whose loader has `readInSteps: true` (`createDataAssets` takes it as an option): the tile set of a map, but not its picture.

A loader with `inUse` lets its values be freed. An asset counts as used in every frame in which `binding.get(handle)` was called for it, so whoever keeps a value longer calls `get` each frame, also while it is hidden. `inUse` adds use that no frame sees, like a voice that still plays. `shared` names what can only go together, like the image of several regions.
