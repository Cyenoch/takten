# Spec Delta

## ADDED Requirements

### Requirement: Action trial replay through corrections

A trial SHALL preserve its input, initial state and action observations through seek and correction. Presentation events SHALL be attributable to an occurrence and repeated inspection SHALL be side-effect free.

#### Scenario: Revisit an impact

- **WHEN** a ten-step correction crosses a multi-hit attack and the same interval is inspected twice
- **THEN** confirmed hits, damage, target motion and stop length match uninterrupted play, legitimate repeated hits retain distinct identities and audio or camera impulses never double-fire

#### Scenario: Branch an attempted cancel

- **WHEN** the author substitutes one input after a checkpoint and compares trials
- **THEN** both recordings remain available with the first changed step and outcome and neither trial writes to live saves or services
