# Spec Delta

## ADDED Requirements

### Requirement: Runtime-portable server core without transitive Bun imports

`@takten/server` SHALL keep its portable HTTP helpers, token/ticket signing, RPC protocol, stream lease tracking, room state machine, and `ServerWsTransport` free of runtime imports from `bun`, `bun:*`, or `@effect/platform-bun`. Portable hashing and HMAC operations SHALL use standard Web Crypto (`crypto.subtle` / `crypto.getRandomValues`) while Bun-specific adapters stay confined to Bun entrypoints.

#### Scenario: Import portable server modules and `@takten/server/cloudflare` without Bun runtime APIs

- **GIVEN** a Worker bundle targeting `workerd` that imports `@takten/server/cloudflare`, Effect `HttpApi` helpers, ticket verification, RPC server handling, and `ServerWsTransport`
- **WHEN** the bundle is built with `bun`, `bun:*`, and `@effect/platform-bun` forbidden
- **THEN** bundling succeeds with zero Bun runtime imports in the output graph
- **AND** HMAC ticket verification, access-token verification, and RPC stream lease revocation produce identical results on Bun and `workerd`
