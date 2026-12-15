# Design

Cues and entity emitters use the same presentation playback as bursts. They share the authored lift and Y launch factor. An explicit cue z-index overrides the recipe, including a value of zero. On a `ParticleEmitter`, the component z-index offsets the recipe z-index. The same rule applies during editor playback.

`SimParticles` and `onDeath` children have separate placement rules. Reject recipes with non-default placement on those paths and identify the asset and playback path in the error.
