# Spec Delta — C1 · REQ-015

## ADDED Requirements

### Requirement: Layered machine source closure

Document and typed machine sources SHALL resolve an ordered, bounded set of layers against one revision of the actor, clips, parameters, joints and reference takes. Masks SHALL expand descendants before exclusions and combine joint weights with the clip mask. Invalid references, conflicting drivers and capacity failures SHALL identify the responsible asset, actor or layer and field before publication.

#### Scenario: Compile a repeated machine

- **WHEN** two layers reference the same machine under distinct IDs and a shoulder mask includes descendants but excludes a hand
- **THEN** both keep independent bindings, the excluded hand retains its underlying local channels and equivalent typed and document sources produce the same mask after reimport with reordered joint indices

#### Scenario: Reject an invalid layer

- **WHEN** an author supplies duplicate IDs, nested or recursive layers, a forward or cyclic sync, a nonnumeric weight parameter, weight outside 0..1, an invalid joint, an extra root track or a zero-scale additive reference
- **THEN** the offending layer and path are reported before activation and the previous playable generation survives

#### Scenario: Exhaust the actor budget

- **WHEN** a profile allows a base and two added machines per actor and the selected closure needs three added layers or exceeds total binding slots
- **THEN** the report identifies required and available capacity without publishing a partial binding
