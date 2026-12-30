# Spec Delta

## ADDED Requirements

### Requirement: Leased spatial attachments

Published versions SHALL remain readable through the last eligible sampler, held target, pick and in-flight submission. Only compatible storage with nonoverlapping use SHALL be reused. Failures SHALL retire unfinished outputs and preserve a valid prior publication or explicitly report unavailability. Device loss SHALL invalidate its generation.

#### Scenario: A held portrait overlaps its refresh

- **WHEN** two consumers and a pending pick retain a portrait while its camera refreshes, changes size and then loses the device
- **THEN** earlier readers observe the exact held image until invalidation, stale reads report their generation and recovery publishes only the latest complete description
- **AND** a failed refresh never exposes partial pixels or leaks temporary attachments

#### Scenario: Measure a steady offscreen pass

- **WHEN** a 256 by 256 single-sample target with one ordinary custom pass and no other inputs runs for 600 warmed frames
- **THEN** it uses at most two full color writes per refresh plus a separate final screen composite, with zero framebuffer creations or deletions during the steady interval
- **AND** after 50 scene cycles, disconnection, recovery and final disposal, surviving resources return to the matched baseline

#### Scenario: Rebind equal-size attachments

- **WHEN** two same-size targets alternate distinct attachments, faces or mip levels with a planar inset on the same device
- **THEN** the correct subresource is sampled every time and depth, blend, winding, clear color, orientation, viewport and scissor agree with isolated captures

### Requirement: Role-aware texture residency

Compatible ordinary eight-bit color sources SHALL share device storage with independent sampler state. Required atlas or alpha conversion SHALL reuse one compatible result per source revision and role. Reports SHALL separate base, mip, transient and environment bytes and preserve color, data and coverage semantics.

#### Scenario: Share a large color texture

- **WHEN** multiple materials sample one standalone 4096 by 4096 eight-bit RGBA color image with different wrap modes
- **THEN** its resident base costs at most 64 MiB and its complete mip chain including the base costs at most 86 MiB without changing either sampler

#### Scenario: Update a rotated atlas frame

- **WHEN** an asymmetric trimmed and rotated translucent region is updated while another view samples the previous version and a mask uses raw data
- **THEN** both revisions preserve orientation and coverage over light and dark backgrounds, mask values remain raw and the old conversion retires after its last read
