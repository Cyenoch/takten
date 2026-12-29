## ADDED Requirements

### Requirement: Support-relative skeletal contacts

Skeletal playback SHALL fit an offset sole to a supplied support point and normal. A plant SHALL support a lock anchor, directional stride scale and a weighted release. The solver SHALL preserve bone lengths and the authored roll of the foot, carry declared auxiliary skin joints and report any unreachable remainder. Identical inputs SHALL produce identical results on a fresh sample.

#### Scenario: Longer stride onto a moving tread

- **WHEN** an actor lengthens a stride, plants on a tilted tread and its support moves as the actor turns
- **THEN** the travelling foot extends along its direction of motion, the locked sole stays at the supplied support anchor, helper joints follow the ankle and releasing the foot restores the authored pose

#### Scenario: Reach limit on a step

- **WHEN** the next tread is outside the length of the leg
- **THEN** the knee and ankle remain finite, segment lengths are preserved and the measured residual identifies the failed placement

### Requirement: Coordinated action targets

Skeletal playback SHALL match an authored action to a moving point, a local prop or a partner's sampled joint over a specified contact window. A correction MAY translate and rotate a pose root or adjust a limb while preserving the end orientation. It SHALL follow blending and root extraction, precede socket sampling and leave committed travel and animation cue ownership intact.

#### Scenario: Carry and release

- **WHEN** a held frame is retargeted to a raised handle, a grip follows a strap on the same rig, and the action fades out
- **THEN** the actual hand and its socket follow the targets on that frame, the extracted displacement is unchanged and the underlying pose returns without an accumulated offset

#### Scenario: Paired contact at a restored beat

- **WHEN** a guard and an attacker evaluate in either order, their separation changes and playback restores to the contact beat
- **THEN** the follower meets the same sampled point on its partner in both orders and the restored pose, sockets and simulation hash agree with continuous playback

#### Scenario: Broken or cyclic partners

- **WHEN** a target references another World, a recycled actor, an absent joint or a cyclic dependency
- **THEN** the solver identifies the invalid participant or unresolved target and never substitutes a different actor

### Requirement: Committed skeletal pose

Simulation sockets and contacts SHALL reflect the completed tick, including empty inputs and held poses. Playback SHALL prepare snapshot state, including edits between steps, before the first `beforeStep` hook regardless of display reads or plugin order. Inputs from that hook onward belong to the new step. On snapshot or history restore, playback SHALL sample playheads and controls after runtime resources rebuild and before gameplay reads or changes inputs.

#### Scenario: Restore a moving support

- **WHEN** a game restores a step with a planted foot after its support moved, and the support cache was registered after animation
- **THEN** the restored socket and the next step's hit and state hash match uninterrupted playback whether or not the game draws or inspects the pose before stepping

#### Scenario: Restart in response to clip completion

- **WHEN** a system restarts a clip after animation reports its end in the same step
- **THEN** the actor and any follower use the restarted pose at commit and after restore, and unaffected layers retain their display interpolation during continuous playback

### Requirement: Equipment clearance and contact inspection

A skeletal control SHALL measure signed clearance of an offset probe against a support or obstacle plane, optionally rotating a joint within a declared angular limit. The sampled pose SHALL expose each contact's identifier, joint, achieved and requested points, influence, reachability, residual and remaining penetration in model space. Inspecting a pose SHALL produce no movement, events or extra corrections.

#### Scenario: Weapon beside an obstruction

- **WHEN** a carried tool approaches a closing panel during a retreat
- **THEN** the wrist turns only as far as needed within its limit, the tool remains on the same grip, and the sample reports any depth left after correction

#### Scenario: Scrub and interrupt

- **WHEN** a preview samples a partially weighted plant, revisits an earlier frame, interrupts the action and replaces the presentation actor
- **THEN** repeated samples match the same gameplay pose at that time, report the final geometry after all constraints, and leave the replacement free of the previous actor's contacts
