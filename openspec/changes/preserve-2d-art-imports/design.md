# Design

## Context

The documented map corpus has 57 cases, including color keys, hex rotations and embedded artwork. The DragonBones importer reports omissions such as deformation, nested armatures, IK edits and cues. Aseprite already supplies tags, slices and layer timing.

## Goals / Non-Goals

Media owns external inputs. Tilemap and animation own converted data and reference sampling. Share map publication decisions with `protect-2d-map-edits` and part identities with `author-2d-character-rigs`. Keep format decoding out of shipped simulation.

## Decisions

Compare source renders, collision probes, cue lists and poses at named times. Cover Tiled templates, parallax, image layers, transparency, blend, rotations, staggered terrain and image animation. For LDtk include background and entity art, opacity, offsets, hidden layers, overlaps, pivots, embedded atlases, optional rules and stored rule output. Preserve authoritative baked results when editable rules cannot represent the source.

Preserve Aseprite names and timing. Import DragonBones 5.5 atlas regions, deform tracks, transforms, IK and events with reviewed baking for unrepresentable skew, inheritance or blends. Keep local event overlays by source ID. Check current Spine terms and authorized export options before choosing an adapter. Provide an image-sequence and marker route independent of runtime redistribution.

Desktop and browser tools perform bounded conversion. Web, WeChat and Douyin consume the same compiled documents. Fix iteration, time quantization and variant seeds before generating simulation-visible samples.

## Risks / Trade-offs

Reference rasterization may vary → require exact pixels for lossless fixtures, source-space skeletal landmarks within one pixel and exact discrete events. Record explicit approved differences with locations. Retain import size and reference limits.

## Migration Plan

Reimport copies of existing fixtures first, preserve accepted local work and replace documents only after loss review. Migrate participating production assets and retire equivalent project conversion scripts.
