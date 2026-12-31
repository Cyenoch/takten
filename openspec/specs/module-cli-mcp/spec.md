# CLI, MCP & Agent-Native Tooling

## Purpose

The CLI and MCP expose the same project operations and structured diagnostics that the editor uses. Automation uses commands with stable schemas and explicit outcomes.

`@takten/cli` owns CLI and MCP entry points. `@takten/session` owns live project access and `@takten/commands` owns edit operations.

- Scaffold, develop, check, build, open the editor, run a game, replay and operate local services.
- Inspect components, presets, assets and documents. Validate and apply edits individually or as transactions.
- Request playtest input, bounded stepping, state, screenshots and logs. Record and replay headless runs through the CLI.

## Requirements

### Requirement: Shared commands and diagnostics

Share one command registry and session authority for editor, CLI and MCP mutations. The system SHALL decode each command at the session boundary and report contextual errors and keep stdout machine-readable in JSON and protocol modes. A failed invocation returns failure and leaves project data unchanged by that operation.

#### Scenario: Shared commands and diagnostics

- **WHEN** the same valid edit is submitted through editor, CLI and MCP, followed by an invalid batch
- **THEN** The valid edit produces the same canonical document through each interface. The invalid batch changes neither the saved document nor history.

#### Scenario: Shared commands and diagnostics case 2

- **WHEN** a test will check a project with a type error, broken reference and asset overage
- **THEN** Structured diagnostics identify each distinct failure with a location or asset. Invalid CLI file arguments return a nonzero exit with a concise diagnostic.

### Requirement: Authenticated and bounded sessions

Discover and reuse a live session only after validating address, project identity and authentication. The system SHALL serialize competing session starts and edits and keep reads and tool outputs bounded and allow cancellation. The system SHALL release subprocesses, temporary session data and transports on interruption.

#### Scenario: Authenticated and bounded sessions

- **WHEN** A second client attempts to reuse a session with invalid project identity or authentication
- **THEN** The session rejects the request. An interrupted authorized session releases its child processes and transports.

### Requirement: Generated and validated tool contracts

The system SHALL generate command and component references, defaults, constraints and machine-readable schemas from the registered definitions and expose detailed schemas on demand. The system SHALL keep schemas finite, consistent with decoders and capable of reporting invalid paths.

#### Scenario: Generated and validated tool contracts

- **WHEN** a registered field is added and the reference and MCP schemas are generated
- **THEN** The output includes the field description, default and bounds. The index links resolve and MCP responses satisfy their published schemas.

### Requirement: Scoped extensions and scripted playtest

Represent runtime, build and editor extensions through their owning plugin contracts. The system SHALL use Effect scopes for tool resources, and scope route, command and listener registrations to a plugin instance and separate build/tool imports from runtime entry points.

#### Scenario: Scoped extensions and scripted playtest

- **WHEN** a caller loops over bounded `run_frames` and `run_entities` calls and evaluates its own playtest predicate
- **THEN** The caller stops when the predicate is true or its budget expires. On success it captures a screenshot with `run_picture`. In either case it ends the run with `run_close`, which releases the run's resources.

#### Scenario: Project plugin reload

- **WHEN** a project plugin is reloaded repeatedly and the session then shuts down
- **THEN** Each reload leaves one active registration. Shutdown removes that registration.

### Requirement: CLI recording and replay

The CLI SHALL write a recording when a headless run requests `--record` and verify that artifact through the replay command.

#### Scenario: Replay a CLI recording

- **WHEN** `takten run --steps 120 --record <file>` writes a headless run recording in the fixture project and `takten replay <file>` replays that artifact against the same project and build inputs
- **THEN** The replay reproduces the recorded state hash checkpoints without divergence.

### Requirement: Local CLI workspace binary

`@takten/cli` SHALL expose the `takten` executable binary via its `bin` manifest entry with a Bun shebang, and workspace or linked projects declaring `@takten/cli` SHALL resolve `node_modules/.bin/takten` locally with Bun.

#### Scenario: Linked project invokes takten from local bin

- **GIVEN** a project declaring `@takten/cli` via workspace or local `link:` dependency
- **WHEN** the project installs dependencies and invokes `node_modules/.bin/takten --help`
- **THEN** the binary executes locally with exit code 0 without querying a remote package registry.

### Requirement: Stale generated type detection

`takten types --check` and `takten check --frozen` SHALL detect out-of-date `.takten/` generated files against current source inputs and emit an actionable `types` error naming changed inputs and `takten types`.

#### Scenario: Detect stale generated types before cryptic typecheck failures

- **GIVEN** a project whose `.takten/` files were generated before a CSV table or message catalog changed
- **WHEN** `takten types --check` or `takten check --frozen` runs
- **THEN** the command fails with an actionable `types` error naming the changed input(s) and instructing the user to run `takten types`.

### Requirement: Structured check output and scene reporting

`takten check` SHALL group plain-text diagnostics by severity with summary counts, support `--ignore-unused-assets` and `@takten/build/audit` unused-asset rules, and report skipped scene checks only when a `bundle` error prevented them.

#### Scenario: Separate severities, filter ignored unused assets, and report scene checks truthfully

- **GIVEN** a project with errors, warnings, and unused assets matching ignore globs configured in `@takten/build/audit` or `--ignore-unused-assets`
- **WHEN** `takten check` runs and builds succeed even with bundle warnings
- **THEN** ignored unused assets are omitted, remaining unreferenced assets are reported at `info` severity, output groups `Errors`, `Warnings`, and `Info` with a summary count line, and no false "scenes were not checked" notice is emitted.

### Requirement: Scripted CLI screenshot automation driver

`takten screenshot` SHALL accept a TypeScript/JavaScript scenario script (`<script.ts>` or `--script <script.ts>`) validated before launching a WebView, and `PlayedGame` MUST provide bounded conditional waiting (`waitUntil`, `waitForText`, `waitForFocus`, `waitForScene`) and path-contained `shot(relativeOutPath)` captures. Execution MUST release all WebView, route, and server resources via Effect `Scope` even when a wait, assertion, or capture fails.

#### Scenario: Drive UI and gameplay inputs with conditional waits and contained shots

- **GIVEN** a project with interactive UI and scene transitions and a TypeScript scenario using `defineScreenshotScenario` with `waitForText`, `waitForFocus`, `waitForScene`, `waitUntil`, `uiClick`, `frames`, and `shot`
- **WHEN** `takten screenshot <script.ts>` (or `takten screenshot [dir] --script <script.ts> --out <final.png>`) runs
- **THEN** the scenario executes deterministically against `PlayedGame`, writes contained checkpoint PNGs under the output root, reports every captured screenshot path, and closes all WebView and server resources cleanly.

#### Scenario: Reject invalid scripts, traversal/symlink escapes, and expired waitUntil budgets with Scope cleanup

