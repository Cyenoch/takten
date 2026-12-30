# Spec Delta

## ADDED Requirements

### Requirement: Historical capsule intersections and static obstruction

An authoritative historical ray SHALL combine a finite world-space ray against upright capsules with the current committed static blocker distance. It SHALL exclude the shooter, sensors and current actor proxies from the blocker query. The closest eligible target strictly before cover SHALL win, with equal target distances ordered by stable network identity. Sampling SHALL leave live physics untouched.

#### Scenario: Compare analytic and committed intersections

- **WHEN** rays start inside, run parallel to the axis, graze either cap or the cylinder, meet its seam or stop just short of a stationary capsule
- **THEN** results agree with a stationary physical reference within the declared numerical tolerance, inside starts have distance zero, tangencies give one finite distance and a short ray misses

#### Scenario: Resolve equal distances and moving targets

- **WHEN** two historical targets enter the ray at the same distance, a present-day actor overlaps the shooter and a static wall is first level with the targets and then farther away
- **THEN** the wall wins the first query and the smaller eligible network ID wins the second in either insertion order
- **AND** the present-day actor contributes no false obstruction and the live scene, contacts and step hash are intact

#### Scenario: Change the blocking geometry

- **WHEN** a required blocker moves or its physical revision changes during the retained interval
- **THEN** the affected ray loses historical eligibility and the caller receives a recorded reason for a current-time decision

#### Scenario: Recheck life for a burst

- **WHEN** two rays share a historical sample and the first eliminates the nearest target before the second is resolved
- **THEN** the second can hit a farther eligible target before cover, independent of which actors the shooter receives in replication
