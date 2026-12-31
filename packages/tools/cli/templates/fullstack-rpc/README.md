# Fullstack RPC

Starter combining a cross-platform Takten client with a shared Effect 4.2 `HttpApi` contract and a bundled Bun server.

For HUDs, menus and touch controls, follow the [game UI guide](AGENTS.md) to mount
a Takten TSX view beside `src/client/main.ts`. The admin site has its own browser UI.

## Capabilities

- `ecs`, `sprite` (client simulation and rendering)
- `http-api` (`effect/http-api` shared contract with `Schema.TaggedError`)
- `api-client` (`@takten/api-client` over `@takten/platform` `httpSend`)
- `server` (`@takten/server` with `/api` endpoints and `/rooms` rollback WebSockets)

## Project Layout

- `takten.json` — configures client `entry` (`src/client/main.ts`) and server (`src/server/main.ts`, `apiPrefix: "/api"`, `wsPrefix: "/rooms"`).
- `src/shared/contract.ts` — `GameApi` (`health.ping`, `profiles.save`, `profiles.get`), `ProfileSchema`, `InvalidNameError`, and `PlayerNotFoundError`.
- `src/shared/components.ts` — shared `Player` tag component.
- `src/client/main.ts` — client `configure`, `inputs`, `API_ORIGINS`, `makeApiClient`, and `playerPlugin`.
- `src/client/api.ts` — `resolveApiBaseUrl`, `createGameApiClient`, and `makeGameApiClient`.
- `src/server/api.ts` — `makeGameApiLayer`, `createApiWebHandler`, and server-only code (`SERVER_ONLY_BANNER`).
- `src/server/main.ts` — `startServer`, `runRoomServer`, and the standalone Bun entry point.
- `src/authoring.ts` — editor and CLI `registry` using `DEFAULT_LAYERS` and `Player`.
- `scenes/main.scene` — editable layout placing the `player` entity.
- `.env.example` — environment template (`TICKET_SECRET`, `HOST`, `PORT`).
- `src/main.test.ts` — HTTP contract roundtrip test, origin validation test, and headless client simulation test.

## Source Ownership & Runtime Boundaries

- Keep API contracts and shared ECS tags in `src/shared/`; keep server-only logic under `src/server/` so it never enters client bundles.
- Edit gameplay rules and API origin defaults in TypeScript (`src/client/main.ts`, `src/client/api.ts`).
- Edit initial entity placement in `scenes/main.scene` through the Editor or validated CLI/MCP commands.
- Files under `.takten/` are derived outputs. Regenerate them with `takten types` instead of editing them by hand.

## API Origins & Environment

- `web`: defaults to `""` (same-origin `/api`, proxied to `src/server/main.ts` by `takten dev`).
- `wechat` / `douyin`: requires an explicit `https://host[:port]` origin in `API_ORIGINS.miniGame`. Register HTTPS request and WSS socket domains separately on each host. Verify binary frames and the negotiated protocol on each device.
- `headless`: requires an explicit `http(s)://host[:port]` origin passed via `makeApiClient({ headless: url })`.
- `takten dev` generates an ephemeral per-session `TICKET_SECRET` when unset. Running `src/server/main.ts` directly requires a high-entropy `TICKET_SECRET` of at least 32 bytes (for example, `openssl rand -hex 32`).

## Commands

```bash
takten dev                 # start client dev server and proxy /api to src/server/main.ts
takten check               # validate scenes, authoring registry, types, and assets
bun test                   # run contract, origin validation, and headless client tests
bun run src/server/main.ts # run the server entry directly (requires TICKET_SECRET)
takten build --target web  # build the web client bundle
takten types               # regenerate derived files under .takten/
```