- **GIVEN** a missing or invalid scenario module, a `shot(...)` path attempting `..` traversal, absolute path, NUL byte, or symlink escape, or a `waitUntil` condition that never becomes true within `maxSteps`
- **WHEN** `takten screenshot` or `captureScreenshot` runs
- **THEN** invalid script paths fail with usage diagnostics before launching a WebView, symlink/traversal escapes fail before writing outside the output directory, expired `waitUntil` throws a diagnostic naming `label`, elapsed steps, current scene, and UI summary, and all WebView and server resources are released cleanly via Effect `Scope`.

### Requirement: Initialize editable administration source

`takten admin init` SHALL add a single self-contained `admin/` directory to a Takten project. It SHALL include the editable official web application, project API source, a local sample host and instructions for mounting the real service. It SHALL preserve existing project files, configuration and dependency state and report concrete next steps.

#### Scenario: Start from a new or existing game

- **WHEN** a developer runs the installed CLI in a project created with `takten new` or an existing game with its own server
- **THEN** the developer can follow the printed steps to install the starter's pinned dependencies, open a local sample player and complete a ticketed credit
- **AND** creating the starter alone neither enables admin routes in the game server nor edits the game's manifest, configuration or lockfile

#### Scenario: Protect an edited console

- **WHEN** the developer edits a copied page, then runs initialization again
- **THEN** the command exits unsuccessfully, identifies the occupied destination and preserves every existing file including the edited page

#### Scenario: Fail safely before handing over the starter

- **WHEN** the destination is a symlink, the directory becomes occupied during creation or a required template file cannot be written
- **THEN** the command fails with the affected path, cleans only its own staging files and leaves no partially installed starter or writes outside the project

### Requirement: Export the project API independently

`takten admin export` SHALL build a local installable package from the project's current admin API source and manifest. The command SHALL identify the resulting package name, version and artifact path. It SHALL run independently of the console, live game services, credentials and publishing access.

#### Scenario: Export without a web application

- **WHEN** a project retains only its admin API source and required build dependencies and runs the export command
- **THEN** the command produces a local package containing the client, declarations and OpenAPI document without starting a server, requiring a UI framework or contacting a package publisher

#### Scenario: Report a failed export

- **GIVEN** a previously usable package and a contract containing an illegal server import, unsupported endpoint or type error
- **WHEN** the developer runs export again
- **THEN** the command exits unsuccessfully with a source location or endpoint and cause, preserves the previous artifact and reports no successful export

#### Scenario: Discover the commands from a packaged CLI

- **WHEN** a developer requests the installed CLI's admin command help and runs the documented initialization and export workflow
- **THEN** the advertised commands work from the distributed CLI and identify missing project or API inputs with actionable diagnostics

### Requirement: Explicit project revision for interactive work

An attached interactive tool SHALL default to the authenticated session's accepted documents and identify the selected source and revision on reads, spatial queries, edit previews, checks, runs and captures. Tools SHALL support explicit saved input. Offline invocations SHALL resolve saved input by default. A requested session or revision that cannot be read SHALL fail explicitly.

#### Scenario: Read and run an unsaved position

- **GIVEN** the saved X is 0 and an Editor command sets it to 128 without saving
- **WHEN** an attached agent reads, queries, checks, runs five fixed steps and captures the stationary object
- **THEN** all results identify the same session input and show the value or outcome for 128, disk stays at 0, and explicit disk execution agrees with the earlier saved run.
- **AND** after saving, the same seed and launch on disk reproduce the prior session run's hashes.

#### Scenario: Lose a selected session

- **WHEN** a requested session closes, a different project responds or an old revision is unavailable
- **THEN** the operation reports the specific selection problem without running on another input.

### Requirement: Conditional edit and preview against one authority

Preflight SHALL evaluate the exact batch on one revision with the same command decoders, permissions and file-operation restrictions as commit. A preview SHALL supply the revision required to apply it. An intervening change SHALL invalidate the conditional write. Identical retries of a committed operation SHALL return its original receipt within the documented deduplication scope.

#### Scenario: A second client changes a previewed prefab

- **WHEN** an agent previews an edit, the Editor changes the prefab, and the agent submits its earlier plan
- **THEN** commit reports a conflict and the current revision, preserves the Editor change and creates no extra undo entry.

#### Scenario: Retry after losing a successful reply

- **WHEN** a client repeats a committed request with its original key and base revision, then reuses that key for a different batch
- **THEN** the repeat reports the original commit once, the altered request conflicts, and history contains one entry.

#### Scenario: Preview an exclusive operation

- **WHEN** a batch mixes a disk-exclusive asset move with ordinary writes that cannot share its transaction
- **THEN** preview and commit both identify the offending operation and leave disk, documents and undo untouched.

### Requirement: Bounded provenance and impact queries

CLI and MCP SHALL expose the same field explanations and batch impact as the editing session. Results SHALL include the inspected revision, stable locators, deterministic order, completeness and continuation when more data exists. A budget-limited scan SHALL identify partial totals. Stale continuation SHALL require a fresh query.

#### Scenario: Page through many occurrences

- **WHEN** an agent requests two occurrences per page across a nested prefab graph and reads every page at one revision
- **THEN** each affected occurrence appears once in stable order and the completed totals agree with the Inspector.
- **AND** after a source edit an earlier continuation returns a stale result without mixing revisions.

#### Scenario: Stop a costly inspection

- **WHEN** a caller cancels or exhausts its work budget before scanning every dependent
- **THEN** the result distinguishes incomplete work from zero matches, releases temporary state and leaves content and undo history intact.

### Requirement: Bounded read-only replay inspection

CLI and MCP SHALL open a reproduction against an identified project snapshot, report available steps and verification coverage, seek to an exact retained step, compare two states, query events and entity history, and release the inspection. Each request SHALL be read-only, scoped to the authenticated project and limited by step work, result size and lifetime.

#### Scenario: Inspect the same incident through two tools

- **WHEN** an agent opens a recording, seeks to 12, compares 11 with 12 for one field and closes the inspection
- **THEN** CLI and MCP return the same identities, values, range and confidence in the evidence, while a user's open game retains its cursor and pending edits.

#### Scenario: Bound and cancel a large query

- **WHEN** a request exceeds the available interval, budget or output limit, is cancelled, or uses an expired or foreign handle
- **THEN** it reports bounds, partial coverage and continuation where applicable or a specific denial, releases abandoned resources, and exposes no data from another session.

### Requirement: Verify a candidate fix against a recording

Verification SHALL distinguish exact replay from testing a different build with the same compatible recorded inputs. A candidate run SHALL require an explicit bounded assertion and report baseline and candidate identities, covered steps, first difference and assertion result. It SHALL preserve the original evidence. A failed, unevaluated or inconclusive assertion SHALL never yield a passing exit status.

