# `@takten/save`

Settings, progress and runs on top of `platform.storage`: typed, migrated, repairable, safe against being killed at any moment, and merged across devices.

```ts
import { Effect, Schema } from "effect";

const Settings = defineSave(
  "settings",
  1,
  Schema.Struct({
    volume: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })).pipe(
      withDefault(0.8),
    ),
    keys: Schema.Record(Schema.String, Schema.Array(Schema.String)).pipe(
      withDefault({ jump: ["Space"] }),
    ),
  }),
);

// Inside an Effect.scoped(...) block (e.g. game.configure):
const device = yield * openSaves(platform, "device", { onError: showError });
const settings = yield * openDoc(device, Settings);
settings.subscribe((s) => audio.setVolume(s.volume));
settings.edit((s) => void (s.volume = 0.5)); // applies at once, is stored soon after
```

Saves with slots need no document:

```ts
const player = yield * openSaves(platform, playerId, { onError: showError });
yield *
  player.save(
    Run,
    "slot1",
    { coins: 12 },
    { label: "Cave 3", playTime, summary: { level: 3 }, thumbnail },
  );
yield * player.begin(Run, "slot1", {}); // "New game", also over an old one; see "Merging"
const run = yield * player.load(Run, "slot1");
const menu = yield * player.list(Run); // newest first, loads nothing
```

For lightweight single-key records (settings, flags, tutorial state) without profiles, directories, history or cloud sync, import `@takten/save/kv` (`openKv`). It reuses `defineSave`, `.next()` migrations, sparse defaults, repair and atomic dual-copy writes on two storage keys (`<key>/0`, `<key>/1`).

`list` returns `slot`, `label`, `playTime`, `summary`, `thumbnail`, `time`, `version` and `size` in bytes. Label, summary and thumbnail together may take 16 KB, because the directory with all of them is written with every save; the history keeps no thumbnails in it. A document gives them with `describe: (value) => ({ summary: { level: value.level } })`. If they are too large it is stored without the thumbnail, if need be without any of them, and `onError` is told.

## Kinds and profiles

A **kind** is one format with its own versions. A **profile** is one owner. Keep them apart by who they belong to:

| What        | Profile     | Typical use                                                                   |
| ----------- | ----------- | ----------------------------------------------------------------------------- |
| Settings    | `"device"`  | `openDoc`; every field has a default                                          |
| Progress    | player's id | `openDoc`; things earned are `pinned`. New game: `resetAll()`                 |
| Current run | player's id | `save` to slots, or `openDoc` with `initial`. New game: `begin`, `resetAll()` |

Profiles share nothing. When the player changes, `yield* store.close()` (or close its `Scope`) and open another store: changes that are still waiting are stored with the player who made them. `listProfiles(platform)` names them all, `store.deleteAll()` removes everything of one.

`store.write((tx) => { tx.save(...); tx.begin(...); tx.delete(...); tx.doc(doc); })` stores several changes of one profile together or not at all, e.g. the coins of a run that ended and the deletion of the run. Deleting a slot also ends what was changed in an open document of it; the document begins anew. All open documents of a store are always stored together, except one in conflict with another tab: it waits for `reload()` or `overwrite()`, and the others are stored.

## Defaults

Defaults are part of the schema: `withDefault(schema, x)` (or `schema.pipe(withDefault(x))`, which wraps `Schema.withDecodingDefaultKey` with cloning of mutable defaults), and `withDefault({})` for an object whose fields all have one. A file holds **only what was set**; the rest is filled in each time it is loaded. After an update with other defaults:

- A value nobody chose follows the new default. This needs no new version.
- A value somebody chose stays, also if it equals the old default. In a document every assignment is a choice; `save()` counts every field it is given.
- Objects are merged field by field and records entry by entry. Lists are one value: any change in a list makes the whole list chosen.
- Deleting a default entry of a record is remembered. `edit((d, reset) => reset(d.audio, "music"))` makes a field follow its default again, `resetAll()` everything.
- `pinned(schema)` never follows its defaults: it is stored in full from the first save on, also inside lists. Use it for what belongs to a game in progress, such as starting coins. Counters merged with `"sum"` are always pinned, because the start counts.
- `pinned`, `mergeWith` and `repairWith` return a marked copy. A schema used for several fields can be marked differently at each, and a mark stays when the schema is refined, annotated or given a default afterwards.

