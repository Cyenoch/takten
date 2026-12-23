## Context

The desktop shell currently imports a source path baked into the service stub. CLI and editor have independent npm versions.

## Goals / Non-Goals

Support installed CLI and checkout launches. Keep installer signing policy and project trust decisions in the existing desktop toolchain.

## Decisions

Use the CLI release tag and content-addressed GitHub assets. Ship hashes in the npm CLI. Use Bun.Archive after verification and reuse the toolchain's directory digest and launch logic. Electron-specific download caching would still require our tree verification and launch protocol. The CLI supplies its installed template and service entries. An explicit port selects web for existing automation.

## Risks / Trade-offs

Verify the staged tree before atomic rename and verify cached files on reuse. A failed platform build blocks publication of a CLI referencing it. Each platform requires native testing. Retain the browser command for recovery.
