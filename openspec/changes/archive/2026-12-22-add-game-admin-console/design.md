# Game administration on Bun

## Context

The [proposal](proposal.md) targets a small support team handling individual tickets against one game deployment and realm at a time. The important concurrency case is two agents serving the same ticket, including a lost response. Exact ID lookup and bounded history pages fit this workload. No production traffic measurements are available.

The repository pins Bun 1.5.0, TypeScript 7.1.2 and Effect 4.2.0. Four existing behaviors shape the design.

- The [full-stack example](../../../../packages/tools/cli/templates/fullstack-rpc/src/server/api.ts.txt) stores profiles in memory. Its player-facing save endpoint trusts caller-supplied data. It cannot authorize an operator or own a wallet.
- The [bundled server](../../../../packages/server/src/bundled.ts) accepts a merged HTTP layer and already routes `/api` around the static game fallback. A separate top-level `/admin` API would need extra routing rules.
- The [typed client](../../../../packages/api-client/src/client.ts) accepts an injected sender, validates endpoints and decodes declared errors. The [fetch sender](../../../../packages/platform/src/fetchHttp.ts) already aborts on Effect interruption. Its module currently has no public export.
- The [ledger](../../../../packages/server/src/db/ledger.ts) checks currency, kind and legs on replay. It does not compare a support reason or establish operator identity. [Generic idempotency](../../../../packages/server/src/db/idempotency.ts) executes the effect before writing completion in a separate transaction. Neither alone defines an auditable credit.

## Goals / Non-Goals

**Goals**

1. Let a developer start a working support console locally, add a game field and ship an independently deployed static web app.
2. Let another team consume the same project's package from a clean TypeScript project. Match the selected server contract in runtime calls, types and OpenAPI.
3. Make a credit explainable after concurrency, a crash, a stale tab or a timeout. Keep the normal game wallet authoritative.

**Non-goals**

- A UI extension protocol, theme API, dynamic component registry, automatic template merges, framework switches, separate hooks packages or generic CRUD generation.
- A new account directory, password system, identity provider, cross-origin session protocol or central fleet gateway.
- General mail, inventory editing, bans, bulk rewards, approval queues, analytics, live WebSockets, a second wallet or a migration of client-owned saves. This change covers synchronous credits to a transactional server wallet.

## Decisions

### 1. Give the project ownership of its console source

The durable developer interface is the project API package. The following commands and names describe the proposed workflow.

```sh
takten admin init
cd admin
bun install
bun run dev
bun run check
bun run build
cd ..
takten admin export
```

The dev script prints the local URL and sample player ID. Stop that process before running the remaining commands in the same terminal. The export command runs at the game root and needs only the API project and its build dependencies.

```text
admin/
  package.json            private development scripts
  api/
    package.json          project-selected package name and version
    src/contract.ts       selected HttpApi groups and shared inputs
    src/index.ts          browser tool entry and public exports
  web/
    index.html            Bun browser entry
    src/
      ui/                 styled Base UI controls and shared CSS variables
      features/           player lookup, wallet history and ticketed credit
      routes/             route parameters and page composition
    tsconfig.json         React JSX and DOM types
  demo/                   loopback host, sample identity and isolated SQLite data
  README.md               mounting, customization, export and deployment instructions
```

The CLI creates these files once. Copy from the distributed CLI template assets using the existing [scaffold machinery](../../../../packages/tools/cli/src/newProject.ts). Keep game-specific `takten.json`, tsconfig and test-preload synthesis out of this operation. Handle TSX template suffixes as well as the existing `.ts.txt` files. Stage under the project, reject an existing destination including symlinks, and install without clobbering a competing writer. Clean only the caller's temporary files.

Keep UI dependencies in the private development manifest outside the API package. The API has its own installable manifest and can be installed in isolation. The local web application imports the public API entry through normal package resolution. Resolve that same entry to source during local development through the private project configuration. Production bundle verification uses a clean install of the archive. Keep the API build independent of a parent workspace that might still reference a deleted web directory.

