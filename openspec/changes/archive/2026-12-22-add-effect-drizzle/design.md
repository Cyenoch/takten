# Design

## Context

Bun 1.5.0 hosts concurrent game requests on a PostgreSQL pool or a serialized SQLite connection. Workers use a request-scoped D1 binding. Both expose Effect 4.2.0 SQL. TypeScript 7.1.2 checks the public API. Drizzle ORM 1.0.0-rc.6 (Apache-2.0, released 2026-11-20) supports Effect 4 and moved decoding into driver codecs. [Release notes](https://github.com/drizzle-team/drizzle-orm/releases/tag/v1.0.0-rc.6) · [Package metadata](https://unpkg.com/drizzle-orm@1.0.0-rc.6/package.json)

## Goals / Non-Goals

Expose typed, composable queries in server services. Keep migrations, pooling, timeout handling, cancellation, savepoints and error classification with their existing owners. Exclude simulation, a new query language, automatic schema pushes and cross-dialect schema generation.

## Decisions

The stock Effect drivers require driver-specific services. An independent client would bypass the active transaction. Compiling every query with toSQL would discard result mappers. Use Drizzle's Effect session extension points over the existing client and the codecs for the physical driver. Pin the optional peer and exercise it from a packed consumer.

| Capability                                       | Reuse and evidence                                                                                                                                                                                                                       | Local responsibility                                                                                                                                                                              |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typed rows, projections, relations, placeholders | [SQLite Effect](https://unpkg.com/drizzle-orm@1.0.0-rc.6/sqlite-core/effect/session.js), [Postgres Effect](https://unpkg.com/drizzle-orm@1.0.0-rc.6/pg-core/effect/session.js)                                                           | Route array, object and raw execution to the current SqlClient. Remove manual game row mapping.                                                                                                   |
| Driver values                                    | [Bun SQLite](https://unpkg.com/drizzle-orm@1.0.0-rc.6/bun-sql/sqlite/codecs.js), [Bun Postgres](https://unpkg.com/drizzle-orm@1.0.0-rc.6/bun-sql/postgres/codecs.js), [D1](https://unpkg.com/drizzle-orm@1.0.0-rc.6/effect-d1/codecs.js) | Use the existing Bun client for JSON parameters. Use D1-safe relations and avoid JIT on Workers.                                                                                                  |
| Transactions and batches                         | [Effect SQL](https://unpkg.com/effect@4.2.0/src/sql/SqlClient.ts), [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)                                                                                        | Delegate interactive transactions to Bun SQL via Effect. D1 can execute a fixed list atomically. Expose raw batch rows because object results cannot reliably reconstruct duplicate join columns. |
| Migration history                                | [Drizzle Kit generate](https://orm.drizzle.team/docs/drizzle-kit-generate)                                                                                                                                                               | Keep reviewed sequential SQL, dialect pairing, checksums and startup execution in Takten.                                                                                                         |

## Risks / Trade-offs

The RC session constructors can change. Check real SQLite, PostgreSQL, local workerd and consumer declarations on upgrades. Use explicit modes for exact integers. Keep Drizzle imports in dedicated server entry points so projects can remove the peer once their last typed query is removed.
