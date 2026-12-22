# Game Admin Console

Project-owned support console built with React, Base UI, StyleX, and TanStack on Bun, paired with a portable `@project/admin-api` package generated from your game's Effect `HttpApi` contract.

Once scaffolded, your project owns all files under `admin/`. Takten supports the public API contract, Web SDK, and server layer; CLI upgrades do not overwrite or auto-merge your edits.

## Layout

```text
admin/
  package.json            private development scripts and UI dependencies
  bunfig.toml             Bun development server plugin registration
  styles.ts               StyleX transform for development and production
  build.ts                browser build with static CSS extraction
  api/
    package.json          installable @project/admin-api manifest and version
    src/contract.ts       selected HttpApi groups and shared schemas
    src/index.ts          browser tool entry exporting connectAdmin()
  web/
    index.html            Bun browser entry
    src/
      ui/                 styled Base UI controls and shared CSS variables
      features/           player lookup, wallet history, credit form, receipt recovery
      routes/             route definitions (/ and /players/$playerId) and composition
    tsconfig.json         React JSX and DOM types
  demo/                   loopback-only host, fixture identity, and isolated SQLite data
  README.md               this guide
```

## Commands

Start in the game root with Bun 1.5.0 or later.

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

Open `http://127.0.0.1:3400/demo/support` to inspect Mira Chen (`9007199254740993`). The overview pairs recent wallet entries with authorized support tickets. Expand a row for the transaction ID. Press `/` to search by player ID. Expand **Players** in the sidebar to page through transactions or credits. The incoming and outgoing totals cover the rows shown in the current view. Look up `10086` for an empty wallet history.

Select **Issue credit**, enter a ticket, amount and reason, then review the target and player before confirming. If the response is lost, use **Find receipt** with the original ticket. **Find receipt** remains available on `/players/:playerId` for operators with `credits.read` even while the player profile is loading, unavailable, or deleted (`PlayerNotFound`). A missing receipt can mean the write is still pending. A repeat must use the same values and ticket.

Legacy wallets can have currency codes with leading or trailing spaces. The console preserves those codes and shows balances, history and receipt lookup. **Issue credit** requires a currency accepted by the current credit contract.

Open `/demo/player` to see the game's own wallet read. A save updates the checkpoint only. Restarting the demo preserves the ledger and receipts in `admin/demo.sqlite` and creates new sessions. Open `/demo/viewer` to check read-only access. Demo identities are loopback-only. Stop the process before running the remaining commands in the same terminal.

The local demo uses Drizzle in `demo/game.ts` for player lookups and checkpoint updates. Its SQLite queries and the ledger share one Effect SQL connection layer. Takten runs the migrations and owns the ledger transactions. The demo pins the server adapter's Drizzle peer as a development dependency. Keep database tables and drivers on the server.

- `bun run check` type-checks the console with React JSX and DOM types independently of the game build.
- `bun run build` emits the static console, including self-hosted Geist fonts, Lucide icons and their notices in `dist/licenses.txt`.
- `takten admin export` runs from the game root and packs `@project/admin-api` (ESM, declarations, and OpenAPI 3.1) into `dist/admin-api/`.

Edit the groups in `web/src/routes/router.tsx` to organize the sidebar. A group appears when the operator can access at least one child. Each link keeps the selected player in the URL.

## Roles

Open `/demo/admin`, expand **Access control**, then select **Roles & permissions**. The matrix lists every code-defined permission. Admin manages roles, Support can issue credits, and Viewer can read players, wallets, receipts and credit history. The built-in roles are read-only.

Use **New role** to name a custom role and select its grants. Selecting **Issue credits** also selects the required player, wallet and receipt reads. Clearing one removes credit issuance. Only the built-in administrator can manage roles. The editor checks the saved version to prevent overwriting another administrator’s change. Reload after a conflict.

Your host assigns one role ID to each verified operator in a target. Open **Edit** to copy a custom role ID. To exercise that assignment locally, restart the demo with `ADMIN_DEMO_ROLE` set to the ID and open `/demo/agent`. Changes to that role take effect on the next request. Reconnect after a stale session and review any pending action again.

Mount `makeAdminRolesLayer(options)` alongside `makeAdminLayer(options)`, append `adminRoleMigration` and resolve each verified identity with `resolveAdminRole` as shown in `demo/main.ts`. Hosts managing permissions externally can omit the group, editor, and migration together.

## Customization

To add a game-specific field or customize the console:

