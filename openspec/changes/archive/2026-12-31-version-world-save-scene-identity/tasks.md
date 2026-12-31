# Tasks

## 1. Release boundary

- [x] 1.1 Collect published v2 scene and scene-free fixtures. Demonstrate byte-identical renamed parts and the previous reader's handling of extra fields, a new image version and a new save kind.
- [x] 1.2 Coordinate the next World image version with embedding save kinds. Document the migration and rollback procedure and verify that an earlier build preserves newer records.

## 2. Scene identities

- [x] 2.1 Resolve simulation revisions for direct layouts, typed definitions, compiled layouts and code-only targets. Test part, value, reference and parent changes and equivalent visual variants.
- [x] 2.2 Collect active, recorded and persistent targets in stable order. Test deferred packages, reordered provision, conflicting replacements and capture after restoring an earlier visit.

## 3. World saves

- [x] 3.1 Wire the scene runtime contract into the versioned World save schema. Verify released scene-free saves, unverified scene images and missing or partially repaired metadata through the public save APIs.
- [x] 3.2 Check revisions before installing the image. Verify a rejected restore preserves bytes, restore count, pending work, scene scopes and the original record. Retry with matching deferred content.
- [x] 3.3 Compare 120 step hashes through transitions in headless and presented Apps. Check rollback bytes, bundle dependencies, capture cost and strict OpenSpec validation.
