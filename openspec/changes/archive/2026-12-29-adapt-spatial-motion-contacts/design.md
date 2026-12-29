# Adaptive skeletal contacts

## Context

A rig already has one blended, root-stripped pose. A two-bone reach tracks a point and an aim aligns an axis. Holding a sole or carrying a rigid tool additionally requires preserving end orientation, tracking the relevant point through other joints and accounting for the current support or partner. Separate render-only clip players cannot expose those matrices before drawing.

## Goals / Non-Goals

- Sample contacts consistently in a fixed step, on the presentation World, in an isolated preview and during inspection in Web, mini-game and native hosts.
- Keep joint names, support geometry, actor routes, strike rules, effect placement and clip beats in content. Projects can retarget authored takes while keeping their expressive motion.
- Contact probes measure declared points and radii. Offline mesh intersection remains useful to certify coverage. Physics retains ownership of collision response and travel.

## Decisions

1. **Extend the animation pose pass.** Reuse the existing analytic limb solver, stable parent order, affine math and socket composition. A second scene graph would require a second rest-pose binding, backend-specific transforms and a new dependency on presentation objects in headless playback. Keep support sampling structural so the owner of geometry supplies the actual point and normal.
2. **Explicit target space and time.** Use model metres for goals and diagnostics. Convert between an actor and its partner through their sampled transforms at the requested interpolation fraction. The follower reads the leader after its pose is solved. World identity, entity generation and cyclic dependency checks apply before consuming the target. Use the supplied time and plant interval or an explicit support-relative anchor. Never seed a lock from a prior render on a simulation path.
3. **Fit bones once.** Preserve the end orientation around the contact point when reaching. Transfer driver deltas to independent deform joints when a rig uses helper bones. Apply weighted root/prop adjustments to the blended pose, leaving the motor's requested delta intact. A bounded turn about the joint clears the probe from a plane. Remeasure contact points on the final hierarchy to reveal conflicting constraints.
4. **Use existing playback ownership.** Restorable control inputs come from fixed-step state. Presentation actors accept frame inputs before posing. Destroyed entities and removed drivers release their inputs. Capture the underlying local pose for interrupted transitions. Effects, sockets, inspectors and every renderer borrow the same solved sample. Skip contact work on actors with no inputs and bound scratch storage to the current actor and input list.
5. **Commit the final playheads.** `@takten/animation` uses the Arena playheads at the completed tick, including restarts requested by later systems. Resolve changed layers before sampling a partner and retain display intervals for uninterrupted layers. Sample controls and contacts even when a playhead holds or the result is empty. Between steps, Arena writes change the snapshot state. Check the World's mutation counter and the animation library revision before the first `beforeStep` hook. Rebuild changed state there independently of display reads. Inputs from that hook onward belong to the new step. An in-step read after animation can observe the pose in progress.
6. **Rebuild dependent caches last.** Both direct and history restores use the same `@takten/ecs` resource notifications. After all runtime `onRestore` callbacks succeed, run `afterRestore` callbacks synchronously in registration order. This lets animation read restored support data before a caller can inspect a socket or write the next replay input. Each phase finishes notifying its participants and propagates its first error through the existing restore fault path.
7. **Preserve both input boundaries.** Compare declared input bytes before preparation with the last committed or restored bytes. Record `beforeInput` only for changes between steps, sharing the sampled bytes when equal. Replay, hot reload and run history restore those edits before preparing the completed pose and supply the sampled input before enabled step hooks. This preserves the distinction even when a sampler overwrites an earlier edit.

## Risks / Trade-offs

- Reach and twist limits → expose the residual and verify difficult poses on the production rigs.
- Layer and playback disagreements → move contacting actors to one animation-machine owner and test current, faded and restored states.
- Foot probes near a nosing → compare against the true skinned sole, cuff and obstacle mesh across the action. Use the originating support's anchor and eligibility when crossing floors.
- Extra work for actors with active controls → benchmark cold and warm CPU cost and allocations, including unaffected actors.

## Migration Plan

Introduce the opt-in controls and test them via the public package. Move affected actors, action contacts and contact cues together in an isolated consuming project. Replace absolute, duplicated timing and geometry in authoring and playback with the authoritative clip-relative events and live supports. Compare the original and adapted sequence, changed geometry and partner separation. The controls are additive and can be removed from a project independently of its source animation assets.
