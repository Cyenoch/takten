# Design

## Context

The mixer owns a bounded voice set (32 by default), bus rates, a shared obstruction budget and one-shot correction identity. Rapier already commits a copy of collider definitions and a solved support id. Both are authoritative at their respective boundaries.

## Goals / Non-Goals

Provide content-independent spatial measurements, conditional clips, acoustic controls and surface tags on web, mini-game, desktop and headless targets. Projects own content mapping. Wave propagation and environment geometry baking are outside this change.

## Decisions

- Read right, up and negative Z from the same displayed rigid pose. Use world Y for level classification and local projections for binaural direction. Keep acoustic evaluation in presentation. Resolve spherical zones with an inner fade at either endpoint, ordering by priority and stable identity. A hit collider can supply a transmission hint without another ray. Keep smoothing on the existing probe and discard history on replacement.
- The cue path identifies the logical sound. Explicit layers replace its implicit clip. Evaluate trigger gates once per start. Seed each pool by the declared index, before accounting for skipped siblings. One handle controls all admitted layers. Reserve physical capacity for pending starts and retire the group on stealing. Schedule on the Web Audio clock and use mixer time for hosts without scheduling.
- Reuse Web Audio parameter ramps and the existing delay network as a wet return per used bus. Keep gain and pan on reduced hosts. Native PannerNode handles HRTF with distance rolloff disabled because the mixer already attenuates. Tone Panner3D wraps that same platform operation and would introduce another context and parameter abstraction without handling Takten voice lifetimes or stream fallback. See [Web Audio](https://webaudio.github.io/web-audio-api/#PannerNode) and [Tone source](https://github.com/Tonejs/Tone.js/blob/dev/Tone/component/channel/Panner3D.ts).
- Resolve cast tags from the matching definition table. Derive ground state from the final support after solving and from the saved support on restore. Keep the controller output separate from motor configuration. Bump the solver image version for the wider collider rows.

## Risks / Trade-offs

Wet returns cost one feedback network per participating bus. Create them lazily and disconnect them with the graph. Stream delay precision is limited to presentation frames. A voice budget smaller than a composite favors earlier layers. Trigger conditions remain fixed through a voice lifetime while its acoustic parameters follow the emitter.

## Migration Plan

Supply up and forward with every explicit ear. Regenerate scene documentation, use the new hit buffer shape and rebuild solver images. Verify using the device graph, trace output and real Rapier simulation including restore.