#### Scenario: Verify a behavior-changing fix

- **GIVEN** the original recording reproduces an entity fault at step 37
- **WHEN** a compatible candidate changes state at 32 and meets an explicit entity-value assertion at 40 using available input through 40
- **THEN** the report preserves the original fault, identifies the first changed boundary and the passing assertion, and labels the result as candidate verification.

#### Scenario: Preserve a failing regression result

- **WHEN** exact verification diverges or the requested assertion is false, outside captured input, or blocked by an incompatible input layout
- **THEN** the structured result identifies the first failure or missing prerequisite, CLI returns nonzero, MCP returns the same outcome and the original file is unchanged.

### Requirement: Reproduction verdict parity

CLI and Editor SHALL use the same launch interpretation and verification result for the same artifact, project inputs, host and checked range. Results SHALL distinguish verified coverage, invalid input, incompatibility, incomplete evidence, reproduced faults and first observed simulation divergence. A mismatch before simulation SHALL identify the setup field. A plain replay SHALL succeed only for complete agreement over the requested range.

#### Scenario: Compare launch and target selection

- **WHEN** the CLI and Editor verify a normal title recording, an explicitly requested room recording and an edited recording with a web-specific module
- **THEN** both use the matching target and agree on the initial state, covered range, final hash and result for each.

#### Scenario: Distinguish setup mismatch and simulation divergence

- **WHEN** verification receives an incompatible layout, a changed first state or an altered input producing a mismatch at step 23
- **THEN** the first case reports the incompatible layout before execution, the second names the initial boundary and the third reports 23 with expected and actual evidence
- **AND** machine output and exit status indicate failure without presenting setup as a negative simulation step.

#### Scenario: Keep previous recording formats usable

- **WHEN** an existing raw recording, problem report or version 1 reproduction is opened through its supported route
- **THEN** compatible evidence remains playable, legacy requested-scene intent is honored, and missing proof for a legacy edit is disclosed instead of declaring a verified match.

### Requirement: A playable authoring example from project creation

The default game scaffold SHALL demonstrate an editable layout, a reusable prefab and a registered TypeScript scene whose system consumes authored initial values. It SHALL provide the project commands and real source paths needed to validate, run and edit the example. More specialized templates SHALL document the same conventions for the features they use.

#### Scenario: Change the starter from two entry points

- **WHEN** an author creates the default project, moves one instance in the Editor, saves, then uses the documented CLI command to change a field on another instance
- **THEN** the project check passes, both edits appear in the first playable scene, and its lifecycle and system run once per expected entry and step respectively.

#### Scenario: Rebuild generated files

- **WHEN** an author regenerates the default project's derived files from a clean checkout twice
- **THEN** the second generation produces the same content, the authored layout and TypeScript files retain the changes, and a fixed-seed run yields the same hashes.

### Requirement: Project-aware authoring reference

The project reference for humans and agents SHALL identify source ownership, registered components, available commands, supported play targets and the validation route from current project definitions. It SHALL distinguish project extensions from engine defaults and explain how to refresh stale derived outputs.

#### Scenario: Discover a custom component and a data kind

- **WHEN** a project exports a new component and registers a custom asset kind and command
- **THEN** its refreshed reference identifies the declaring source, valid fields, editable asset and command schema, and the command in the example passes preflight.

#### Scenario: Use a project with different capabilities

- **WHEN** an agent inspects a minimal project with no tables, optional asset plugin or explicit authoring entry
- **THEN** the project view lists only available actions, gives a working scene edit and run path, and identifies missing registrations for unavailable actions.

### Requirement: Preview and apply a typed authoring script

A trusted project-local TypeScript authoring script SHALL receive a read-only project view and explicit inputs and return a batch typed from the registered commands. Editor, CLI and MCP SHALL expose the same plan, diagnostics and conditional apply. Apply SHALL submit exactly the reviewed commands once, as one undoable transaction. An empty result SHALL be a no-op.

#### Scenario: Place a group of reusable objects

- **WHEN** an author previews a script that places twelve prefab instances and connects references, then applies that plan
- **THEN** preview shows the intended targets and operations with no writes, apply produces the reviewed placements and references, and one undo restores the previous documents.

#### Scenario: A plan becomes invalid

- **WHEN** a script throws, an operation fails validation, an execution exceeds its budget, or a script input changes before apply
- **THEN** the tool reports the script and failing operation or changed input, commits nothing and releases the materialized view.

#### Scenario: Respect project trust and script location

- **WHEN** a tool receives an untrusted project, inline executable text, or a script path resolving outside the approved project
- **THEN** the script cannot start and no authoring command is submitted.

### Requirement: One field contract for authors and agents

Generated writable types, document schemas, command detail, CLI and MCP catalogs and the Inspector SHALL agree on defaults, constraints, role, visibility, debug permissions and promotion eligibility. Readable state SHALL remain discoverable with a reason for any denied operation. Preflight and commit SHALL enforce the same decisions.

#### Scenario: Compare a live state field and an editable field

- **WHEN** a user requests field detail for `Lamp.lit` and an authored range, inspects both during play and attempts edits from the CLI and MCP
- **THEN** the catalogs describe state ownership for the first and numeric constraints for the second, writable schemas accept only the authored field, and preview and commit return matching field errors for rejected values.

#### Scenario: Refresh after metadata changes

- **WHEN** only a component permission or constraint changes
- **THEN** freshness checks identify the declaring input and regenerated references, schema and a refreshed session expose the new decision together.

### Requirement: Dimension-aware spatial queries

CLI and MCP SHALL expose the same 3D world bounds, camera selection, viewport projection and visibility evidence for scenes and runs. Queries SHALL preserve filters, pagination, revisions and the existing 2D result shapes. Results SHALL distinguish conservative frustum candidates, unknown bounds and measured surface hits.

#### Scenario: Mixed scene bounds

- **WHEN** a scene includes planar sprites and a spatial prefab under a rotated or scaled parent
- **THEN** both interfaces return the same world-space 3D minimum and maximum separately from planar bounds and identify any entity whose bounds cannot be established

#### Scenario: Frustum intersection

- **WHEN** the selected spatial camera excludes a layer and an animated model crosses its near plane behind another object
- **THEN** the excluded layer follows the visibility filter, the intersecting model remains a candidate and neither occlusion nor an exact screen rectangle is inferred from incomplete geometry

### Requirement: Spatial asset and capture diagnostics

Project checks and generated authoring references SHALL expose the same spatial fields and model diagnostics used by editing and building. Screenshot and run-picture commands SHALL use the active rendered view set. Audits SHALL label estimated and measured evidence and fail a requested budget whose measurement is unavailable.

#### Scenario: One error across tools

- **WHEN** a prefab selects an unknown clip
- **THEN** check output, the editor and the equivalent MCP operation identify the same project revision, prefab part, field path, model and invalid selector

