# Implementation checklist

## 1. Define the portable project contract and Web SDK

- [x] 1.1 Add the portable admin declarations to `@takten/api-client/admin` and a small project contract selecting session and player groups. Verify with strict TypeScript that a read-only contract exposes only its selected calls and preserves string IDs above the safe integer range. Document group selection and error tags in the client reference.
- [x] 1.2 Expose the existing fetch sender through `@takten/platform` and implement the Promise interface in `@takten/api-client/web` using the existing endpoint compiler. Bind execution at the browser tool entry. Check that the ordinary game client still uses its configured sender and Effect services and that a web call runs without game initialization.
- [x] 1.3 Drive a real HTTP handler from the browser entry. Verify a successful response, declared middleware and domain errors, malformed responses, unexpected HTTP bodies, cancellation, timeout and network failure. Assert that an interrupted write is sent only once and that the public error guard narrows the documented safe fields.

## 2. Mount protected read-only administration

- [x] 2.1 Add the opt-in admin layer in `@takten/server/admin` and document the host session, target and permission inputs. Mount it in the bundled server alongside game HTTP, static files, RPC and rooms. Verify an absent group returns a missing API route, existing game routes work and incomplete mounts release resources on failure.
- [x] 2.2 Resolve the operator from the host session and enforce policy, context binding and trusted write origin on every protected request, including project-defined groups. Use direct HTTP checks for a player session, a read-only operator, session replacement, stale grants, wrong realm and missing binding. Verify 401, 403 and stale-context responses without exposing protected records.
- [x] 2.3 Implement exact player lookup and allowlisted projections with no-store responses and redacted operational logging. Read a real stored profile and verify missing, restricted and successful lookups, including the exclusion of provider subjects, private payloads and credentials.

## 3. Make a support credit durable

- [x] 3.1 Compose the wallet and credit groups and append the receipt migration after existing game migrations. Verify upgrade from populated SQLite and PostgreSQL databases, check the existing balances and receipt uniqueness, and document a rollback build that retains the migration history.
- [x] 3.2 Implement the scoped ticket transaction, canonical intent comparison, server-selected accounts and balanced transfer through the existing ledger. Verify one receipt, the original post-credit balance and the cited transaction through the public API. Reject disallowed currencies, fractional or overflowing amounts, unknown accounts and insufficient funds.
- [x] 3.3 Race two authorized operators using independent connections on SQLite and PostgreSQL. Verify one transfer, one receipt, one original actor and deterministic conflict handling for changed player, currency, amount or reason. Exercise a failure between the transfer and receipt completion and verify both roll back.
- [x] 3.4 Add authorized ticket recovery and bounded player ledger and audit queries. Check response loss after commit, process restart, lookup during an outstanding transaction, revoked access, equal-time entries, concurrent inserts, cursor scope and absent versus unavailable storage. Verify repeat submissions leave the original audit record intact.
- [x] 3.5 Connect the sample game's ordinary authenticated wallet read to the credited account. Verify an online refresh and a subsequent reconnect see the same durable result after an intervening save. Verify a nontransactional store can run the read-only contract and refuses an enabled credit group.

## 4. Build and distribute the API package

- [x] 4.1 Implement the project export in `@takten/build` and register `takten admin export` in `@takten/cli`. Verify the installed command produces a named, versioned local archive containing ESM, declarations and OpenAPI 3.1 from the same source revision. Document the package exports and the release team's versioning responsibility.
- [x] 4.2 Enforce import and file boundaries before evaluating the contract. Exercise a transitive server import, unresolved dependency, unsupported contract, accidental game-to-admin import, changed input and interrupted build. Verify contextual diagnostics, clean staging and preservation of the last usable archive.
- [x] 4.3 Install the archive in a clean external TypeScript application with no access to the game tree, UI dependencies or path aliases. Verify the installed dependency graph, declarations and browser output exclude React, Base UI, TanStack and console styles. Typecheck, bundle and run player lookup, ticket issuance, declared failure and recovery in a browser. Compare actual methods, paths, inputs, successes and errors with the packaged document.
- [x] 4.4 Extend the project contract with a protected game operation, change a required field and remove a group. Re-export and prove the stale consumer fails type checking, a corrected consumer reaches the new handler and the removed group disappears from calls, declarations and OpenAPI. Include the custom consumer example in the export guide.

