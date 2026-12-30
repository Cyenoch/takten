# Spec Delta

## ADDED Requirements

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