#### Scenario: Rendering cost attribution

- **WHEN** an audit captures repeated models in two views and a held portrait with shared resources
- **THEN** CLI and MCP agree on submitted instances, draws, target refreshes, transferred bytes and distinct resident resources, and identify which values were measured

#### Scenario: Actual picture and headless audit

- **WHEN** a rendered run captures a mixed frame and a headless range audit requests a GPU-only metric
- **THEN** the image includes the spatial view, 2D content and UI at the identified step, and the audit marks the metric unavailable for affected samples with a failing budget result instead of a zero measurement

### Requirement: Inspect 3D physics through shared tools

The CLI and MCP SHALL expose the same bounded, read-only 3D physics inspection. Authored inspection SHALL report resolved shape definitions, owners and joint endpoints. Runtime inspection SHALL support ray, sweep, overlap, active pairs and state usage at a specified step. Responses SHALL identify source, revision and applicable step, hash and entity lifetime. Existing planar query results SHALL retain their meaning and format.

#### Scenario: Authored and simulated evidence

- **WHEN** a tool inspects two prefab occurrences and then queries a scene after one has fallen
- **THEN** the document result names each occurrence's resolved colliders and anchors, the simulation result identifies the actual step and changed pose, and a request for live contacts from a document explains the required source

#### Scenario: The same filtered query in both clients

- **WHEN** both clients issue a paginated query at the same recorded step with sensors excluded and a layer filter
- **THEN** ordered rows, collider and body identities, distances and pagination agree with the game service, and a cursor from another revision, step or filter is rejected

#### Scenario: Same tick after correction

- **WHEN** a client reads the first page of contacts and the run restores a different history at the same step and revision before the next page
- **THEN** both tools reject the old cursor and a fresh query returns only the new history
- **AND** a recording cursor remains valid only for the same immutable artifact, checkpoint, selected state and query

#### Scenario: No committed result

- **WHEN** a client asks for physical contacts in a game without the service, before its first physics step or beyond the allowed inspection budget
- **THEN** the result distinguishes the applicable reason from an empty successful query and the inspected session has not advanced

### Requirement: Physics diagnostics and measurements

Project checks, generated references, CLI and MCP SHALL agree on editable physics fields, valid shape and layer choices and diagnostic locations. Run inspection SHALL expose measured physics image size and capacity, body counts, active pairs and solver workload where available. Unavailable measurements SHALL be explicit.

#### Scenario: Inspect an invalid joint

- **WHEN** a prefab override redirects a hinge to the same body as its other endpoint
- **THEN** both clients and project checks identify the same revision, file, occurrence, joint relation and reason

#### Scenario: Diagnose a large checkpoint

- **WHEN** an agent inspects the same busy simulation at two recorded steps
- **THEN** each result attributes actual used physics bytes and counts to its own step, distinguishes reserved capacity from used bytes, and reports unavailable timing separately from a zero duration

### Requirement: Discoverable voxel authoring

CLI and MCP SHALL expose the same versioned input definitions, limits, defaults, coordinate convention, selectors, available commands and error locations. The project catalog SHALL identify the editable source, missing registrations and a valid example. A caller SHALL be able to propose a complete new model in one request and revise a named feature without sending the full document.

#### Scenario: Start with an unfamiliar project

- **WHEN** an agent discovers voxel modeling on a registered project and submits the documented example
- **THEN** the example passes preflight, the preview identifies the source revision and the project has no new file or undo entry until the agent applies the edit

#### Scenario: Missing authoring setup

- **WHEN** the project lacks the model plugin or the editable data kind failed to load
- **THEN** discovery identifies the missing registration and the available read and delivery actions, and attempting to edit reports the missing capability

### Requirement: Bounded spatial inspection for agents

An agent SHALL be able to query part and operation IDs, bounds, anchors, palette usage, ownership, visibility, overlaps, connectivity, contacts, empty regions, cell slices and cost contributors. Results SHALL support filters and revision-bound continuation. The default response SHALL bound its size independently of cell count. Partial data SHALL carry coverage and a way to narrow or continue the query.

#### Scenario: Inspect a floating component using text

- **WHEN** a text-only client asks why a handle fails to touch a body
- **THEN** the response locates the components, reports face contact count, the nearest gap and relevant cell coordinates, and distinguishes a corner touch from a supported attachment

#### Scenario: Resume a large inspection

- **WHEN** an agent pages through a dense slice and another client revises the model
- **THEN** earlier pages have stable order and the next request reports a stale continuation with the current revision before returning mixed results

### Requirement: Comparable voxel previews

Tools SHALL preview inline drafts, selected files and prospective edits in memory. Callers SHALL be able to compare the base, proposed source and selected delivery under identical framing, obtain labeled PNG views, query pixels back to source features and request text-only differences. Reports SHALL distinguish changes caused by editing from changes introduced by export.

#### Scenario: Locate a visual mistake

- **WHEN** a client requests front and oblique views, selects a painted pixel and asks for its source
- **THEN** the result identifies the camera and revision, hit cell, normal, geometric part and paint operation, or explicitly identifies background or an approximated surface

#### Scenario: Match an aligned reference

- **WHEN** an agent supplies an orthographic silhouette mask for one view
- **THEN** the tool reports alignment, covered view, missing and excess regions and overlap for that view, with unseen views identified as unobserved

#### Scenario: Compare two alternatives

- **WHEN** an agent previews two different edits on the same base and requests the same cameras
- **THEN** it can compare scale, cost, affected regions and quality directly, discard either proposal and recover the base without undoing a project mutation

### Requirement: Conditional voxel edits

The shared edit command SHALL support creation with an absence check, ID-based operations, grouped changes and preconditions on affected regions, protected parts and spatial relations. Preflight and apply SHALL resolve the same command against one project authority. A committed batch SHALL obey existing revision, retry, history and save rules.

#### Scenario: Raise only the left eye

- **WHEN** an agent previews and applies a one-cell upward translation limited to the left eye region with the right eye and silhouette protected
- **THEN** the result reports the exact changed cells and colors, the protected checks pass, and one undo restores the earlier source

#### Scenario: An indirect effect leaves the allowed region

- **WHEN** a proposed edit changes a shared swatch or moves a parent so that a protected child changes
- **THEN** preflight and apply both identify the first offending feature or cell and reject the whole edit

#### Scenario: Interleaved authors and a lost reply

- **WHEN** an artist changes the previewed revision, then an agent refreshes, applies a new proposal and retries after losing its receipt
- **THEN** the original request conflicts, the identical retry returns the successful receipt within the deduplication scope and the shared file requires the reviewed contributor set on save

### Requirement: Actionable voxel export results

