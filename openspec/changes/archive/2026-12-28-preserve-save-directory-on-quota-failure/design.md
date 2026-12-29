# Save directory capacity and recovery

## Context

The mirrored directory is the commit record. Empty slot entries let profile deletion find chunks after a crash on stores with only get, set and remove. They also consume both directory copies before a batch can commit.

## Goals and scope

Recover writable space while keeping the current on-disk format, slot revisions and mirrored commit boundary. Keep host I/O inside Effect, outside simulation. Native filename mapping and cross-process locking remain host concerns.

## Decisions

- `@takten/platform` exposes optional key listing and known per-value byte ceilings. Web can snapshot `Storage.length` and `key(i)`. WeChat and Douyin already use `getStorageInfo().keys` for missing values. The sandbox and headless implementations own maps. A host can still reject a write below a declared ceiling.
- `@takten/save` prepares the signed, compressed chunks and sealed directory once per attempt. A trial write could occupy recovery space or replace a valid backup. The host decides any undeclared limit at the real write.
- Where enumeration is available, new slots need no reservations. Only profile deletion lists keys, matching the encoded profile and payload path. On other stores, preserve the existing pre-registration protocol. Reclaim only exact empty entries whose chunks remain discoverable or whose first chunk is absent. Retain occupied and inaccessible names on opaque storage.
- Check competing writes at publication boundaries. A failed attempt never restores a previous directory over a later commit. The first successful directory publication commits the batch even if the mirror fails.

## Risks and trade-offs

- Holding prepared chunks until publication increases temporary memory for large batches. It avoids writing thousands of chunks for a known oversized directory.
- Separate storage handles can race without a shared lock. Revision checks detect intervening commits. Only the host can serialize truly simultaneous writes.
- Enumeration order varies by host. Profile deletion selects canonical chunk paths from the snapshot and removes higher chunk numbers first. Any interrupted payload still starts at chunk zero and has no gaps, so a shorter replacement can find and clear its old tail.

## Migration

Old profiles keep their existing directory format. Reclaim unused names on a subsequent write and preserve occupied slots for explicit recovery or profile deletion.
