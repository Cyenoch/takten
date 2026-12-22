# Design

## Context

One editor process can run an RPC while capturing a checkpoint. Multiple server connections and Worker isolates can race for the same key. Bun 1.5, Effect 4.2 and Drizzle 1.0.0-rc.6 already expose the required connection and query primitives.

## Goals / Non-Goals

Keep one transaction owner per operation, preserve migration checksums and keep simulation independent of database code. R2 uploads remain outside SQL transactions and use durable cleanup intents.

## Decisions

| Owner              | Contract and evidence                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server SQL         | Use Effect's transaction scope, including savepoints, and inspect the Bun command result before stripping row metadata. Effect 4.2.0 `src/sql/SqlClient.ts:150-205,332,439` defines commit callbacks, batching and untransformed statements. [PostgreSQL recovery](https://www.postgresql.org/docs/17/tutorial-transactions.html) requires rollback to a savepoint for local recovery. |
| Worker storage     | Bind conditional writes in a single [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch). An arbitrary Effect cannot execute inside this batch. Use native SQL for a game pointer and reject interactive callbacks before claiming a lease.                                                                                                                  |
| Server leases      | Fence completion with execution identity as well as the epoch. Reuse existing owner storage so upgrades preserve deployed tables.                                                                                                                                                                                                                                                      |
| Editor             | Check [Bun SQLite transaction state](https://bun.com/reference/bun/sqlite/Database/inTransaction) before reading or swapping a snapshot. A synchronous capture must never wait on the operation requesting it.                                                                                                                                                                         |
| Migration compiler | Share the portable scanner through a server subpath. Keep filesystem discovery in build. [SQL Parser CST](https://github.com/nene/sql-parser-cst) has experimental PostgreSQL coverage and supplies no Takten transaction policy. Remove the duplicate lexer. Verify all persisted names, versions and checksums after a competing D1 batch.                                           |

Effect 4.2.0 `src/sql/Statement.ts:1745` executes statements sequentially on a connection without `executeBatch`. Wrap multi-statement Bun batches in `withTransaction` so an outer transaction can catch an error after rollback to a savepoint. D1 already supplies an atomic batch.

In a D1 batch, the first conditional write checks ownership and expiry. The following write uses SQLite [changes()](https://sqlite.org/lang_corefunc.html#changes) to require a successful business write. A local workerd probe returned one after insertion and zero after an ignored conflict. The interactive adapters use `RETURNING` inside the transaction. The storage service retains failed aborts with the upload ID and an immediately eligible deadline. Both scoped Bun servers and scheduled Workers can run the same two cleanup passes.

Eggsplode Workers bound each scheduled cleanup phase to one page and keep the last scanned R2 key in the existing KV namespace. Repeated pages are safe because the database determines object ownership. A single query checks each group of at most 100 keys against both ownership tables, within [D1 binding and invocation limits](https://developers.cloudflare.com/d1/platform/limits/). The Bun service can complete a full pass within its scope.

## Risks / Trade-offs

Explicit PostgreSQL transactions cost additional round trips on Bun. A failed or interrupted upload may leave immutable bytes for the orphan sweeper. Test failed constraints, competing clients, stale verification, rollback, existing data, and public server and editor paths.
