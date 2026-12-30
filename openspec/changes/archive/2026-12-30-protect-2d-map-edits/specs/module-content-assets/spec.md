# Spec Delta

## ADDED Requirements

### Requirement: Loss review for derived map revisions

Every regeneration route SHALL check the last accepted generation against current files, preview destructive changes and publish one complete accepted revision including overrides, metadata, sidecars and references.

#### Scenario: Protect an older project

- **WHEN** a previously generated map has unexplained local differences or lacks provenance and differs from a clean rebuild
- **THEN** automatic generation preserves the existing bytes, explains the uncertainty and offers adoption as local work or reviewed replacement

#### Scenario: Interrupt or race a rebuild

- **WHEN** another writer updates a dependency after preview or publication is interrupted between files
- **THEN** a stale apply fails before publication and recovery exposes either the prior complete revision or the accepted complete successor, with a retry producing one result
