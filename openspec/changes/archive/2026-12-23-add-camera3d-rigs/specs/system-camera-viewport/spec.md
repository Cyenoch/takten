## ADDED Requirements

### Requirement: Follow and orbit a spatial subject

An active 3D camera SHALL support a local follow offset or a clamped yaw, pitch and distance around an explicit subject. The rig SHALL sample the displayed subject pose once per frame, honor its motion clock, seat and destination, and keep controls and smoothing outside the simulation. An absent subject SHALL fall back to the camera's authored pose and release transient tracking.

#### Scenario: Two players and a portrait

- **WHEN** two seats follow different actors and one player orbits beyond the pitch and zoom limits while a texture camera shares the subject
- **THEN** only the addressed view changes, its values stay within the limits, its projection uses its own aspect and the portrait accepts no implicit canvas gesture

#### Scenario: Frozen and real-time rigs

- **WHEN** the game holds its scaled clock during orbit recovery and repeatedly draws both clock modes
- **THEN** the scaled rig holds its time-dependent motion, the real-time rig advances by elapsed frame time and neither advances physics

#### Scenario: Reused subject slot

- **WHEN** a tracked actor is destroyed and another World or a newly created actor has the same slot
- **THEN** the view returns to its authored pose until explicitly rebound and the replacement inherits no tracking history

### Requirement: Protect the eye and near plane

An opted-in rig SHALL restrict the final candidate shot against committed solids using its actual projection, viewport and collision filters. It SHALL ignore sensors and explicitly excluded bodies, shorten immediately and restore requested distance smoothly while clear. Inspection SHALL distinguish disabled protection, an unavailable first commit, a constrained shot and a blocked origin.

#### Scenario: Corner clips while the center ray misses

- **WHEN** a thin wall intersects only the near-plane edge during a blend or orbit and the viewport changes aspect
- **THEN** the protected view stops before penetration at the configured margin on that frame and rechecks the new frustum before expanding

#### Scenario: Ignore a trigger and a player

- **WHEN** a sensor and an excluded character are nearer than a solid door, and the door subsequently opens and closes
- **THEN** the door alone limits travel, recovery proceeds toward the requested radius and the returning door takes priority over recovery

#### Scenario: No unobstructed starting point

- **WHEN** a view is requested before physics commits, then the pivot starts inside a solid with no usable normal
- **THEN** the first frame identifies the uncommitted scene and the next reports a blocked origin with a finite fallback pose, without inventing a surface normal or stepping the solver

### Requirement: Retarget a spatial shot

A local transition between compatible 3D shots SHALL start at the last displayed pose and lens, interpolate orientation along the shortest arc and reach the live destination. A replacement transition SHALL begin at the currently displayed result. Changing projection kind, dimension or view ownership SHALL cut and clear incompatible history.

#### Scenario: Interrupt halfway

- **WHEN** a moving perspective shot changes destination halfway through a blend and the new target has the opposite quaternion sign for the same rotation
- **THEN** the first sample starts from the displayed shot, no full turn occurs, and the final lens, pose and projected point agree with the live destination subject to collision limits

#### Scenario: Different projection

- **WHEN** the selected perspective shot switches to an orthographic one or to a 2D view
- **THEN** the new projection and input mapping take effect together on the next display with no intermediate invalid lens

### Requirement: Timed transitions and explicit view lookup

A 2D or 3D transition SHALL accept an explicit scaled or real clock. Existing 2D calls without a clock SHALL keep real-time blending. Callers SHALL be able to select a published view by World, camera and destination, and request a separate provisional 2D projection from a supplied pose and layout before display. Reading either SHALL advance no motion.

#### Scenario: Hold half a transition

- **WHEN** two runs blend 2D cameras for one second, hold simulation time for half a second and interrupt the transition
- **THEN** the scaled transition holds, the real transition reaches its midpoint and each interruption continues from its own resolved framing before additive shake

#### Scenario: First-frame split layout

- **WHEN** a rotated 2D camera in a split viewport has the same entity identifier as a camera in another World and a HUD needs a position before first draw
- **THEN** lookup for the unpublished owner yields no displayed view, the explicit provisional pose projects through the supplied viewport and insets, and the first identical drawn pose gives the same viewport-local pixel
