# Spec Delta

## ADDED Requirements

### Requirement: Reusable lit sprite surfaces

A character SHALL support separately addressable surfaces with color, normal, emissive and mask inputs. Reusable outline, dissolve, distortion and hit treatments SHALL declare compatible inputs, coverage and quality alternatives.

#### Scenario: Change clothing under a moving light

- **WHEN** an actor with cloth and metal surfaces changes skin, flips and crosses a moving occluder while an outline and hit treatment overlap
- **THEN** each part retains its intended orientation and response, transparent holes reveal the correct background and unrelated instances keep their original material

#### Scenario: Select a reduced profile

- **WHEN** a treatment needs a scene sample unavailable on the target
- **THEN** the chosen declared variant shows its visual and resource differences or preparation identifies the missing input before publishing
