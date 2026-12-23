## ADDED Requirements

### Requirement: One consumer for extracted character motion

A bound motor SHALL consume the simulation actor's extracted translation in its declared local frame and yaw exactly once per advance. It SHALL convert model scale and heading once, combine the chosen root and input channels explicitly, and leave motion clipped by physics spent. The visible pose SHALL reflect the committed body and retain extracted channels at their reference values.

#### Scenario: Quarter turn and a blocked stride

- **WHEN** a uniformly scaled child supplies a local stride and yaw across a loop boundary while its parent faces sideways into a wall
- **THEN** the stride uses the pre-turn heading and model scale, yaw updates once, the wall clips actual travel and removing the wall on an idle step releases no stored stride

#### Scenario: Placement, interruption and restore

- **WHEN** a stride is accepted during placement, playback stops and the game restores that checkpoint before a lateral input
- **THEN** the first motion combines the pending stride once with independent input and the stopped actor issues no new displacement

#### Scenario: Ambiguous binding

- **WHEN** two actors try to drive the same motor, a presentation actor is bound as the producer or a binding has an invalid basis
- **THEN** validation identifies the binding and failing entity before any competing motion is submitted

### Requirement: Gait from solved movement

Animation controls SHALL be able to read the last committed support-relative speed and vertical state. Feedback affecting the next extracted step SHALL use that result exactly once. Visibility, frame cadence and the number of views SHALL have no effect on motion, sockets or simulation cue order.

#### Scenario: Hold against a wall on a lift

- **WHEN** the actor keeps requesting forward movement into a wall while being carried and then resumes walking
- **THEN** the next gait sample sees the blocked relative speed then the achieved walk speed, and the rendered and headless runs agree on contact cues and gameplay socket poses

### Requirement: Planar root displacement and gait

A simulation clip bound to a planar motor SHALL contribute its selected translation once in the declared basis. The motor SHALL spend blocked travel and expose resulting gait to animation on the next advance. A presentation sample or seek SHALL contribute zero motion.

#### Scenario: Lunge on a belt

- **WHEN** a planar actor lunges against a wall on a conveyor, stops the clip and restores before the impact
- **THEN** the resulting step spends the lunge once, excludes belt travel from gait and agrees with uninterrupted play after the wall is removed
