# Spec Delta

## ADDED Requirements

### Requirement: Compiled public region origins

Region-enabled builds SHALL derive each target's public API origin, approved room origins and route prefixes from the selected project revision. Tools SHALL normalize trusted addresses and reject ambiguous or unsafe entries. Production clients SHALL accept only complete addresses matching the compiled set. Only isolated loopback development and tests may use plaintext origins.

#### Scenario: Build clients without a runtime URL parser

- **WHEN** Web, WeChat and Douyin select the same region with one HTTPS API origin and two WSS origins, including a nondefault port
- **THEN** all three agree on canonical addresses and can validate the exact encoded room path even when the mini-game runtime lacks a URL parser
- **AND** a lookalike domain, extra path, query, fragment, user information or alternate port fails before sending credentials

#### Scenario: Reject a bad public declaration

- **WHEN** a candidate contains a duplicate region, ambiguous host, malformed port, wildcard, plaintext production origin or empty WSS list
- **THEN** CLI and MCP checks name the revision, target, region, file and field and the previous complete release remains available

#### Scenario: Qualify mini-game domains independently

- **WHEN** a mini-game target has HTTPS registration evidence alone
- **THEN** the report identifies missing WSS evidence for that target and cannot claim an approved socket path from a successful Web build or another host

### Requirement: Separate regional public and secret configuration

Only approved public fields SHALL reach the client manifest. The server SHALL check deployed origins against the compiled region and validate separate redacted signing configuration before serving. Configuration diagnostics SHALL identify the missing or invalid field and omit its sensitive value.

#### Scenario: Build and start with separate configuration

- **WHEN** a project builds with server credentials available and starts with a mismatched regional room origin, a missing key ID, identical signing keys, a short or placeholder secret or a partial provider pair
- **THEN** startup fails at the named setting before admission, and bundles, generated references, diagnostics and logs contain no credential values

#### Scenario: Use a local starter and a production game

- **WHEN** the starter uses its same-origin Web proxy and an explicit headless test origin, then a regional client is built for release
- **THEN** local requests reach the intended loopback service and the release contains only selected public endpoints with no dev override or server imports
