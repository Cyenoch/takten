## ADDED Requirements

### Requirement: Installable project admin API

The admin export SHALL produce a versioned package archive containing browser ESM, matching TypeScript declarations, declared installable dependencies and an OpenAPI 3.1 document from the same project contract. Consumers SHALL be able to install it outside the game workspace and use only public package exports with an ordinary browser build.

#### Scenario: Verify a clean external consumer

- **WHEN** a project installs the archive in a clean directory with no access to the game's source tree, generated paths or workspace dependencies
- **THEN** a strict TypeScript check and browser build succeed, and the consumer can use the public client without a game host, React, Base UI, TanStack or a caller-managed Effect runtime
- **AND** the package manifest and declarations resolve without local links, source aliases, absolute paths or unpublished workspace versions
- **AND** the API package's dependency graph, public types and JavaScript contain no references to the console controls, their styles or Base UI

#### Scenario: Propagate a custom contract change

- **WHEN** a game adds a protected group, changes a required request field, removes an optional wallet group and exports a new package version
- **THEN** the client, declarations and OpenAPI paths, parameters, successes and declared errors describe the same revised contract
- **AND** a stale caller fails type checking against the new declarations while a corrected caller reaches the running handler
- **AND** removed operations and unrelated game endpoints are absent from the package

#### Scenario: Reject an invalid export before executing service code

- **WHEN** the contract reaches a server-only dependency through a shared module
- **THEN** the export reports the offending import chain before evaluating the server module or replacing a previous archive

### Requirement: Independent console and game builds

Admin source SHALL have its own browser compiler settings and output directory. The game build SHALL exclude admin-only modules and assets. Web client artifacts SHALL exclude server handlers, database drivers, credentials and demo authority. The project API package SHALL expose only the selected public contract and client surface.

#### Scenario: Check the shipping graphs

- **WHEN** an opted-in project builds the console, the exported API client, the production server and its Web, WeChat and Douyin game clients
- **THEN** the console renders through its own JSX pipeline and the game clients contain no admin UI, admin client, operator endpoints or admin-only dependencies
- **AND** web and API artifacts contain no server code, demo credentials, private environment values or raw game assets
- **AND** the production server can mount its selected endpoints independently of the generated web files

#### Scenario: Preserve the ordinary game workflow

- **WHEN** a copied console has an unfinished page or its web dependencies are absent
- **THEN** ordinary game type generation, checks and client builds still work, while the console's own check reports its errors

#### Scenario: Prevent an accidental client import

- **WHEN** a game client entry reaches a project admin module through an intermediate import
- **THEN** the shipping build fails with a diagnostic identifying the importing source and admin dependency
