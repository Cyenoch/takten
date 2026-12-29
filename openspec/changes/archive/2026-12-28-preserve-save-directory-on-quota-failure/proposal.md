# Keep profiles writable after a rejected save

## Why

A batch can fill both directory copies with empty slot names before the host rejects its payloads or final directory. Players then lose the ability to save progress even when a smaller update fits.

## What Changes

- Let platform storage report known per-value limits and list keys where the host supports it.
- Check the actual encoded save against declared limits before writing. Keep interrupted payloads discoverable for profile deletion and recover space consumed by unused reservations.
- Protect committed data across interrupted writes and competing stores.

## Capabilities

### New Capabilities

### Modified Capabilities

- `system-save-persistence` covers capacity failures, recovery and the storage capabilities used to delete a profile safely.

## Impact

`@takten/platform` provides optional storage capabilities. `@takten/save` keeps the current slot layout, error codes and game-facing operations. Existing profiles recover on write.