Both interfaces SHALL export a selected revision to a contained artifact, identify the exact source and profile, and return verifiable cost and quality evidence. Diagnostics SHALL distinguish invalid input, stale identity, work limits and failed constraints. Suggested savings SHALL identify their baseline and whether they were measured. Failed or cancelled work SHALL preserve earlier outputs.

#### Scenario: Reduce cost without guesswork

- **WHEN** an agent inspects a model over budget and requests a comparison with a simpler detail
- **THEN** it receives the actual whole-model count difference, affected features, quality changes and failing limits for each evaluated variant, including any increase caused by the edit

#### Scenario: Export the reviewed result

- **WHEN** a caller exports the accepted revision with its reviewed delivery settings through CLI and MCP
- **THEN** both receipts identify the same model content and output hash, and an invalid destination, failed validation or interrupted export leaves no partial result

#### Scenario: Separate delivery from game performance

- **WHEN** an agent previews a model headlessly and requests game draw or residency measurements
- **THEN** the result distinguishes asset estimates from measured scene data and points to the rendered inspection path for unavailable evidence

### Requirement: Agent parity for artist operations

The agent catalog SHALL expose palette creation and exchange, ramp and pattern settings, selections, stamps, cleanup, alignment, distribution, trim and protection through the same semantic operations as the Editor. A caller SHALL be able to send one bounded intent, inspect the proposed mask and submit a revision-checked batch. Asset and palette inputs SHALL resolve within the selected authority.

#### Scenario: Copy and recolor a motif

- **WHEN** a caller chooses a stamp by asset, places an array, remaps one paint role and asks for contact and cost deltas
- **THEN** the preview identifies source digests, new IDs, color mappings, affected bounds, contacts and whole-model costs, and the accepted batch reproduces the Editor result

#### Scenario: Change an input during review

- **WHEN** a selected stamp or palette image changes before a reviewed edit commits
- **THEN** the operation rejects the stale dependency and identifies the changed input without applying any partial changes

### Requirement: Discoverable skeletal authoring

CLI and MCP SHALL provide matching schemas and bounded queries for models, source revisions, scenes, joint hierarchies, bind transforms, editable targets, assignments, sockets, takes, curves, markers, gameplay users and active layers. Results SHALL distinguish source labels from stable IDs, identify units and coordinate space, and disclose incomplete coverage.

#### Scenario: Locate an imported bone

- **WHEN** an agent searches for a wrist under a particular parent in a model with repeated display names
- **THEN** the response identifies the relevant hierarchy, stable target, rest pose and affected tracks or presents the unresolved candidates without guessing

### Requirement: Guarded motion edits

An agent SHALL be able to create and edit a voxel skeleton, assignments, poses, takes, keys and sockets and coordinate dependent gameplay edits in a single session batch. Preflight and apply SHALL honor the same model, motion and clip dependencies, change limits, history, retry and contributor-aware save rules.

#### Scenario: Correct one limb

- **WHEN** a caller proposes replacing one right elbow key while protecting the opposite arm and root path
- **THEN** the preview shows the local edit and its inherited effects, the accepted action matches that preview and one undo restores the prior keys

#### Scenario: Model changed while editing

- **WHEN** the source GLB, voxel part order or a referenced game clip changes after preview
- **THEN** the obsolete batch identifies its stale dependency and leaves the new session data intact

#### Scenario: Copy a take during a reimport

- **WHEN** an agent previews a skeletal take from another model and either character is reimported before apply
- **THEN** the result identifies the stale input, and retrying with fresh dependencies repeats the compatibility check before writing any channel

### Requirement: Sampled motion evidence and export

A caller SHALL obtain repeatable pose and time samples, bone and socket transforms, loop and contact errors, estimated costs and optional fixed-camera frame strips. Results SHALL identify the time range, sampling interval, units, stage and unchecked intervals. Export SHALL bind to the selected candidate and distinguish portable animation from engine-only data.

#### Scenario: Find a sliding boot

- **WHEN** an agent supplies a planted interval and requests comparisons before and after a key adjustment
- **THEN** the result locates maximum measured drift and its time, reports sample coverage and returns comparable views when requested

#### Scenario: A preview is interrupted

- **WHEN** the caller cancels a long sampling job or an output exceeds the requested evidence limit
- **THEN** it receives the affected stage and incomplete coverage or narrower query, and no unchecked result becomes an accepted export

#### Scenario: Place a hand by target

- **WHEN** an agent proposes a two-bone reach with a grip position, bend hint, affected joints and maximum residual
- **THEN** the preview returns the achieved socket and concrete local key changes, and an unreachable target outside tolerance rejects the guarded batch

### Requirement: Native editor distribution

The installed CLI SHALL start the desktop launcher by default, forward explicit project paths and use the browser for --web or an explicit --port. It SHALL verify the platform bundle against digests shipped with its own version before executing it.

#### Scenario: Launch outside a project

- **WHEN** a user runs takten editor without a path
- **THEN** the launcher opens and can load templates from the installed CLI

#### Scenario: Open a project offline

- **WHEN** a matching verified bundle is cached and the user supplies a directory
- **THEN** the desktop shell receives the absolute directory and the installed editor service without a network request

#### Scenario: Corrupt download

- **WHEN** an archive differs from the packaged digest
- **THEN** the command reports an error and leaves the executable cache unpublished

#### Scenario: Browser automation

- **WHEN** the caller supplies --web or --port
- **THEN** the browser editor serves the given project or current directory without fetching desktop assets

### Requirement: Inspectable collision plans

CLI and MCP SHALL offer the editor's collision plan, dry run, acceptance and inspection against a named project snapshot. Reports SHALL identify source and recipe revision, selected geometry, physical fingerprint, affected uses, costs, limits and located errors. Large results SHALL have bounded pages tied to that snapshot.

#### Scenario: Unsaved source and a competing edit

- **WHEN** an attached client previews an unsaved voxel cut, another requests saved input and a third changes the placement before acceptance
- **THEN** each preview matches its chosen revision, stale acceptance and continuation report the conflict, and no partial edit reaches the project

#### Scenario: Find a bad proxy without downloading its mesh

- **WHEN** a client asks why a large compound was rejected
- **THEN** both tools return the same failing part, actual cost and applicable limit as the editor, with bounded output and a way to inspect individual parts

### Requirement: Bounded spatial route evidence

CLI and MCP SHALL expose the same revision-bound projection, path result, clearance and live agent evidence as the editor. Responses SHALL bound result size, identify continuation scope and distinguish authored map queries from the simulated step's state. Read-only requests SHALL preserve scheduler progress.

#### Scenario: Investigate an unreachable upper floor

- **WHEN** a client inspects both ends of a disconnected route and pages through the reachable portion after an edit
- **THEN** the first response distinguishes partial progress from completion and identifies both surfaces, and the next page rejects the stale revision

#### Scenario: Inspect the live queue

- **WHEN** two clients inspect a paused agent during a deferred line-of-sight test
- **THEN** both observe the same budget, last sample step and pending reason and the resumed simulation matches a run without inspection

