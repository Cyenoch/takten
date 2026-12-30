# Spec Delta

## ADDED Requirements

### Requirement: Measured sprite atlas grouping

Atlas planning SHALL offer repeatable groupings from recorded co-use, sampling and residency constraints. Authors SHALL see projected page bytes, boundaries and measured before-and-after results before retaining a plan.

#### Scenario: Trade upload cost for fewer changes

- **WHEN** two often-adjacent sprites can share a page but a third uses incompatible sampling or independent unloading
- **THEN** the preview explains the separation, keeps the declared memory budget and reports measured page transitions, uploads and draw changes after replay
