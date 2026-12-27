# Proposal

## Why

A 32-player map spends about 0.77 ms of each 6 ms physics step reversing an opaque solver payload for local history. Large terrain can still move across hundreds of history pages as contacts change size.

## What Changes

- Pack the complete solver payload in end-aligned 32-bit words so unchanged terrain pages remain shareable during sensor crossings.
- Keep capture synchronous and preserve the byte limit, integrity check, step timings and restore transaction.
- **BREAKING** Advance the Physics3D image to v6. Regenerate saves, recordings and checkpoints with a matching build.

## Capabilities

### Modified Capabilities

- `system-physics3d` gains an observable sharing requirement for large static terrain under changing contacts.

## Impact

The Rapier 3D backend owns the layout and its version. All hosts use the same encoding. Game APIs, the native module and the ECS snapshot interface retain their existing contracts.