For a custom-only project, retain `admin/api/` and the game's server integration. Remove the demo, web directory and their private scripts and dependencies. Run the export with the standalone API dependencies installed. The consumer can be a React, Vue, Solid or plain browser application. Its only Takten-specific integration is the project package.

| Developer intent                               | Change                                                                                                             | Compatibility owner                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| Change labels, spacing, columns or interaction | Edit the copied React source and CSS                                                                               | Project                                                 |
| Add last-run data                              | Add a typed group and permission, implement a game handler, re-export and use the inferred call on the player page | Project owns its endpoint and page                      |
| Integrate an existing portal                   | Install the archive and supply the host's admin session                                                            | Takten owns SDK semantics. The project versions its API |
| Upgrade a customized installation              | Update pinned dependencies, rebuild against the new contract and selectively port upstream template changes        | Project reviews source changes                          |

A runtime plugin system would freeze page layout, state objects and route internals as public API. Copying source makes local edits cheap and assigns later merges to the team that chose them. A second official UI would double UI integration and regression work. A custom client proves portability at the package boundary.

### 2. Choose one React application using Bun's browser pipeline

The editor already pins React and React DOM 19.3.1 and React Form 1.33.6. Bun can process HTML entry points, TSX and CSS, serve API routes and provide React development refresh. The Solid adapters inspected for [Query 5.108.9](https://registry.npmjs.org/@tanstack/solid-query/5.108.9), [Form 1.33.6](https://registry.npmjs.org/@tanstack/solid-form/1.33.6) and [Router 1.170.44](https://registry.npmjs.org/@tanstack/solid-router/1.170.44) declare Solid 1.x peer ranges. That option requires a separate JSX transform and a second version policy. React gives this starter a shorter supported build path. Keep the editor's plugin host, page bundler, styles and native shell out of the web application.

| Owner                                                                                                               | Responsibility                                                                                                                                                               | Work avoided                                                              |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [Bun 1.5.0](https://bun.sh/docs/bundler/fullstack)                                                                  | Serve the imported HTML in development and build static JS, CSS and HTML for production                                                                                      | Vite, an SSR framework and a custom reload server                         |
| [React and React DOM 19.3.1](https://github.com/react/react/releases/tag/v19.3.1)                                   | Render the player workspace and own transient view state. Use the [editor's pinned versions](../../../../packages/tools/editor/package.json) and matching types              | Another rendering runtime or game UI dependency                           |
| [Base UI 1.9.0](https://base-ui.com/react/overview/releases/v1-9-0)                                                 | Provide button, field and modal interaction primitives under the template's own components                                                                                   | Custom focus traps, keyboard handling and field association code          |
| [TanStack React Router 1.171.0](https://github.com/TanStack/router/releases/tag/%40tanstack/react-router%401.171.0) | Declare the search and player [routes in code](https://tanstack.com/router/latest/docs/framework/react/routing/code-based-routing). Keep the selected ID as text in the path | Route generation plugin and duplicate selected-player state               |
| [TanStack React Query 5.108.9](https://github.com/TanStack/query/releases/tag/%40tanstack/react-query%405.108.9)    | Own server data, [query cancellation](https://tanstack.com/query/v5/docs/framework/react/guides/query-cancellation), mutation execution and targeted invalidation            | A second fetch cache, polling loop and global store                       |
| [TanStack React Form 1.33.6](https://github.com/TanStack/form/releases/tag/%40tanstack/react-form%401.33.6)         | Field interaction, visibility of validation errors and submission of a reviewed payload                                                                                      | Hand-rolled dirty and touched tracking                                    |
| [Effect 4.2.0](../../../../package.json)                                                                            | Schema, HttpApi, middleware, typed errors, scoped services, SQL transactions and OpenAPI                                                                                     | A second validator, transport contract, resource manager or RPC framework |

The direct React, Base UI and TanStack candidates are MIT licensed. The checked releases predate the 24-hour threshold on 2026-12-22. Router and Query are proposed additions to the template. Use exact pins, review the final release notes, peer ranges, transitive graph, install scripts and advisories against the resolved lock before adoption. Measure the actual browser and SDK bundles independently. The existing React entry built with local Bun. Template HMR, final dependency resolution and the packed consumer require the verification in [tasks.md](tasks.md).

Use a code-defined route tree with `/` and `/players/$playerId`. Show authorized wallet history and audit entries on that player page. Use an ordinary HTML table with a bounded page and a next-page control. Add table or virtualization dependencies only when a later workflow needs their features.

#### Compose the console from project-owned controls

Pin `@base-ui/react` to `1.9.0` in the private template alongside React. The [editor dialog](../../../../packages/tools/editor/src/ui/dialog.tsx) illustrates how a wrapper can hide portal and focus behavior. Its toolbar, popup root and StyleX theme belong to the editor. Keep the console independently installable with its own CSS and only the controls the workflow uses.

| Layer in `admin/web/src` | Owns                                                                                                                                          | Allowed dependencies                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `ui/`                    | `Button`, `TextField`, `ConfirmDialog`, their accessible structure, state styles and shared CSS variables                                     | React, Base UI component imports and local CSS                                           |
| `features/`              | `PlayerLookup`, `WalletHistory`, `CreditForm` and receipt recovery. Translate domain data and TanStack state into control props and callbacks | Local controls, the project API and TanStack Query and Form                              |
| `routes/`                | Selected player, route-level loading and composition of permitted features                                                                    | TanStack Router, feature views and their query options, shared controls for page actions |

Only `ui/` imports `@base-ui/react` subpaths, including types. Keep exports local to the copied app. Give controls narrow React props, accessible names, refs and callbacks. Keep raw Base UI parts, provider-specific events, selectors and portal details inside the wrappers. Keep player types, permissions, form instances, query clients and API calls in features. Routes can supply context and invoke feature loaders. Lower layers never import routes. A new game-specific component starts in its feature. Extract a shared control when it establishes a reusable interaction or styling rule.

- **Button** centralizes action emphasis, keyboard focus and disabled and pending presentation. Preserve native button semantics and require explicit submit intent. Keep the label and dimensions stable during a request.
- **TextField** composes the [Base UI field parts](https://base-ui.com/react/components/field) for a label, control, optional description and associated error. The [TanStack Form binding](https://base-ui.com/react/handbook/forms) stays in the feature. Pass the string value, change and blur callbacks and externally computed validation state. Use one native form with TanStack submission and the shared Effect schema. The wrapper only renders feedback. Preserve player IDs and amounts as text, including values above the safe integer range.
- **ConfirmDialog** composes a controlled [Alert Dialog](https://base-ui.com/react/components/alert-dialog) with a title, description, content, cancel and confirm actions. Focus Cancel on open and restore focus to the invoking control on dismissal, falling back to a valid page target if it disappeared. Dismissal never confirms. The credit feature owns the reviewed snapshot, mutation and receipt. It passes only display content and explicit callbacks to the dialog.

Define shared colors, spacing, radii and focus styles as CSS variables visible to portaled content. Style Base UI interaction states inside `ui/`. Features own layout and use semantic HTML for headings, forms and tables. Changing the shared focus treatment updates lookup and compensation together. Adding a game field changes the feature and its contract without introducing a new control package, theme protocol or wrapper for every HTML element.

### 3. Give each module one job

| Module                              | Owns                                                                                             | Depends on                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `@takten/api-client/admin`          | Portable built-in group definitions, schemas, declared errors and middleware declarations        | Effect only                                                        |
| Project `admin/api/src/contract.ts` | Concrete AdminApi assembled from selected groups and game-specific schemas                       | Portable contracts and Effect                                      |
| `@takten/platform`                  | Public access to the existing constrained fetch sender                                           | Existing transport primitives                                      |
| `@takten/api-client/web`            | Promise projection of typed endpoint calls, cancellation and safe public failures                | Existing endpoint compiler and fetch sender                        |
| Project `admin/api/src/index.ts`    | Browser tool bootstrap binding its contract to the Web SDK                                       | Contract and Web SDK                                               |
| `@takten/server/admin`              | Operator middleware, policy enforcement, standard handlers and receipt queries                   | Portable contracts, host-provided services and existing SQL module |
| `@takten/server/db`                 | Ledger invariants, transactional persistence and the bounded statement read                      | Existing SQL client and migrations                                 |
| Project server entry                | Session resolution, target, grants, player projection, account mapping and domain rules          | Game services and admin server layer                               |
| `@takten/build` and `@takten/cli`   | Package build and import checks in build. Command registration, scaffolding and reporting in CLI | Tool modules only                                                  |

The server imports the portable contract directly. The browser entry imports that same contract. Neither depends on the other. The React UI depends on the public package. Keep server implementations, policy configuration and demo data outside the contract graph. Use static group composition so an omitted wallet disappears from the generated types and OpenAPI. The developer removes its page section when selecting a smaller contract. Runtime permissions further narrow what a specific operator may use.

### 4. Expose a Promise interface without a second HTTP client

The following calls illustrate the proposed public surface for a project named `@studio/arena-admin-api`. The second call belongs in the explicit confirmation handler.

```ts
import { connectAdmin } from "@studio/arena-admin-api";

const admin = await connectAdmin();
const player = await admin.players.get({ params: { playerId: "9007199254740993" } });

function confirmCredit() {
  return admin.credits.issue({
    params: { playerId: player.id },
    payload: { ticket: "CASE-817", currency: "gold", amount: "1000", reason: "Missing settlement" },
  });
}
```

`connectAdmin()` resolves the current same-origin session and returns its read-only session description plus calls for the declared groups. Keep the path prefix on the contract once. Accept an optional `AbortSignal` at connection and per-call level. Share the SDK's error guard and exported discriminated error type. Promise rejection is `unknown` at a TypeScript catch boundary. The guard narrows a declared `_tag` or a safe transport failure. Preserve declared field paths and business codes. A cancelled request, timeout, network error, unexpected HTTP response, malformed response and internal defect remain distinguishable. Omit raw bodies, URLs with parameters, headers, causes and stack traces from public diagnostics.

Use the existing `SupportedApi`, request and response inference, validation, encoding, status handling and caller construction. Bind the existing fetch sender directly. The Web SDK projects endpoint results to Promises and injects the session context. It never builds a game Platform. Keep `Effect.runPromiseExit` at the project browser tool entry, supplying execution to the SDK once. Forward the abort signal through the runner to Effect interruption and the sender's finalizer. Avoid per-call runtimes, background retries, proxies that infer URLs and independent schema parsers. Preserve the existing Effect client for games.

The installed Effect 4.2.0 sources define Standard Schema conversion in `src/Schema.ts:1397`, signal handling in `src/Effect.ts:19470`, exit execution at `src/Effect.ts:19786` and OpenAPI generation in `src/http-api/OpenApi.ts:312`. A second generated fetch client would introduce a separate error and cancellation model. Use OpenAPI as an interoperable output, keeping the shared TypeScript contract authoritative.

### 5. Mount the service behind the host's operator session

Serve the administrative site on its own trusted origin. Route its `/api/admin` requests to the configured host and keep the game and arbitrary player content outside that origin. The same Bun process can handle the HTTP groups through `createBundledServer({ apiLayer })`. The host gates administrative traffic and validates the intended authority. Direct deployment can use the same Effect HTTP layer. Configure the static fallback only for UI navigation. Never return HTML for a missing API operation.

In development the generated Bun host serves the UI and mounts the real admin layer against an isolated SQLite fixture. Bind loopback, validate the local host and origin, and use a fixture-only session for example operators with different grants. Give the sample player a separate authenticated game wallet read backed by the same account. Keep that entry outside all production imports.

Production uses the host's sign-in and sign-out flow. The operator resolver verifies a short-lived, server-managed session distinct from player authentication. Use a Secure, HttpOnly, SameSite cookie on the dedicated production origin. Keep credentials out of the bundle, URL, script-accessible storage and CLI output. If a game lacks an operator identity service, keep the production mount disabled. The local integration can exercise a host-provided test session without adding a public login flow.

Bind one immutable project, environment and realm to a mount. The session supplies the verified subject, target label, effective permissions and an opaque context value tied to this session, target and grant revision. Keep that value in memory and attach it as the required `X-Admin-Context` header to protected operations after session discovery. Check the current session, target and policy on every request. A changed session invalidates old tabs. The header alone grants no authority. Require the configured Origin on every write and JSON media type on writes with a payload. Keep the same-origin default and reject missing or mismatched bindings. The host owns session expiry, revocation and ingress limits.

| Operation under `/api/admin`      | Access                                        | Result                                          |
| --------------------------------- | --------------------------------------------- | ----------------------------------------------- |
| `GET /session`                    | Verified operator                             | Operator, target, context and allowed actions   |
| `GET /players/:playerId`          | `players.read` for the player                 | ID, display name and allowlisted project fields |
| `GET /players/:playerId/wallet`   | `wallet.read`                                 | Currency, exact balance and version             |
| `GET /players/:playerId/entries`  | `wallet.read`                                 | Page of projected entries, amounts and balances |
| `POST /players/:playerId/credits` | `credits.issue` plus read and recovery access | Original committed receipt or declared failure  |
| `GET /credits/:ticket`            | `credits.read` for the recorded player        | Committed receipt or absence                    |
| `GET /players/:playerId/credits`  | `audit.read`                                  | Bounded credit history for this player          |
| `GET /roles`                      | Administrator with `roles.manage`             | Permission catalog and roles in this target     |
| `POST /roles`                     | Administrator with `roles.manage`             | Custom role with a stable ID                    |
| `PUT /roles/:roleId`              | Administrator with `roles.manage`             | Revised custom role or version conflict         |

Enforce permissions at the handler boundary even for direct clients. Require every project extension to declare an action and supply a policy. Reject an incomplete mount before listening. Check access to the actual recorded player before disclosing a receipt. Use a generic conflict for incompatible ticket reuse. Keep identifiers opaque. Do not accept provider subjects, account IDs, funding accounts, actor IDs or role decisions from the form.

Use 401 for missing or invalid operator identity, 403 for denied actions, 404 for unavailable authorized lookups, 409 with distinct tags for a stale context, ticket conflict or role conflict, 400 for malformed requests and 422 for domain rejections. Return a safe failure for database or host errors. Send `no-store` on all admin responses. Use the host's existing request budgets and structured logging. Redact credentials, session bindings, reason text and private payloads from logs and traces. Record denials and failures separately from successful audit history.

Keep each history page at 25 records, ordered by descending server time and unique entry or transaction ID. Validate cursor scope and derive the account filter again from the authorized player. Use parameterized SQL. Page under a stable last-seen tuple. Give empty data, unavailable capabilities and permission loss distinct meanings.

#### Keep the permission catalog fixed

The starter selects the protected roles group. The host maps an authenticated operator to one role ID in the current target. The role resolver reads the current definition on each request and binds its ID and revision to the existing session context. A changed role invalidates previously reviewed actions. Hosts with an external authorization service can supply their own resolved grants and omit this group and its migration.

The read-only viewer can look up players, balances, receipts and history. Support can also issue credits. Only the built-in administrator can manage roles. The code defines permission IDs, display names, prerequisites and which permissions may be assigned. A custom role stores a stable ID, name, explicit permissions and revision. Reject reserved identities, unknown permissions and incomplete grant sets. Updates check the revision in the same write, so two open editors cannot overwrite each other's changes. Built-ins stay outside the mutable table. Keep account provisioning and operator assignment in the host.

Use one compact role list in the sidebar's Roles view. Show each role's effective permissions and whether it is built in. Open the editor only for creation or a selected custom role. A direct client uses the same list, create and update operations.

### 6. Commit the economic effect and the support record together

The first write is one positive credit in the server wallet's configured currency. The project maps the selected player to an existing account and supplies the funding account and maximum amount. A shared schema validates a bounded ticket identifier, canonical positive decimal text, currency and a trimmed nonempty reason. Reject fractions, signs, exponent notation, overflow, invalid account pairs and out-of-policy amounts. Convert exact amounts to BigInt at the domain boundary and encode them as decimal strings on the wire. Display the normalized reason and exact values before review. Each game supplies its own business limit. Keep the ticket free of personal data and the reason limited to operational details.

**Identity.** Use a unique tuple of project, environment, realm, action and case-sensitive ticket. The caller supplies a stable support ticket. Keep the player out of that key so a changed recipient conflicts. Keep the operator out so two agents share one outcome. Compare the recorded player, currency, amount and normalized reason on every repeat. Persist the first actor and timestamp. Use a collision-free encoding of the scoped tuple as the ledger idempotency key in a reserved namespace.

**Transaction.** Run the game's existing credit policy and the following work through the same SQL client. Require interactive transactions and the authoritative wallet. The mounted service fails explicitly if a configured write cannot meet these requirements.

1. After authenticating and validating the request, acquire the unique ticket in one outer SQL transaction. Use a unique insert with conflict handling in the receipt table. A provisional row exists only inside that transaction. An existing committed row resolves a repeat after current authorization and intent comparison. Check mutable eligibility and funding for new work only.
2. Resolve the authoritative accounts and post equal and opposite legs through `postTransfer` on that transaction. Use the existing integer, balance, currency and account-locking invariants. A pre-existing ledger transaction without its expected receipt is an integrity error.
3. Finish the same row with the ledger transaction ID, credited entry's balance after posting and server timestamp. Require the completed record before commit. A failure rolls back the provisional row and the transfer. Committed records have no edit or deletion operation. Keep the minimal identity and result for the lifetime of the referenced ledger transaction.
4. Return the committed receipt. On concurrent contention, read the winner after its commit or surface a temporary failure for explicit lookup. Never rerun a failed business effect internally. A missing receipt means only that a committed result is currently unavailable.

The existing [SQL adapter](../../../../packages/server/src/db/bunSqlClient.ts) configures savepoints for SQLite and PostgreSQL. Verify actual nested rollback on both. Reuse [migration composition](../../../../packages/server/src/db/migrator.ts), the ledger's transaction key and its account history index. The new record adds the ticket intent and accountable actor. Avoid a second journal of financial entries, a lease worker or a generic request replay table.

The game reads the same account on its next authoritative refresh or reconnect. A session cache must observe a newer wallet version. Keep balances out of save replacement paths. An administrative request cannot mutate an ECS World or advance simulation. A game whose economy depends on in-step events needs its own deterministic synchronization before enabling this group.

### 7. Keep React state, server data and form state distinct

| State     | Owner and transitions                                                                                                                                                                                                                                                   |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session   | Connect before protected navigation. On sign-out, access loss or stale context, retire the client, cancel reads, discard caches and draft state, and reconnect through the host. Revalidate on page restoration and before resuming a previously hidden protected view. |
| Selection | TanStack Router owns the player path. Keep tickets, reasons, session data and drafts out of URLs. The view query selects a page without carrying its data.                                                                                                              |
| Reads     | One Query client per verified context. Include target, player, operation and cursor in keys. Pass the query signal to the SDK. Keep previous-player data out of loading states. Late results can update only the context they started in.                               |
| Input     | TanStack Form owns field state. Use `Schema.toStandardSchemaV1` on the contract's input schema. Submit the validated canonical values. Repeat authorization and game rules on the server.                                                                               |
| Credit    | Model `editing → reviewing → submitting → confirmed / rejected / uncertain` as a discriminated state. An edit invalidates review. Only explicit confirmation starts the mutation. Derive in-flight status from that mutation.                                           |

Keep ticket, amount, currency, reason, selected player and context in an immutable review snapshot. A server-declared rejection returns to correction. Network loss, interruption, an ambiguous server failure or an invalid response yields an uncertain outcome. Do not persist or queue mutations offline. Configure mutation execution to avoid delayed automatic submission on reconnect. Disable mutation retries. Never dispatch from a render, mount effect or route loader.

A successful credit preserves the receipt and invalidates just the matching wallet, entries and audit history. A refresh error leaves the receipt intact. On uncertainty, offer a read-only ticket lookup on the same page, also available after reload by re-entering the ticket. Compare the recorded player and intent before presenting a recovered success. A conflict identifies a prior use without showing another player's protected details. An explicit retry of the same case retains its ticket.

Use a sidebar for the player overview, transactions, credit history and authorized role management. On the overview, show the activity and exact balance before and after each change. Keep transaction IDs available on demand. Fetch ticket details only through the audit group. Use a directly editable player page, a compact confirmation dialog and keyboard-reachable actions. Keep the target, player and amount visible in review. Place validation and transient feedback without layout shifts or reserved gaps, restore focus and announce outcomes. Preserve exact digits, long names and readable reasons at narrow widths. Avoid single-edge accents and redundant instructions.

### 8. Produce a package a custom team can actually install

Use one project-owned manifest with a real package name and version. Public exports are the client and its types at the root and the OpenAPI document at `./openapi.json`. Expose the shared form input schema through the root when used by the starter. Keep the raw contract source import local to the server and the export tool. The tool loads the reviewed contract after checking its transitive browser graph. It never starts an application, imports the demo or needs production configuration.

1. Validate the portable endpoint subset, closed schemas and unique group, operation and path names. Reject service-dependent codecs, dynamic unresolved imports and server or tooling imports with a source chain before evaluating the contract. Use the project's trusted build boundary.
2. Build ESM and declarations together in private staging from a consistent input snapshot. Generate OpenAPI 3.1 using `OpenApi.fromApi` on the same selected contract. Represent cookie authentication, context header, declared errors and exact string fields. Check parity of paths, methods and operation shapes including game-defined groups.
3. Use Bun's library output with an explicit allowlist of package files. The local `bun build --library` probe on `packages/api-client` emitted JS and declarations while retaining `workspace:*`. Require exact installable versions for runtime and declaration imports. Reuse the [release packaging rules](../../../../scripts/release/pack.ts) for public export mapping and dependency checks. Reject unresolved aliases, local paths and private workspace references. Declared portable dependencies such as Effect are allowed. Avoid loading the engine or requiring runtime setup in consumer code.
4. Pack the staged manifest and allowlisted files with `bun pm pack --ignore-scripts`, verify contents and check the input snapshot before atomically installing the archive under `dist/admin-api/`. Reject changed inputs and clean interrupted staging. Keep the last successful package. Publication and external credentials stay with the project.

A changed contract requires a fresh export and a corresponding version increment for distribution. Source consumers see incompatible changes on type check. A separately installed client acquires new types when it upgrades. For incompatible changes, coordinate deployment or keep the old contract available for the transition. The SDK cannot guarantee compile-time detection of changes on an independently deployed server.

## Risks / Trade-offs

- **Framework drift.** The template team maintains one tested React starter. Projects can retain their version or port source changes. Keep framework imports inside the web application and check the browser dependency graph.
- **Cache or privilege drift.** A hidden button cannot grant permission. Reauthorize the resolved resource, including for ticket reads. Discard previous context data on expiry and stale responses.
- **Ambiguous writes.** A transport failure can follow commit. Test lost replies and concurrent duplicate tickets against real SQL. Keep one searchable receipt and avoid optimistic balance changes.
- **Host differences.** The initial write path targets the Bun SQL backends with interactive transactions. D1 cannot run the existing multi-leg transfer. Select read-only groups on that host and verify the Worker graph stays portable.
- **Installed package size.** Existing platform dependencies can appear in the installation tree. Measure actual browser imports and fail a build that pulls in game startup, rendering or server code. Keep one HTTP codec path.

## Migration Plan

1. Ship the additive client and service subpaths and CLI assets. Verify the distributed CLI and SDK in a clean directory. Projects adopt the template explicitly. Game code, editor code and simulation stay independent of the new tools.
2. Connect an existing game by composing the selected admin groups with its HTTP layer. Start with read-only operator access. Deploy the static console at the trusted admin origin and route its API to the host. Keep the local demo entry and its database out of deployment.
3. In Eggsplode, project `EggsplodeStore.getProfile` and `listSaves` from `src/server/storage.ts` into the player page. Add an authorized project group for slot, revision, byte size and update time. Use the game's existing save kinds. Exclude provider details and save bodies. Verify through `src/server/main.ts` and the exported package. The local `core` and `bone` fields in `src/game/save.ts` lack a server ledger owner. Ship this integration read-only and exercise compensation through the starter's real game wallet. Preserve the local developer panel's separate playtest purpose.
4. For wallet adopters, append the receipt migration to the existing ordered migration list. Verify upgrade from populated databases before enabling credits. Fail closed if an enabled group lacks its tables, session resolver or permissions. Roll back by unmounting writes and reverting the UI while keeping the migration-aware server and every committed receipt. Older binaries can reject a database with extra migration versions. Preserve migration definitions in the rollback build. Correct credited value only through the game's authorized accounting process.

## Verification notes

Bun 1.5.0 packaged the local release set. The installed CLI scaffolded a full-stack game and the React console. The clean browser project installed the exported API archive with local tarball overrides for the unreleased Takten dependencies. A second install ran after removing the web app and retaining only the standalone API sources. Both clients read the same player, received the declared missing-player error, issued the same ticket and retrieved the same transaction across a server restart.

| Measured output                                         |   Bytes |
| ------------------------------------------------------- | ------: |
| Production console JavaScript                           | 650,616 |
| Production console CSS                                  |  13,374 |
| Production HTML                                         |     463 |
| API package archive                                     |   4,016 |
| Plain TypeScript verification client, including the SDK | 150,168 |

The measurements cover one local build with the starter's roles, credits and wallet groups. The archive is compressed. The browser asset sizes are before HTTP compression. The external consumer brought in no React, Base UI, TanStack or console CSS. A second client also created and updated a custom role through the exported SDK. The official console displayed the new grants.

- SQLite and PostgreSQL 17 covered migrations, concurrent credits, rollback, ticket recovery, role identity, version conflicts and target isolation. A nontransactional host can serve profile reads. The wallet layer requires interactive SQL transactions.
- Browser checks used a local Chromium session with desktop and narrow viewports. They covered focus and keyboard use, field errors, a lost response after a real commit, failed refresh and retry with the receipt open, role editing, another operator session and permission withdrawal while a credit was under review.
- Eggsplode uses a host-supplied operator session and a read-only contract for player profiles and save metadata. Its game and Worker builds exclude the console. Mini-game verification covered builds and artifact inspection. Native device sessions, a production identity provider and a public registry release were outside this run.