### Requirement: Discoverable effect operations

The CLI and MCP SHALL expose the editor's supported effect declarations and semantic edits, including creation, bindings, graphs, simulation passes, routing, material inputs, renderers, profiles and baking. Discovery SHALL describe types, ranges, units, stage restrictions, capabilities, costs, source ownership and command examples. Validation SHALL produce the same located diagnostics as the editor.

#### Scenario: Create and wire an emitter

- **WHEN** an agent discovers a velocity module, creates an effect, connects the module to a renderer and inspects the result in an attached session
- **THEN** the editor sees one accepted undoable batch, the generated reference describes every supplied field and the result identifies the selected revision, new IDs and affected dependencies

#### Scenario: Fix an invalid binding

- **WHEN** an agent binds a position in screen pixels to a world-space velocity and previews the edit
- **THEN** both tools identify the same layer, module, input and incompatible quantities and the failed batch changes no source or history

### Requirement: Reproducible visual evidence

Tools SHALL accept bounded sample requests with a selected revision, target, profile, trace, seed, camera, times, layer selection and optional particle identity. Results SHALL identify resolved sources, capabilities, omissions, sample times, coverage and measured or unavailable costs. A request for rendered evidence SHALL return actual captures or an explicit failure.

#### Scenario: Compare an unsaved change

- **WHEN** an agent requests two sampled shield hits against the current session and then against saved input
- **THEN** each image and report names its own revision and execution path, the session sample matches the editor, the saved result follows disk and inspecting either produces no gameplay events

#### Scenario: Bound an inspection

- **WHEN** a request exceeds limits on samples, trace duration, readback or output bytes, or a graphics device becomes unavailable
- **THEN** the result identifies the failed limit or capability, reports any incomplete evidence explicitly and retires temporary resources without publishing a successful comparison

### Requirement: Guarded effect edits and export

Preview, conditional commit, bake and export SHALL bind the reviewed request to the source revision and transitive inputs. The tools SHALL show affected consumers, estimated work, conflicts and output paths before writes. Cancellation, concurrent writes and retries SHALL preserve a complete accepted generation and the shared edit history.

#### Scenario: Competing graph edits

- **WHEN** an agent previews a change to a reused graph, the editor changes a referenced curve and the agent applies its prior preview
- **THEN** the operation identifies the stale input and current revision, keeps the editor change and publishes no partial edits

#### Scenario: Lose a bake response

- **WHEN** a client retries the same successful export with the same operation key and then uses that key with a different frame rate within the deduplication window
- **THEN** the identical retry returns the original receipt, the altered request conflicts and exactly one output set and one accepted publication exist

### Requirement: Domain-aware scene commands and generated references

CLI and MCP SHALL share the editor's domain, instance, stable part, component and field addressing for inspection, preflight and edits. Generated references SHALL distinguish simulation layouts and presentation parts. Runtime lookup SHALL distinguish missing, wrong-layout, expired-visit and destroyed sources from live identities.

#### Scenario: Edit the same field through different clients

- **WHEN** a client previews a nested visual override and the other applies it, reverts it, extracts a prefab and undoes the extraction on the same revision sequence
- **THEN** both clients resolve the same source and consequences, canonical bytes return on undo and a forbidden cross-domain edit creates no history entry

#### Scenario: Look up a typed part after re-entry

- **WHEN** generated code requests a visual-only ID as a game part or uses a saved layout lookup against another layout, an expired visit or a destroyed part
- **THEN** type checking rejects the wrong domain, optional runtime lookup returns absence and required lookup identifies the layout, instance and part

### Requirement: Allocating component reads in hot paths

Developer checks SHALL locate allocating `World.get` snapshot reads on simulation system, frame callback and repeated loop paths, including reads reached through helpers. CLI and MCP SHALL report the same source location and a suitable nonallocating alternative. Intentional snapshots retained by inspection tools SHALL remain valid.

#### Scenario: Compare a hot read with a retained inspection snapshot

- **WHEN** a project check encounters a system reading a field through a helper that calls `World.get`, a frame loop using the same pattern and a tool retaining a snapshot for later comparison
- **THEN** both clients identify the hot reads and suggest field or cursor access, and the inspection snapshot receives no hot-path diagnostic
- **AND** replacing the hot reads with `getField` removes those diagnostics

### Requirement: Read local recordings according to their format

Local verification and inspection SHALL accept complete raw recordings according to their encoding. Project-scoped inspection SHALL enforce its advertised access and input limits. Each inspection query SHALL respect the work and result limits of its host.

#### Scenario: Check and inspect a long local recording

- **WHEN** a valid raw JSON recording larger than 16 MiB is present in the project's recordings directory
- **THEN** local `check` and `replay` verify its full history and `replay-inspect` reports its retained range

#### Scenario: Open the same file through project-scoped inspection

- **WHEN** an MCP client requests a project recording that exceeds the advertised input size
- **THEN** the tool rejects the read before loading the recording or returning a replay handle

### Requirement: Reproducible movie export

`takten movie` and the editor SHALL render a spatial timeline from one project revision. The command SHALL accept the project, sequence file, destination, seed, size, frame rate, source and required revision. Machine-readable results SHALL identify launch, frame and sample counts, cadence, checked output path and revision. The editor SHALL export the accepted revision and report progress and cancellation through its authenticated session.

#### Scenario: Unsaved cut

- **WHEN** an author changes a camera cut and a sound in the editor and requests an export of that revision
- **THEN** session export reflects both changes, explicit disk export reflects the saved version, and a stale required revision fails before rendering

#### Scenario: Inspect a finished movie

- **WHEN** a movie is published
- **THEN** its MP4 contains constant-rate H.264 video with the requested dimensions, BT.709 color and a 48 kHz stereo AAC track, and verified frame timestamps and audio duration agree with the export receipt

### Requirement: Bounded, cancellable movie publication

Export SHALL bound work and reject invalid media settings, missing codecs, invalid sequence assets and existing destinations with actionable diagnostics. It SHALL keep unfinished media private, release the play session, encoder and temporary data on every exit, and publish a complete verified movie atomically. The editor SHALL constrain publication to its project export area.

#### Scenario: Interrupted encode

- **WHEN** the caller cancels during capture or encoding, or verification fails
- **THEN** the job releases the renderer and child processes, removes its intermediate files and publishes no partial output

#### Scenario: Concurrent destination

- **WHEN** another writer creates the requested output before publication
- **THEN** the existing movie is preserved and the caller receives a destination conflict

### Requirement: Runnable bundled room starter

The fullstack starter SHALL use the standard room runner through its declared server entry. It SHALL provide a working typed API, ordinary rollback room setup, separate server and game compilation, a credential-free environment example and accurate instructions for direct and proxied startup.