`defineSave` refuses what text cannot hold or what would change with every load: `Schema.Date`, `Schema.BigInt`, `Schema.ReadonlyMap`, `Schema.ReadonlySet`, `Schema.Symbol` and transforms. Store a number, an array or a record and convert it in the game. Values that text cannot hold (`NaN`, `Infinity`, a `Map`, `undefined` in a list) are refused with `INVALID` and their place.

`load` then `save` of the whole value makes every field chosen. Use a document where that matters.

## Versions

```ts
const Run = defineSave(
  "run",
  1,
  Schema.Struct({
    gold: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(10))),
  }),
)
  // `old` is typed by version 1, the result is checked against version 2.
  .next(
    2,
    Schema.Struct({
      coins: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(20))),
    }),
    (old) => (old.gold === undefined ? {} : { coins: Math.round(old.gold) }),
  );
```

- A migration gets a copy of what was set (typed as `SparseInput<Input<S>>`, where fields and nested structs may be omitted). What is missing has to stay missing to follow the new default. `context.filled` has the old values with defaults, `context.removed` the deleted default entries, to change if their record moves.
- Never edit a released version; add the next one. To drop old versions, start the chain later. In particular, if a new field with a default can violate an existing cross-field `.check(...)` constraint on old saves (for example `hp + speed <= 10`), bump the version and reconcile the values in `.next()` rather than relying on in-place default filling.
- The stored save stays as it is until the game saves again, and then goes to the history.
- Keep an exported save of every released version in the repository and test them:

```ts
expect(checkSamples(Run, { "1.0": sampleV1 }).problems).toEqual([]);
expect(checkSchemas(Run, { 1: "5d0c9a1e", 2: "90b3f7c2" })).toEqual([]);
```

- `checkSchemas` fails when the schema of a version was edited, and says what to do. The first run prints the fingerprints to write down. Defaults, descriptions and the order of fields do not count; the code of refinements, transforms and migrations is not seen. Migrating schemas from zod to Effect Schema changes every fingerprint baseline once (because the JSON Schema generator changed), so recorded baselines must be re-recorded after migrating; an update of `effect` may also change every fingerprint.

## Loading

`load` never writes. Its `status` is:

| `status`     | Meaning                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| `empty`      | Nothing there                                                                                                      |
| `ok`         | `value`                                                                                                            |
| `migrated`   | `value`, from an older version                                                                                     |
| `repaired`   | `value` as it would be after a repair, and `changes`: what, where, why, before and after                           |
| `unreadable` | `error`; not even an earlier version is good                                                                       |
| `newer`      | Written by a newer game. Saving there is refused, also with `overwrite`; only `delete` with `overwrite` removes it |

`load` can also fail through the Effect error channel. `SaveError` with code `CORRUPT` means the committed directory cannot be determined. `SaveError` with code `NEWER` means a readable directory uses an unsupported storage layout. Host I/O errors are `PlatformError`.

For `repaired` the game decides: call `acceptRepair`, ask the player first, or leave it. Every valid part is kept. A number outside its limits is clamped, a list that is too long keeps its first elements, anything else goes back to its default, and a list element or record entry that cannot be saved is dropped. `repairWith(schema, "default" | (broken) => value)` changes that for one place. If the text itself is lost, the last version from the history whose text is intact is proposed, repaired as well if it has to be. The damaged original is kept (the last two per slot) and can be exported: see `history`.

`openDoc` refuses a save that needs a repair with `DAMAGED`, unless it is given `repair: true`. An update that lowers a limit makes good saves need one, so a game without a question of its own passes it.

**An `unreadable` save** makes `openDoc` reject: with `CORRUPT`, or with `INVALID`, `TOO_OLD` or `MIGRATION` if the text is fine but this game cannot make a save of it. Do not delete it at once. First sync, which can bring back the cloud's save: see [Starting the game](#starting-the-game). Without one, offer `export` for support, and `delete` only when the player wants to begin anew.

