# Spec Delta

## ADDED Requirements

### Requirement: Media costs for the selected release

Media inspection SHALL link each shipped variant to its source, logical asset, target, package and actual disk bytes. It SHALL distinguish transfer, decoded, peak upload and estimated GPU bytes, expose unavailable estimates, and report oversized color images and uncompressed audio with their location and cost.

#### Scenario: Inspect a large image and its fallback

- **WHEN** a low-tier build ships a 4096-square ordinary color image with a compressed variant and a conventional fallback
- **THEN** the report flags the edge above 2048, charges both disk files, lists base and mip estimates separately and identifies the runtime path verified for that target
- **AND** an unsupported compressed path selects the declared fallback once without a second resident full-size half-float color image

#### Scenario: Audit a loop and its published encoding

- **WHEN** one loop is explicitly kept as WAV and another is delivered as MP3
- **THEN** the report identifies the actual uncompressed bytes and policy, validates duration, loop points and encoder delay against the logical references and locates an invalid loop before publication

#### Scenario: Interrupt media replacement

- **WHEN** an asset dependency changes during staging or a selected variant fails validation
- **THEN** the previous complete release stays available, no revision mixes old and new inputs and rebuilding from the updated revision charges only the new files

### Requirement: Account for shared remote assets

The target report SHALL show the cold download size of each remote subpackage and the combined size of their distinct delivered files. It SHALL retain contributing logical sources and keep remote transfers separate from local package limits.

#### Scenario: Two groups share one delivered texture

- **WHEN** two remote subpackages each require the same 40 KiB texture and have 10 KiB and 20 KiB of unique files respectively
- **THEN** their individual cold downloads are 50 KiB and 60 KiB, the combined download is 70 KiB and the texture points to both groups
- **AND** a separately shipped local copy counts once toward its local package even when its contents match the remote file