#### Scenario: Generate and start a clean project

- **WHEN** an author generates `fullstack-rpc` in an empty directory, runs its tests and starts its server directly with valid configuration
- **THEN** the client and server type-check in their respective environments, the bound address answers ping and profile operations, and either supported stop signal produces a clean exit
- **AND** the client bundles exclude server code, credential material and process-only imports

#### Scenario: Diagnose missing direct-start configuration

- **WHEN** the author starts directly with a missing, empty or placeholder ticket secret
- **THEN** the process exits unsuccessfully before announcing an address and the diagnostic names the setting without disclosing its value

### Requirement: Verified room backend readiness handoff

The development backend SHALL report one validated loopback origin with its actual port through `takten:server-ready` IPC after successful preparation. The supervisor SHALL accept only the current child's handoff and expose a bounded, stage-specific failure on timeout, invalid startup or early exit. Machine-readable channels SHALL exclude child logs and credentials.

#### Scenario: Start the backend on an ephemeral port

- **WHEN** `takten dev` starts a prepared room project with port zero for its child and the child prints another URL while starting
- **THEN** the proxy uses the single current IPC origin and forwards the configured API and room upgrade prefixes to that listener

#### Scenario: Replace a failed startup

- **WHEN** a child exits early or reports a stale or non-loopback address and the developer restarts with a valid entry
- **THEN** the failed launch exposes no stale route, the reported error identifies the entry and stage, and the replacement owns the only usable route

### Requirement: Explicit room container build selection

The CLI SHALL expose `takten build --target server --room-container` and MCP SHALL expose `build_room_container` for the current project. Both SHALL use the saved release revision, output ownership checks and the same server export operation. The command help and machine schemas SHALL state the supported target and incompatible options.

#### Scenario: Select an export through either tool

- **WHEN** an authorized developer requests the same saved revision through CLI and MCP while the editor holds newer unsaved changes
- **THEN** both return the saved revision and matching server and context identities, the editor's changes stay private and the managed output contains all documented files
- **AND** CLI output selection respects the existing destination ownership checks

#### Scenario: Refuse an invalid selection

- **WHEN** a caller combines the export with AOT, selects any other target, supplies an unavailable saved revision, requests session inputs or lacks a configured bundled entry
- **THEN** the tool reports the offending option, revision or entry, returns failure and leaves the previous publication intact

#### Scenario: Build without opting in

- **WHEN** an author runs an ordinary server build and then requests the existing standalone executable build
- **THEN** the first produces the standard JavaScript server and manifest, the second names its platform executable and neither emits container templates

### Requirement: Bounded room export evidence

CLI and MCP SHALL return a bounded export receipt identifying the saved revision, target, build ID, script, context, runtime and release totals, template paths, pinned image and migration count. Failures SHALL identify the broken dependency or setting. The export SHALL publish files only and distinguish image qualification from generation.

#### Scenario: Inspect a successful export without a container service

- **WHEN** the project exports a valid context on a machine without a running Docker service
- **THEN** the command succeeds, human and machine output identify the context and report export only, and no image build, registry push or deployment is initiated

#### Scenario: Diagnose a missing dependency

- **WHEN** a required solver binding has no matching file in the release
- **THEN** CLI JSON and MCP report the same failed target and dependency, return no success receipt and expose no runtime credential values

### Requirement: Paired local room launch through development tools

`takten dev --room-peers 2` and MCP `room_dev_start` SHALL select two Web peers, one real bundled backend and one loopback development URL for a single project revision. The tools SHALL validate the request before launch, respect service permissions and expose the same launch and readiness evidence.

#### Scenario: Start a pair on a selected revision

- **WHEN** an authorized developer starts a two-player project through either entry and opens the returned URL
- **THEN** both views use the selected project, launch intent and revision, one backend serves the configured HTTP and WS prefixes and both clients reach the same playable room
- **AND** a pinned preview continues using its selected inputs after a later project edit

#### Scenario: Reject an incompatible request

- **WHEN** the caller chooses a count other than two, a non-loopback address, a missing server entry, `--no-server`, an unavailable revision or an unauthorized service start
- **THEN** the tool identifies the offending argument or project field, reports failure and leaves no new listener, child or peer
- **AND** omitting the option retains the ordinary development launch

### Requirement: Bounded local room handles and status

MCP SHALL expose `room_dev_status` and `room_dev_close` for project-scoped handles. Status SHALL report the selected revision, current generation, peer labels, observed phase, assigned seat, room and protocol as available. Ownership, cancellation, concurrency and idle limits SHALL apply through completion.

#### Scenario: Inspect from the controlling session and an observer

- **WHEN** the controller and an authorized observer read the same active pair, then the observer attempts closure or a foreign project presents the handle
- **THEN** both authorized reads agree on the current pair, observer closure is denied and the foreign handle reveals no peer details

#### Scenario: End an in-flight launch

- **WHEN** an authorized close, idle expiry, cancellation or tool shutdown races a pending login or WebSocket upgrade
- **THEN** both views, routes, credentials, pending work, child process and owned ports are released and the expired handle cannot revive them

### Requirement: Paired room restart isolation

A backend or engine restart SHALL invalidate the prior pair's routes, bridges and pending work before exposing a replacement. The development address SHALL remain reusable. Only the current generation may report readiness or accept an upgrade.

#### Scenario: Replace the backend during a handshake

- **WHEN** the developer triggers a restart after A connects and B's upgrade completes late
- **THEN** the old route and ticket cannot attach to the replacement, the stale callback cannot alter its status, and one current backend serves the new pair at the advertised development address

#### Scenario: Recover from a failed replacement

- **WHEN** the replacement cannot start and a later explicit launch succeeds
- **THEN** the failure is visible with no false ready peers or orphan process and the corrected launch can bind the same port

### Requirement: Production-ready 2D learning projects

A fresh action starter SHALL pass project checks without allocating-read warnings and support seeded rollback and all three game builds. The example catalog SHALL offer three independent playable 2D projects with redistributable assets, source-linked tutorials and a reproducible way to change a mechanic.

#### Scenario: Create a fresh starter

- **WHEN** a user creates the action project, checks it, builds Web, WeChat and Douyin and runs 600 steps with seed 42 and rollback depth eight
- **THEN** the checks report zero hot-read warnings and the corrected and uninterrupted final hashes match

#### Scenario: Follow each tutorial

- **WHEN** a user opens each project from the catalog and changes an ability, platform route or construction cost through the documented source
- **THEN** the game visibly reflects the edit, the project checks pass and an original copy reproduces the documented outcome

### Requirement: Evidence for an agent-authored 2D room

An agent SHALL be able to create and revise a playable room through the same guarded operations as the editor, exercise it through real game input and produce revision-bound evidence for each declared objective.

#### Scenario: Build and play a platform room