A failing migration is a bug in the game: the save is `unreadable`, and no older version is proposed in its place.

If only the stored text is damaged and a document of the slot is still open with the same save, `acceptRepair` and `sync` store that one, and nothing is lost.

## History

Each slot keeps its last 3 versions (`history` in `defineSave`, 0 to 20). `history(kind, slot)` lists them; `restore(kind, slot, rev)` goes back if the text of that version is intact and this game can load it, and the version it replaces stays in the history, so that can be undone. If an update has lowered a limit since, the next `load` proposes the repair. With autosave every second three versions are three seconds; `historySpacing: 60_000` keeps them at least a minute apart.

## Writing

- Documents store themselves `autosaveDelay` (1 s) after the first change, when the game is hidden, and on `flush()` and `close()`. Errors in the background go to `onError`; the changes are kept and stored with the next ones. `flush` and `close` reject.
- `save`, `copy`, `import`, `export` and `restore` work on what is stored. `flush()` before them if a document of that slot is open, and `reload()` it after `import` or `restore`.
- **Two writers** (tabs): a write or `delete` only touches the version this store or document has seen. Otherwise it rejects with `CONFLICT` and writes nothing; then `reload()` or `overwrite()` the document, or pass `overwrite: true`.
- **Full storage vs single-key limit:** before a directory commit, a full device can cost the oldest history of the profile. If that is insufficient, the write fails with `FULL`. A single-key size rejection fails with `TOO_LARGE` without deleting history.
- **Mirror failures.** A `PlatformError` can occur after the requested payload transaction commits, or during profile registration, empty-slot indexing, or quota eviction before the payload transaction commits. Reload before deciding whether to retry. A `kv.update()` callback can commit before a mirror `PlatformError` as well. Reload before retrying a non-idempotent update.
- `compression: lzw` makes typical JSON several times smaller. Exports are not compressed. Keep passing it as long as there are saves written with it.

The Web storage adapter supplies `storage.withLock` through Web Locks on HTTPS and localhost. Mini-game instances using the same WeChat or Douyin API share one storage handle, so their saves run in sequence even when developer tools expose browser APIs. A custom host can supply `lock` to override its storage adapter. A write on page hide waits for an active writer. Closing the page during that wait can lose changes since the last autosave. Without a shared lock, simultaneous writes from independent handles can still overwrite each other.

## Errors

`SaveError` is a `Schema.TaggedError` (`_tag: "SaveError"`) with a `code` and names the profile, kind, slot and field: `[save:INVALID] ann/run/slot1: coins: Invalid input: expected int, received string`. Codes: `CORRUPT`, `NEWER`, `TOO_OLD`, `INVALID`, `MIGRATION`, `DAMAGED`, `EMPTY`, `CONFLICT`, `FULL`, `TOO_LARGE`, `CODEC`, `CLOSED`, `WORLD_LAYOUT`.

## Storage layout

| Key                                            | Content                                                        |
| ---------------------------------------------- | -------------------------------------------------------------- |
| `save/profiles/0`, `/1`                        | Names of the profiles                                          |
| `save/p/<profile>/dir/0`, `/1`                 | Directory: for every slot the current version, history, sizes  |
| `save/p/<profile>/s/<kind>/<slot>/<n>/<chunk>` | One version of a slot, in pieces of at most 300,000 characters |

Names are URI-encoded. Save payloads are written under unused numbers before the directory commit. The store writes the new checksummed directory generation to the other key first, then mirrors it to the current key. For mirrored records, a torn first directory write leaves the complete previous directory, and a torn second write leaves the complete new directory. Obsolete payloads are collected only after both writes succeed. Either copy of a fully mirrored directory can recover the latest state, and the next successful write restores both copies. Directories written by earlier versions can contain different generations until the next successful write mirrors them.

