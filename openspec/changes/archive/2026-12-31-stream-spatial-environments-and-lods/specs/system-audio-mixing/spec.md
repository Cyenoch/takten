# Spec Delta

## ADDED Requirements

### Requirement: Scoped sound pool preparation

The mixer SHALL prepare declared sound handles and every selectable alternate clip on the active output, within its decoding and memory limits. Preparation SHALL respect host unlock and suspension and reserve usable audio resources without starting voices or changing mix or variation state. Readiness SHALL identify the output generation and clip revisions and expire when those resources become unusable.

#### Scenario: Prime a pool before the first voice

- **WHEN** a weighted sound pool is prepared twice by independent scopes, one scope closes and each clip is subsequently used on a decoded output
- **THEN** each required buffer is decoded once for that generation, the survivor retains it and first use performs zero additional decodes
- **AND** active voice count, cooldown, anti-repeat selection, pitch, bus gain and simulation randomness match an equivalent run with the same clips already available

#### Scenario: Distinguish available files from usable output

- **WHEN** all files are loaded but the host awaits a gesture, is suspended or offers only a streaming path without verifiable priming
- **THEN** the request exposes the blocking condition, cannot certify audible readiness and can qualify after the host provides the required capability
- **AND** silent inspection reports validation only and preparation never fabricates a gesture or plays a muted test voice

#### Scenario: Lose decoded residency

- **WHEN** a context changes during decoding or memory pressure forces a prepared buffer out while its logical handle is still loaded
- **THEN** the previous evidence expires before reuse, stale decodes cannot repopulate the new output, active loop recovery retains its priority and renewed preparation checks every selected clip on the current output
