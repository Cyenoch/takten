# Tasks

## 1. Session selection and writes

- [x] 1.1 Expose an authenticated project revision for session and disk reads. Verify undo, redo, external reconciliation, changed code and owner replacement invalidate previous conditional writes.
- [x] 1.2 Route preflight through the same command authority and expected-revision check as commit. Test concurrent prefab edits, a mixed exclusive move and a rejected batch with no new undo entry.
- [x] 1.3 Preserve existing idempotency semantics inside the serialized edit path. Simulate a lost reply, repeat with the same base and key, then submit a different payload and verify one edit and one conflict.
- [x] 1.4 Extend the existing save plan with reviewed file scope and contributor detail. Exercise two dirty files, a shared file, a partial reference update, an external conflict and a failed write. Verify unrelated edits and history survive reconnect.

## 2. Capture coherent build inputs

- [x] 2.1 Freeze accepted documents, managed source buffers, assets and generated inputs, reporting conflicts by path. Test an unavailable dirty buffer and a changed dependency during capture.
- [x] 2.2 Connect the source view to builds, previews, checks, captures and scoped play handles. Edit a prefab, table and imported module mid-run and verify existing handles retain their original outcome while new runs reflect new inputs.
- [x] 2.3 Scope private outputs and lazy reads to each operation. Cancel a build and close a run, then verify owned resources are released and project files and generated outputs retain their original bytes.

## 3. Exercise public tool behavior

- [x] 3.1 Update CLI, MCP and Editor selectors, result schemas, save descriptions and generated help. Check explicit disk, authenticated session, absent session and frozen release cases against the published contracts.
- [x] 3.2 Drive a real session and MCP client through the stationary X=0 to unsaved X=128 edit. Compare spatial query, check, screenshot and five-step run revision, then save and reproduce matching hashes from disk.