When no readable directory survives, directory-dependent operations fail with `CORRUPT`, including writes with `overwrite: true`. A lone torn `/0` with `/1` absent is treated as an interrupted first write. A sole readable legacy directory also fails with `CORRUPT` if its sibling is corrupt, including when the first write of a legacy upgrade tears. If the sibling is missing, only the legacy `/0` initialization record at generation 0 can stand alone. The profile list can be rebuilt as players save again.

`store.rebuild([{ kind: Run, slot: "slot1" }])` explicitly salvages payloads. Supply the complete slot inventory, including slots unavailable through `list()` during corruption. Rebuild selects the highest intact revision independently per slot and mirrors the rebuilt directory. Omitted slots become unindexed and later writes may reuse their payload numbers. Rebuild discards directory-only metadata such as tombstones, deleted-slot boundaries, and restore order. A salvaged profile can therefore differ from the last committed transaction.

Rebuild scans the bounded payload range, extended to the slot's recorded high-water mark when a directory survives. A checksummed payload for a newer version of the same save kind takes precedence over intact older-format revisions. The highest future revision wins, with the highest payload number breaking ties. The slot reports `newer` and requires explicit deletion with `overwrite: true` to reset it in the older game.

If the scan finds occupied storage but cannot recover a revision, the slot remains `unreadable`. Ordinary writes fail with `DAMAGED` until it is deleted, explicitly overwritten, or recovered through cloud sync. Rebuild reserves all payload numbers it finds for both unreadable and newer slots. Overwriting an unreadable slot writes above that range and retains the unreadable original.

Limits of the hosts: WeChat 1 MB per key and 10 MB in total, browsers about 5 MB per origin.

## Data saves and world saves

Prefer **data saves**: the game writes down what it needs (level, coins, position) and builds the World from it. They are small and survive updates.

A **world save** stores the whole state of the World, exactly and without code per component:

```ts
const Quick = defineSave("quick", 2, Schema.Struct({ level: Schema.String, world: worldSnapshot }));
yield * player.save(Quick, "quick", { level, world: captureWorld(app.world) });
restoreWorld(app.world, saved.value.world); // between steps, in an App built the same way
```

World images use version 3. Restore requires the same Arena layout (components, fields, relations, resources and limits). In a game with scenes, the image also identifies the active scene, recorded transition targets and the layouts of surviving parts, including parts kept from earlier visits. A missing scene or a changed simulation layout raises `WORLD_LAYOUT` before the live World changes. Provide the matching subpackage and retry the same save. UI, presentation plans, unrelated scenes and preload order can differ. Version changes to game logic and external asset contents separately. Recreate code-defined assets before resuming.

**Upgrading from v2**

1. Preserve the original records and the build that wrote them. Advance every embedding save kind together with the image version, as Reedport does for `harbor` (1 to 2). The previous reader can repair away an extra field on a v2 image. It rejects a v3 image under the old kind as invalid. With the new kind it reports `newer` and refuses to overwrite the record.
2. A World without scene support can restore a v2 image with a matching layout. For scene images, two different part names can have identical v2 bytes. Keep the old kind schema for an explicit migration only when the original build or a retained manifest independently verifies the source. Load a copy in that verified build and export game data, then rebuild and capture with the new version. Otherwise keep the original for use in its matching build.
3. To roll back, retain v3 records separately and restore the previous build with its matching records. Raw ECS snapshots, rollback history and network checkpoints still use their own Arena format.

## Cloud

The same player on several devices. The game brings the way to its server, the package does the rest:

```ts
const cloud = openCloud(player, {
  list: (kind) => api.slots(kind),
  read: (kind, slot) => api.read(kind, slot), // { text, revision } or undefined
  write: (kind, slot, text, expected) => api.write(kind, slot, text, expected), // new revision, or undefined if it is not `expected` any more
});
```

The server stores one text per player, kind and slot. It has to compare the revision and write in one step, and `read` must return the last write. It need not know what is in the text. [`@takten/save-server`](../../tools/save-server/README.md) is one to use or to copy, with its client.

### Starting the game

The document, whatever the device and the cloud have. `ask…` and `tell…` are the game's own screens:

