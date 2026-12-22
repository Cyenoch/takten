# Tasks

## 1. Registry and migration

- [x] 1.1 Compose metadata per field and property in `@takten/scene` and preserve all sources during discovery. Test the 1–50 range plus px/s, localized titles, both registration orders and conflicting bounds.
- [x] 1.2 Define field roles, debug permissions and display hints independently. Verify hidden editable fields and explicit state exclusions, and compare Arena bytes and state hashes before and after metadata-only changes.
- [x] 1.3 Audit existing state hints against presets, templates, scenes, overrides and system reads. Document the role rules, add necessary versioned migrations and test an old component, a sparse override and an unmigrated default.

## 2. Enforce permitted operations

- [x] 2.1 Validate roles before default elision in scene and prefab ingestion and compilation. Assert precise errors for direct files, nested overrides, presets and document replacement.
- [x] 2.2 Use the registry policy in create, add, set, paste, batch and promotion paths. Verify a `Lamp.lit` write rejects the entire transaction and preserves disk, view and undo depth.
- [x] 2.3 Apply the policy to the Inspector, live editing and imported edits. Test debug-only overrides, disallowed promotion, valid independent position promotion and coupled list/count edits.

## 3. Publish and check the contract

- [x] 3.1 Generate writable types, schemas, field detail and references from the normalized registry. Compare the live catalog, MCP output and CLI preview against the same read-only and authored fields.
- [x] 3.2 Change only a permission, refresh the project and verify stale-type detection and updated catalog output. Run shipped example checks and regenerate documentation with `bun run docs:check` passing.
