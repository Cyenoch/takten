# Design

## Context

The generated documents module includes the exact serialized Navcat mesh and a digest for each baked 3D map. The game registers navigation while configuring the App. The loader already expects all maps synchronously at that point.

## Goals / Non-Goals

Fit large maps within real host limits, preserve the exact surface data and keep local authoring files inspectable. The feature concerns distribution. Changing polygon resolution or the navigation search would change play.

## Decisions

Compress large scene and navigation payloads in the mini-game release generator. The installed Navcat format is JSON and its links and polygon records repeat heavily. A local zlib measurement reduced one 3,980,878 byte surface to 334,740 bytes before base64. Packing only navigation left the main package at 4,401,411 bytes, 207,107 over the host limit. The 605 KB of inline scenes repeats the same entity and component fields. Encode these together with the maps while leaving subpackage documents in their original owners. The build already uses zlib with fflate for textures, and Takten's replay codec handles base64 on hosts without browser globals. The generated module restores the snapshot synchronously once before configuration, and the navigation layer verifies the original digest.

Subpackaging a scene by itself only relocates its scene document. Its map must be available earlier. Keeping the compact map in code avoids a second map loading lifecycle. The existing package mechanism handles the optional distribution of game assets.

## Risks / Trade-offs

Inflation adds one startup allocation. Keep small tables literal to avoid importing a decoder for negligible savings. Test non-ASCII names, data identity, and the exact path through a packaged mini game. Validate against both hosts' actual package limits.
