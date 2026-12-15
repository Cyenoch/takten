# `@takten/save-server`

A reference server for the cloud saves of `@takten/save`, on `@takten/server` and `@takten/server/db` (SQLite or PostgreSQL), and the client for it. Mount it in the game's server or read it as the model for another one: what counts is that the server compares the revision and writes **in one step**, knows the player from the session and not from the request, and limits sizes.

```ts
const saves = createSaveServer({
  db: { dialect: "sqlite", url: "saves.sqlite" }, // or PostgreSQL url; defaults to :memory:
  signIn: (code) => exchangeCode(code), // Effect returning the player's id, or undefined
});
Bun.serve({
  fetch: (request) =>
    new URL(request.url).pathname.startsWith("/cloud/") ? saves(request) : rest(request),
});
```

Or mount `createSaveServerLayer(...)` directly in an Effect `HttpRouter.serve` + `BunHttpServer.layer` + `bunSqlClientLayer` stack.

In the game, with the code from `Login` of `@takten/platform-services`:

```ts
import { saveServerTransport, signIn } from "@takten/save-server/client";

const session = yield * signIn("https://example.com/cloud", code);
const player = yield * openSaves(platform, session.player, { onError });
const cloud = openCloud(player, saveServerTransport("https://example.com/cloud", session));
```

- The client uses `fetch` (wrapped in Effect with a 15 s timeout) and decodes answers with the same Effect Schemas as the server (`@takten/save-server/api`). Mini games pass a third argument `Send` returning `Effect.Effect<HttpAnswer, unknown>` over `wx.request` or `tt.request`. It has to give the text as it came, not parsed (`dataType` other than `json`).
- With `SaveServerError` and `status` 401 the session has run out (`sessionDays`, 30). A sync is then `failed` and nothing is lost; sign in again and open the cloud with the new session.
- `limits`: 1 MB per save, 8 MB and 200 saves per player. Above them the server answers 413 or 507 and the sync is `failed`.

To try it: `bun packages/tools/save-server/src/main.ts --database saves.sqlite`. This development server believes every name it is given as a code.

## Calls

| Call                                        | Answer                                                  |
| ------------------------------------------- | ------------------------------------------------------- |
| `POST login`, the code as body              | `{ player, token }`                                     |
| `GET saves?kind=`                           | `{ slots }`                                             |
| `GET save?kind=&slot=`                      | `{ copy: { text, revision } }`, or `{ copy: null }`     |
| `PUT save?kind=&slot=&expected=`, text body | `{ revision }`, or 409 if it is not `expected` any more |
| Anything wrong                              | `{ error }` with 400, 401, 404, 413 or 507              |

All but `login` need `Authorization: Bearer <token>`. Without `expected` there must be no copy yet. Revisions are never used twice, so a device that was offline while an account was emptied cannot hit by accident.

## What a real deployment must add

The package has none of this. Until it is there, use the server for development only.

**TLS.** Login codes and session tokens are sent as they are, and whoever reads a token is that player until it runs out. Serve `https` only, from a proxy in front or with `tls` of `Bun.serve`, and let the server itself listen on `localhost` behind a proxy. Mini games only reach `https` addresses that are registered with the host app. Keep `Authorization` headers and the bodies of `login` out of logs.

**Rate limits.** `limits` only bounds what is stored, not how often someone asks. Answer 429 before the request gets to `createSaveServer`:

- `login` by address: it needs no session, and every call asks the host app, whose own quota it uses up, and can add a session. Behind a proxy take the address from the proxy's header, and only from the proxy.
- Everything else by player or token, and `PUT` more strictly: each one writes up to 1 MB. Leave room for `syncAll`, which makes one or two calls per slot in a row.
- Several processes need a common counter.

For the game a 429 is a sync that `failed`: nothing is lost, and it syncs again later. It should wait longer after each failure.

**Backups.** Copy the database with `VACUUM INTO` or replicate it continuously. A copy of the file alone lacks what is still in the `-wal` file. Store the copies elsewhere, encrypted, and try restoring one.

After a restore the devices put back what is missing: a device that has synced newer uploads than the cloud copy has notices that and uploads its save again, without a question. What remains:

- A player whose device is gone, or a new device, starts from the backup. If such a device goes on from the old copy before the others have synced, they ask the player which save to keep.
- What was deleted since is back until a device that knew of it syncs, and deleted accounts are back for good: delete them again.
- Replicate continuously, so that a restore loses seconds and not a day. Keep older copies as well: a replica also repeats a deletion by mistake.
- Put back only the saves that are gone if the rest of the database is fine.

**Deleting accounts.** Stores and privacy laws ask for it. It needs a call of its own that only the signed-in player can make, after a confirmation, and then:

- Delete the rows of the player in `saves` and `save_sessions` in one transaction. `save_sessions` has no index on `player`.
- Uploads that are on their way must not bring the save back: the server looks at the session before it reads the body, so one that has begun is still stored after the deletion. Look at the session again in the transaction that writes.
- On the device call `deleteAll()` of the store once the server has answered. A device that keeps its saves uploads them again after the next sign-in, and so do the player's other devices. If that must not happen, remember deleted players, e.g. by a hash of their id, and have the game ask before it starts a new account.
- Backups still have the player. Let them expire after a fixed time, say so in the privacy policy, and delete the player again after a restore.

Signing out is the small version: delete the row of the token in `save_sessions`.

**Cheating** is not stopped by any of this, as the server does not look into the saves. Keep bought currency and rewards out of them.