```ts
function openProgress(player: SaveStore, cloud: CloudSync) {
  return Effect.gen(function* () {
    const open = () => openDoc(player, Progress, { repair: true });
    // Undefined if the save cannot be read. The cloud may have a good one.
    const opened = yield* open().pipe(
      Effect.catchTag("SaveError", (error) => {
        const codes = ["CORRUPT", "INVALID", "TOO_OLD", "MIGRATION"];
        if (codes.includes(error.code)) return Effect.succeed(undefined);
        return Effect.fail(error); // also NEWER: the game has to be updated
      }),
    );
    yield* syncProgress(cloud);
    // Fails again if the cloud could not help: offer to try again, `export` or `delete`.
    return opened ?? (yield* open());
  });
}

/** Also after saving, and when the game is shown or hidden. */
function syncProgress(cloud: CloudSync) {
  return Effect.gen(function* () {
    let result = yield* cloud.sync(Progress);
    for (;;) {
      if (result.status === "repaired") {
        result = yield* result.accept();
      } else if (result.status === "choose") {
        // Shows `value` and `info` of both, e.g. "level 12, 340 wins, yesterday"; returns "device" or "cloud".
        const side = yield* Effect.promise(() =>
          askPlayer(result.device, result.cloud, result.paths),
        );
        result = yield* result.choose(side);
      } else if (
        result.status === "unreadable" &&
        result.replace &&
        (yield* Effect.promise(() => askToReplace(result.side)))
      ) {
        result = yield* result.replace();
      } else break;
    }
    if (result.status === "newer") tellToUpdate();
    if (result.status === "failed") tellOffline(result.error); // nothing is lost; sync again later
  });
}
```

One answer can lead to the next question, so every result goes through the loop: the save that `replace()` brings may need a repair, and a choice is asked again if the cloud has changed meanwhile.

### Merging

Saving never waits for the cloud. What only one device changed is taken over. Where both did, the schema decides:

```ts
const Progress = defineSave(
  "progress",
  1,
  mergeWith(
    Schema.Struct({
      wins: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))), "sum"), // 10, then 12 here and 13 there: 15
      best: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))), "max"), // or "min"
      unlocked: mergeWith(
        Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
        "union",
      ), // added by either, without what either removed
      name: mergeWith(
        Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("Egg"))),
        "latest",
      ), // from the save written last
      stars: mergeWith(Stars, (mine, theirs, base) => ...),
      hero: Hero, // no rule: asks
    }),
    "fields",
  ),
);
```

- Without a rule a value belongs together and the player is asked. So a run, whose parts must fit each other, needs no rule. `"fields"` merges an object or record field by field; every object around a rule needs it, otherwise `defineSave` throws.
- Before the first sync of a device, only what was set there counts: the name a fresh install gave by itself does not replace the player's.
- **A game begun anew is not merged with the one before.** `begin`, `delete` and a document's `resetAll()` begin anew, and so does a `save` over a slot that the game has only seen in a `list`. If the other side has not changed since, it follows without a question; otherwise the player is asked about the whole save. The same goes for a device that has not synced its progress when another one began anew, or when the player chose another whole save. **Use `begin` for "New game"**: after `load`, `save` is taken to go on from what was loaded, and what both devices did is merged.
- A save that does not go on from the one before is not merged. The player is asked about the whole save if the cloud has another one after: the repair of damaged text, `restore`, `import`, `copy` and `rebuild`, the deletion of a damaged save, and an `overwrite` of something the game or document had not seen. What was lost is not mistaken for something the player did. A repair that only follows a changed schema is the same on every device and loses no merge.
- If the merged fields do not fit the schema together, the player is asked about the whole save. So is a deletion on one device against a change on the other.