- **WHEN** a request specifies three enemies, a moving platform, a double jump and reachability of every marked platform from spawn
- **THEN** the saved room and game rules meet those counts, each claimed landing has a replayable input trace and stable contact, and actual captures identify the target, camera, step and revision

#### Scenario: Repair a missed jump

- **WHEN** a measured landing falls short and the agent previews a correction while another author moves the target
- **THEN** the stale write fails, refreshed edits preserve unrelated work and the rerun includes the original miss, accepted changes, new landing and all previously passing objectives

### Requirement: Bounded verdicts for gameplay searches

Search SHALL distinguish a witnessed success, a reproducible failed attempt, incomplete exploration and proven impossibility within a declared model. A repeatable task suite SHALL record completion rate, invalid successes, work consumed and failure reasons over all attempts.

#### Scenario: Exhaust a search budget

- **WHEN** the planner runs out of steps before trying a later lift phase or receives no rendered evidence for a required checkpoint
- **THEN** the verdict is incomplete, names the missing evidence and counts the task in the denominator

#### Scenario: Compare routes from the same source

- **WHEN** CLI and MCP replay a successful run, an exhaustively checked finite impossible case and a tampered landing claim
- **THEN** both accept only witnessed successes, retain the bounded proof for the impossible case and reject the false claim at its first contradiction

### Requirement: Comparable target audit results

The CLI and MCP check operations SHALL use the same selected revision, target-specific inventory, stable issue codes, severity, location and measured limits as build. Summary results SHALL identify incomplete targets and expose a bounded route to file-level evidence. A failed target SHALL make the check fail without masking other targets' results.

#### Scenario: Diagnose a failing mini-game alongside a successful Web build

- **WHEN** one request checks a revision with an unknown preload, duplicate WASM or one-byte host overage on one target and a valid Web output
- **THEN** both clients identify the failed target, affected declaration or files and remedy, preserve the Web result and report any unavailable sizes explicitly
- **AND** a Web result alone cannot qualify the other targets

#### Scenario: Inspect a long inventory

- **WHEN** a caller follows the largest contributors through successive result pages while another client edits the project
- **THEN** every page either belongs to the same target and pinned revision or requests a fresh audit, and the complete inventory reconciles with the corresponding build

#### Scenario: Locate a large script and a shared download

- **WHEN** CLI and MCP check the same revision with an over-limit local script and two groups referencing one remote file
- **THEN** both expose the same ranked module evidence, measurement stage, distinct remote total and file owners through the bounded audit results
- **AND** the failed local budget remains visible even when the remote transfer is larger

### Requirement: Guarded directional bake requests

The CLI, MCP and editor SHALL resolve one selected disk or live revision for the subject, attachments, actions and bake settings. They SHALL agree on frame identity and output. A caller SHALL be able to inspect a single frame, request bounded ranges and publish a reviewed set. Results SHALL identify coverage, incomplete work, cost and a regeneration route.

#### Scenario: Inspect and then publish across clients

- **WHEN** a caller previews a direction in a live session and another client exports the same candidate
- **THEN** that frame has the same logical bounds, timing and pixel digest in the export
- **AND** changing an attachment or source after preview rejects the stale export with the affected input

#### Scenario: Cancel or exceed a resource limit

- **WHEN** a batch is interrupted or would exceed its configured work or output budget
- **THEN** the response identifies the stage and unchecked range, releases its temporary resources and keeps the last accepted set available

### Requirement: Contact drift evidence

Each confirmed interval SHALL report coverage, support-relative travel in the ground plane, height, projected displacement before rounding, and peak magnitude with its sample time. A suggestion SHALL separate steady travel error from an isolated departure and preserve the raw measurements. Ambiguous evidence SHALL identify why a suggestion was withheld.

#### Scenario: Isolate a transient pose error

- **WHEN** one sample moves forward and returns during an otherwise stationary ten-sample plant
- **THEN** the report locates the anomalous sample and preserves the correct travel per cycle
- **AND** the measured peak remains visible after estimating the trend

#### Scenario: Distinguish travel from a viewing angle

- **WHEN** a planted foot drifts along the camera axis or is temporarily occluded
- **THEN** the support-plane report retains the measured travel even if its projected displacement vanishes or visible pixels are unavailable

#### Scenario: Insufficient evidence

- **WHEN** a plant contains only two observations or a collision interrupts steady travel
- **THEN** the caller receives measured samples, the affected interval and the reason a stride suggestion is unavailable

### Requirement: Review a collision set from tools

CLI and MCP SHALL expose the same combined preview, individual diagnostics and all-or-nothing acceptance as the editor. Acceptance SHALL apply only the reviewed candidate and project revision. Existing single-recipe requests SHALL use the same placement rules.

#### Scenario: A source changes after review

- **WHEN** a tool previews two recipes and a referenced proxy changes on disk before acceptance
- **THEN** acceptance identifies the stale input and neither placement is written
- **AND** a fresh preview and acceptance from the same source selection produce the reviewed colliders in the built scene

#### Scenario: Inspect the same pending changes from two clients

- **WHEN** CLI and MCP review a set containing an unsaved voxel change against the same session revision
- **THEN** both show matching costs, affected placements and candidate identity, with geometry available through the existing bounded inspection operation

### Requirement: Discoverable canvas game UI

New game projects SHALL guide coding agents to build player-facing interfaces on the game canvas with Takten TSX. The project reference SHALL give new and existing games an executable example covering mounting, reactive content, controls, input routing and verification.

#### Scenario: Start a game in the CLI or launcher

- **WHEN** an author creates a blank, action or full-stack game
- **THEN** the root `AGENTS.md` identifies the game entry, the UI packages and the route to a working example
- **AND** the action starter has an editable TSX HUD with a control that drives an existing gameplay action.

#### Scenario: Add a menu to an existing game

- **WHEN** an author regenerates project docs and follows the game UI example from the project index
- **THEN** the example builds with the project's Takten JSX runtime and exposes interactive content through the engine UI tree
- **AND** regeneration preserves the author's source and root instructions.

### Requirement: Advisory game DOM UI diagnostics

CLI and MCP project checks SHALL report a `dom-game-ui` warning for identifiable browser-only interface construction in game client source. The warning SHALL include its source location, explain the portability issue and point to a concrete Takten alternative. This warning alone SHALL permit a successful check.

#### Scenario: Replace a browser overlay

- **WHEN** a game mounts a DOM renderer or creates and attaches an HTML button or panel in client code
- **THEN** CLI and MCP checks identify the originating source and suggest the canvas UI route
- **AND** replacing the overlay with a Takten TSX component clears that warning.

#### Scenario: Keep browser integrations distinct

- **WHEN** a project uses a hosting canvas, browser measurements, text input bridges, unrelated local APIs, tests, server modules or a separate admin web app
- **THEN** those uses alone produce no game DOM UI warnings.
