## ADDED Requirements

### Requirement: Cancellable timed presentation time requests

The system SHALL return an independent, idempotent release handle for every timed freeze and slow-motion request. Timed requests SHALL expire in real time and apply the slowest active scale subject to the shared freeze budget. Slow-motion recovery SHALL support a pure normalized easing function and default to linear recovery.

#### Scenario: Release an overlapping request

- **GIVEN** two overlapping freezes and two overlapping slow-motion requests
- **WHEN** the caller releases one freeze and the slower slow-motion request
- **THEN** the other freeze lasts until its deadline and the remaining slow-motion request then determines the scale.

#### Scenario: Curved recovery

- **GIVEN** a request that recovers from half speed over 200 ms with quadratic easing
- **WHEN** 100 ms of real recovery time has elapsed
- **THEN** the scale is 0.625 and reaches full speed after another 100 ms.