| `status`     | Meaning                                                                                                                                                                                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `synced`     | Both sides are the same                                                                                                                                                                                                                                                                 |
| `choose`     | Nothing was written. `device`, `cloud` (undefined `value`: deleted) and `paths`; `choose(side)`. The answer counts for what was shown, and what was played since is added to it; it asks again if that does not go together, if the chosen side is deleted, or if the cloud has changed |
| `repaired`   | The save on one `side` needs a repair, e.g. after an update lowered a limit. Nothing was written. `value` and `changes` like `load`; `accept()` goes on with it and keeps what was not synced yet                                                                                       |
| `newer`      | One side is from a newer game or a newer version of this package. Nothing was written                                                                                                                                                                                                   |
| `unreadable` | One `side` is damaged or no longer supported. Nothing was written; `replace()` takes the other side                                                                                                                                                                                     |
| `failed`     | No connection, or others kept writing. Sync again later                                                                                                                                                                                                                                 |

`syncAll(kind)` does this for every slot of both sides and returns the results by name. A slot with a problem of its own, e.g. a document in conflict, is `failed` there, and the others go on.

With `pulled: true` the slot on this device has changed. Open documents follow by themselves and keep what was changed in them meanwhile; everything else has to `load` again, and gets a `CONFLICT` if it saves without doing so. What the cloud replaced or deleted is in the history.

An upload whose answer is lost is not counted twice. Every cloud copy names the last upload of each device in it (the last 32 devices), and the device keeps its upload and what both sides last agreed on in the slot `<kind>/<slot>` (names URI-encoded) of the kind `@cloud`, written together with the save. That takes about the size of the save again, and twice that during an upload.

### Guests

Someone who plays first and signs in later has two profiles. `takeOver` adds what the guest earned to the account, by the same rules as a sync:

```ts
let result = yield * takeOver(Progress, { from: guest, to: player }); // for each kind and slot that goes along
while (result.status === "choose") {
  const side = yield * Effect.promise(() => askWhich(result.from, result.to)); // "from" or "to"
  result = yield * result.choose(side);
}
```

`done` means that the account has everything and the guest's slot is empty, for the next guest. Nothing is gone: what the account had is in its history, the guest's save in the history of the guest's profile. It works offline, before or after `sync`, and can be repeated after a crash: each win counts once. `newer` and `unreadable` touch neither side. Close the guest's documents first.

### Limits

- Every slot is synced on its own. Changes that only make sense together, such as a reward and the end of its run, can reach another device one after the other. Keep them in one kind if that matters.
- `"latest"` compares the clocks of the devices.
- Two saves that are equal on the first sync count as one save that was carried over by `export`, not as two that earned the same.
- `summary` and `label` of a merged save come from an open document's `describe`. Without one they are those of the side written last, until the game saves again.
- A server that goes back, e.g. to a backup, is noticed, because every cloud copy says which uploads are in it. The devices then put back what they have, and nobody is asked. If another device has already gone on from the old copy, or an upload that was given up is in it after all, the player is asked about the whole save. A device that never had the newer copy cannot notice and starts from the old one. So an older copy put on the server for one player does not stay there: to set a player back, let the game `import` it.
- `deleteAll` only empties this device. Deleting an account is up to the server.
- A copy of the whole storage of a device, e.g. a backup played onto a second one, counts as the same device. If both then change a counter, one change can be counted wrongly. The same goes for a device restored from its own backup: changes that were not synced when the backup was made can count twice in `"sum"` fields if they were synced later, e.g. coins are spent twice. Everything that was already synced when the backup was made is safe.

## Tools

Pure functions on exported text, for support, scripts and tests:

| Function                          | Result                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| `inspectSave(text)`               | Kind, version, details, the data as stored, `intact`                                   |
| `readSave(kind, text)`            | Validates, migrates and repairs like `load`; `text` is the save in the current version |
| `writeSave(kind, data, { time })` | Text for `import`                                                                      |
| `diffSaves(kind, a, b)`           | Paths where the values differ, also between versions                                   |

## Trust

The checksum finds damage, not cheating. Whoever owns the device can change every save, so never take scores, purchases or rewards from one without checking them on a server. `sign: (text) => hmac(text)` in the options of the store makes changes harder: a save without the right signature is reported as `repaired` with a note, and `import` refuses it. An update that begins to sign passes `acceptUnsigned: true` as well, so that saves from before still load; `import` never takes them. The key is in the game, so this stops nobody determined, and the details in the directory are not signed. The `compression` hook can also scramble what is stored.