1. Extend the contract in `admin/api/src/contract.ts` and implement the corresponding handler with `makeAdminGroupLayer` in your game server. Use paths under `/api/admin/`, apply `.middleware(AdminAuth)` to the completed group and declare write bodies as JSON schemas such as `Schema.Struct({ text: Schema.String })`. Mounting and exporting both check that every write body uses `application/json`.
2. Render the field in your player feature under `admin/web/src/features/` using `connectAdmin()` and the shared controls in `admin/web/src/ui/`.
3. Define component styles with `stylex.create` and compose them with `stylex.props`. The Bun dev server injects styles on reload. The production build collects StyleX rules into the stylesheet linked by `web/index.html`. Change `--focus` in `admin/web/src/ui/controls.css` to update the shared focus ring on player lookup and ticket entry. Map project ledger kinds to labels in `features/History.tsx`. Keep private notes and ticket details in the authorized credit history.
4. Run `bun run check`, `bun run build`, and `takten admin export` to rebuild the UI and package.

Example client usage with `@project/admin-api`:

```ts
import { connectAdmin } from "@project/admin-api";

const admin = await connectAdmin();
const player = await admin.players.get({ params: { playerId: "9007199254740993" } });

function confirmCredit() {
  return admin.credits.issue({
    params: { playerId: player.id },
    payload: {
      ticket: "CASE-817",
      currency: "gold",
      amount: "1000",
      reason: "Missing settlement",
    },
  });
}
```

Preserve player IDs exactly as entered, including spaces and leading zeros. Send amounts as decimal strings so values above `Number.MAX_SAFE_INTEGER` remain exact. Call `credits.issue` only from an explicit operator confirmation handler.

For example, a custom lookup form can use the same local field for a save slot.

```tsx
const [slot, setSlot] = useState("main");
return <TextField name="slot" label="Save slot" value={slot} onChange={setSlot} />;
```

## Layer and Base UI Boundaries

All three layers use React and StyleX. Keep shared tokens and element defaults in `ui/controls.css` and define component-specific styles beside their components.

| Layer in `admin/web/src` | Owns                                                                                                                                        | Allowed dependencies                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `ui/`                    | `NavGroup`, `Button`, `CopyButton`, `TextField`, `CheckField`, `SidePanel`, `ConfirmDialog`, accessible structure, and shared CSS variables | React, `@base-ui/react` subpaths, Lucide and local CSS |
| `features/`              | `PlayerLookup`, `Wallet`, `HistoryTable`, `CreditForm`, `Roles`, receipt recovery, and domain translation                                   | Local `ui/` controls, `@project/admin-api`, TanStack   |
| `routes/`                | Player ID, sidebar navigation and page composition                                                                                          | TanStack Router, `features/`, and `ui/`                |

- Only `admin/web/src/ui/` may import `@base-ui/react` (including types).
- Keep controls independent of application providers, router state, query clients, and API types.
- Keep permissions, validation decisions, form instances, and mutations inside `features/`.
- Lower layers never import `routes/`.

## Custom-Only API Path

If you prefer to build or integrate your own web console:

1. Keep `admin/api/` and your game's `/api/admin` server mount.
2. Remove the private web app and demo host, including their build scripts, configuration and dependencies. The standalone `admin/api/` package needs only `@takten/api-client` and `effect`.
3. Run `takten admin export` from the game root with the standalone API dependencies installed.
4. Install the resulting archive from `dist/admin-api/` into your own TypeScript, React, Vue, Solid, or plain browser project.

The exported package excludes React, Base UI, TanStack, StyleX, and console styles. It exposes the Promise client and types at the root and the OpenAPI 3.1 document at `@project/admin-api/openapi.json`.

## Mounting and Deployment Notes

- Mount the admin `HttpApi` under `/api/admin` on the server (for example with `createBundledServer({ apiLayer })`).
- If you create the Effect handler directly, import `DEFAULT_MAX_PARAM_LENGTH` from `@takten/server` and call `HttpRouter.toWebHandler(routes, { routerConfig: { maxParamLength: DEFAULT_MAX_PARAM_LENGTH } })` as in `demo/main.ts`. This lets the router match full 128-character tickets.
- Serve the built static console on its own trusted origin and route `/api/admin` to the host. Route `/` and `/players/:playerId` to `index.html` so a deep link survives a reload. Serve missing API paths as API errors.
- Production requires a real operator session distinct from player authentication (`Secure`, `HttpOnly`, `SameSite` cookie). The demo host in `admin/demo/` is strictly for loopback development and must never be deployed or imported from production code.
- `admin/package.json` binds `@project/admin-api` via `workspace:./api`, so renaming `"name"` in `admin/api/package.json` keeps internal `@project/admin-api` imports working across `bun install`, `bun run check`, `bun run build`, and `bun run dev`.
- All admin responses use `no-store` and require the session-scoped `X-Admin-Context` header (ASCII characters only) after `connectAdmin()` discovers the current session.
- Only projects enabling ticketed credits need the receipt migration. Keep existing committed receipts and migration definitions when rolling back a deployment.
