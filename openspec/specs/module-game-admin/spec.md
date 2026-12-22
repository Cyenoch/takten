# Game Admin Console

## Purpose

Give support teams a usable player workspace and give developers the freedom to customize its source or replace the entire UI while retaining the same management operations.

## Requirements

### Requirement: Project-owned console source

Takten SHALL provide one editable React console with Bun development and production build scripts. Developers SHALL be able to change its pages using ordinary project source, or replace the console using the exported API package. Public compatibility covers the package interface and HTTP contract. The project owns its routes, components, styles and query definitions.

#### Scenario: Develop and deploy with Bun

- **WHEN** a developer starts the template with Bun, changes a player component and builds the production application
- **THEN** the development page updates without a manual rebuild and the static production assets work on a fresh page load with the same public API
- **AND** the production output excludes the development server and its reload client

#### Scenario: Extend the supplied player page

- **WHEN** a developer adds a game-specific profile field to the contract and server, renders it in the copied player page and rebuilds
- **THEN** the page shows the field through the same public client used for built-in fields
- **AND** exporting the API and upgrading the CLI preserve the local page edit

#### Scenario: Replace the console independently

- **WHEN** a team removes the copied web application and uses the exported package from a separate TypeScript project
- **THEN** the team can build its application, authenticate through the host, read a player and use the same authorized operations without installing a console package or loading any template files

### Requirement: Shared controls with independent business workflows

The official console SHALL expose project-owned React controls built on Base UI. Feature views and routes SHALL consume those controls through local interfaces. Shared controls SHALL own accessible interaction and presentation, while features own validation decisions, authorization state and submissions. Developers SHALL be able to reuse a control without a connected game, router, query client or form provider.

#### Scenario: Customize one control across support workflows

- **WHEN** a developer changes the shared text field's focus style and adds a custom field using its local interface
- **THEN** player lookup, ticket entry and the custom field share the new treatment without changes to the original workflows
- **AND** the control displays an externally supplied error associated with its input when rendered in isolation

#### Scenario: Dismiss a compensation review safely

- **WHEN** an operator opens the review with the keyboard and presses Escape or activates Cancel
- **THEN** the dialog initially focuses Cancel, announces the review title and returns focus to the invoking control on dismissal
- **AND** no credit request is sent and the editable draft remains available in the same player context

### Requirement: Session-scoped player workspace

The console SHALL display the authenticated operator and deployment target, support exact lookup by player ID, and present only the data and operations allowed for the current session and project. It SHALL preserve player IDs as strings and keep lookup, authorized wallet history, compensation and its result together on the player page.

#### Scenario: Open a player with an authoritative wallet

- **WHEN** an authorized operator searches for `9007199254740993` and opens the result
- **THEN** the page identifies the exact player and target, shows the wallet balance and a bounded page of recent entries and offers the permitted credit action
- **AND** reloading the player URL restores the selection after session verification

#### Scenario: Distinguish missing data from restricted access

- **WHEN** an operator opens an unknown player, a known player without entries and a player whose wallet the operator cannot read
- **THEN** the UI distinguishes a missing player, an empty history and unavailable wallet access without inventing a zero balance or showing a forbidden action

#### Scenario: Use a game that only supplies player data

- **WHEN** an operator opens a player in a project that supplies profiles and save metadata only
- **THEN** the page shows the permitted fields and metadata without requesting balances, presenting a credit action or exposing save contents

#### Scenario: Navigate while a request is pending

- **WHEN** a lookup for player A completes after the operator has selected player B
- **THEN** only B's data and actions appear on B's page and any draft or confirmation for A is discarded
- **AND** browser back and forward navigation restore the correct player selection

#### Scenario: Switch operator or lose permission

- **WHEN** a session expires, the host changes the operator or target, or the server reports a loss of authorization
- **THEN** protected data, drafts and pending confirmations from the previous context disappear, including on history navigation
- **AND** late responses cannot repopulate the current view and resuming access requires fresh authorization

### Requirement: Deliberate ticketed compensation

The console SHALL require a support ticket, permitted currency, positive whole-unit amount and reason. It SHALL show the operator the exact target, player and proposed change before explicit confirmation. A submitted credit SHALL use the reviewed values and update the wallet and history from authoritative results.

#### Scenario: Review and submit one credit

- **WHEN** a permitted operator reviews a ticket and confirms a credit
- **THEN** the page prevents duplicate submission while the request is pending, shows the resulting transaction reference and refreshes affected data
- **AND** a subsequent history refresh failure leaves the confirmed receipt visible with a separate refresh action

#### Scenario: Invalidate a stale confirmation

- **WHEN** the operator changes the player, target, ticket, currency, amount or reason after reviewing
- **THEN** the prior confirmation can no longer submit and the changed intent needs a new review

#### Scenario: Correct invalid input

- **WHEN** an amount has a fractional part, exceeds the allowed range or the reason is blank
- **THEN** the form identifies the affected field, preserves the other inputs and blocks submission without moving surrounding controls

### Requirement: Recover an uncertain write

An interrupted, timed-out or undecodable credit response SHALL leave the result explicitly unconfirmed until the operator can verify the ticket. The console SHALL offer read-only recovery by ticket after a reload and SHALL require an explicit decision before any further write.

#### Scenario: Lose the response after commit

- **WHEN** a credit commits, the response is lost and the operator reopens the player page and enters the same ticket
- **THEN** the console retrieves the recorded result and refreshes the balance without posting again

#### Scenario: Look up a ticket before the original request finishes

- **WHEN** a receipt lookup returns no committed record while a submission may still be in progress
- **THEN** the console offers another lookup, keeps the outcome uncertain and never generates a new ticket or resubmits on reconnect
- **AND** an explicit repeat for the original intent uses the same ticket

#### Scenario: Handle a different use of the ticket

- **WHEN** the server reports that the ticket already belongs to a different intent
- **THEN** the page identifies the conflict, offers the permitted receipt lookup and does not replace the submitted request with a fresh one

### Requirement: Usable support workflow

The official console SHALL support keyboard-only lookup, review, cancellation, submission and receipt recovery. It SHALL keep focused controls and context stable while fetching, displaying errors and refreshing. Accessible status feedback SHALL distinguish a confirmed credit from a pending or unknown outcome.

#### Scenario: Complete the workflow with a keyboard

- **WHEN** a support agent navigates the workflow with a keyboard, dismisses a confirmation and retries after a validation error
- **THEN** focus returns to the invoking control or the relevant invalid field, the agent can reach the receipt and no surrounding content shifts on hover or feedback
- **AND** long IDs, large balances and reasons remain readable at narrow and desktop widths without overlapping actions

### Requirement: Compact navigation and role editing

The console SHALL provide sidebar navigation on desktop and an accessible compact menu on narrow screens. It SHALL show transaction activity and balance changes, make full identifiers available on demand and show ticket reasons and operators only with audit access. Operators with role management access SHALL be able to inspect the code-defined permissions, distinguish built-in roles from custom ones and create and edit custom roles.

#### Scenario: Review a player's activity

- **WHEN** an operator opens a player with wallet and audit access
- **THEN** recent entries and ticket details appear on the overview and each history supports a separate paged view
- **AND** on a narrow screen the operator can access the same information without horizontal page scrolling

#### Scenario: Manage a custom role

- **WHEN** an administrator selects permissions, saves a new role and edits it after a reload
- **THEN** the list reflects the committed permissions and built-in roles have no edit action
- **AND** the operator sees a conflicting edit and can reload the current revision

#### Scenario: Operate without management access

- **WHEN** a viewer opens a link to role management
- **THEN** the console withholds the editor and role data
