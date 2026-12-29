# Adaptive skeletal contacts

## Why

A boot slides when a stair moves under a baked stride. A hand can miss a moving handle, and a held tool can sweep through a closed door. Authors need to adjust the blended pose against actual support and interaction targets, and see any remaining error at the sampled time.

## What Changes

- Add directional stride adjustment, support-relative foot planting and explicit lock and release intervals to the existing skeletal control pass.
- Match a joint, prop or root to an interaction target, including a partner's joint in the same evaluated frame. Preserve extraction and gameplay ownership of travel.
- Constrain carried equipment to clear nearby surfaces. Expose named, measured contact errors and penetration on the same pose used for sockets, previews and drawing.
- Verify live playback, held poses, seeks, restore, moving supports, multi-actor order, unreachable targets and interrupted transitions in the animation package. Migrate production stair, pickup, latch and guard performances using the same public controls.

## Capabilities

### New Capabilities

### Modified Capabilities

- `system-tween-motion` — Add adaptive placements, paired targets, equipment clearance and contact inspection to skeletal playback.
- `module-playtest-replay` — Preserve input edits made between steps when replaying a completed pose.

## Impact

`@takten/animation` owns the controls and results. Projects supply geometric targets and the active clip time. Animation, headless inspection and tooling share one solver. Existing animation assets, motion extraction, backends and scene component schemas continue to work.