## 5. Ship the editable React application on Bun

- [x] 5.1 Check release notes, publication times, peer ranges, licenses, install scripts and advisories for exact React, React DOM, `@base-ui/react@1.9.0` and TanStack Router, Query and Form pins. Verify an isolated clean install, a reproducible lockfile, React JSX type checking and the production browser dependency graph.
- [x] 5.2 Create the private development entry, loopback-only demo identity, isolated SQLite fixture and Bun HTML build scripts. Verify the starter can serve the real admin layer, refresh a React edit, release its resources and produce independently served static assets that exclude demo access and reload code.
- [x] 5.3 Build `Button`, `TextField` and `ConfirmDialog` under `web/src/ui/` with Base UI and local CSS variables. Verify label and error association, keyboard interaction, portal styling and focus return in isolation without application providers. Check the starter's imports for direct Base UI use outside `ui/` and dependencies from controls back into features or routes.
- [x] 5.4 Compose player features in code-based routes and wire the public project API and session-scoped Query state. Verify exact lookup, a deep link reload, rapid selection changes, history navigation, restricted and empty states, delayed replies after logout and a replacement session in a second tab. Document how to add one field using the shared control and verify one focus style edit reaches both lookup and ticket entry.
- [x] 5.5 Bind the shared input schema to TanStack Form in the credit feature and render errors through the shared field. Verify the review opens with Cancel focused and Escape preserves the draft without submitting. Implement explicit confirmation and receipt recovery. Verify edits invalidate review, duplicate actions are suppressed, reconnect cannot replay a write, stale confirmations fail, a lost response can be resolved after reload and refresh errors preserve the receipt.
- [x] 5.6 Exercise the complete player workflow in a real browser with keyboard-only input. Check focus restoration, accessible feedback, long identifiers and amounts, narrow and desktop bounds and stable hover, focus and error states. Inspect full-resolution screenshots, obtain independent visual review and provide an actual preview before UI handoff.

## 6. Deliver the installed CLI workflow

- [x] 6.1 Package the starter assets and register `takten admin init`. Verify installed help and printed steps in a new full-stack game and an existing game. Check the generated paths, including TSX, and confirm the game files and dependency state are preserved. Cover reruns, concurrent creation, symlinks and partial writes.
- [x] 6.2 Run the copied README instructions from a clean install, edit the player page and export again. Verify a CLI upgrade preserves the edit. Remove the web directory and its UI dependencies, repeat export and run the external consumer. Publish the source ownership, host mounting and independent deployment guides with the CLI reference and specification catalog.
- [x] 6.3 Exercise normal game type generation, checking and build with missing web dependencies and with a type error limited to the console. Verify the separate console check catches its error. Inspect Web, WeChat, Douyin, server and admin artifacts for crossed graphs and private inputs.

## 7. Exercise the real game and release paths

- [x] 7.1 Adopt the read-only console in Eggsplode's Bun host with its operator session and real profile and save metadata services. Verify a locally seeded game account through the official page and the exported project client. Confirm private save bodies, provider subjects and local currency edits are unavailable. Remove redundant game-side admin workarounds where present and document the actual integration.
- [x] 7.2 Build Eggsplode's game and Worker targets and verify the admin integration stays out of device and Worker graphs unless explicitly mounted. Compare the ordinary gameplay and persistence checks with the pre-integration baseline.
- [x] 7.3 Run the full packaged workflow with a real browser, a clean external consumer and a restart between credit and lookup. Record bundle sizes, tested backends and actual limitations. Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive` and resolve regressions before release.

## 8. Provide fixed permissions and editable roles

- [x] 8.1 Define a code-owned permission catalog and immutable administrator, support and viewer roles. Protect list, create and update operations and verify custom role isolation, persistence, stale versions, forbidden edits and session invalidation.
- [x] 8.2 Expose the role group through the project API and starter. Implement a permission-aware sidebar and role editor using local controls. Document how the host binds a role and how to verify it in the demo.
- [x] 8.3 Verify the role editor on desktop and mobile, keyboard operation, permission dependencies, persistence after restart, and a permission change while a confirmation is open. Recheck the packaged console and framework-independent client.

## Workflow follow-up

- Complete independent review for each implementation commit. Archive the change through OpenSpec after review and verify the resulting canonical specifications.
