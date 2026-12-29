# Spec Delta

## ADDED Requirements

### Requirement: Reproducible movie export

`takten movie` and the editor SHALL render a spatial timeline from one project revision. The command SHALL accept the project, sequence file, destination, seed, size, frame rate, source and required revision. Machine-readable results SHALL identify launch, frame and sample counts, cadence, checked output path and revision. The editor SHALL export the accepted revision and report progress and cancellation through its authenticated session.

#### Scenario: Unsaved cut

- **WHEN** an author changes a camera cut and a sound in the editor and requests an export of that revision
- **THEN** session export reflects both changes, explicit disk export reflects the saved version, and a stale required revision fails before rendering

#### Scenario: Inspect a finished movie

- **WHEN** a movie is published
- **THEN** its MP4 contains constant-rate H.264 video with the requested dimensions, BT.709 color and a 48 kHz stereo AAC track, and verified frame timestamps and audio duration agree with the export receipt

### Requirement: Bounded, cancellable movie publication

Export SHALL bound work and reject invalid media settings, missing codecs, invalid sequence assets and existing destinations with actionable diagnostics. It SHALL keep unfinished media private, release the play session, encoder and temporary data on every exit, and publish a complete verified movie atomically. The editor SHALL constrain publication to its project export area.

#### Scenario: Interrupted encode

- **WHEN** the caller cancels during capture or encoding, or verification fails
- **THEN** the job releases the renderer and child processes, removes its intermediate files and publishes no partial output

#### Scenario: Concurrent destination

- **WHEN** another writer creates the requested output before publication
- **THEN** the existing movie is preserved and the caller receives a destination conflict
