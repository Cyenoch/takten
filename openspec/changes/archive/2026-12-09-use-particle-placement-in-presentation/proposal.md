# Use particle placement in presentation playback

## Why

Loaded recipes used by a cue or entity emitter can silently lose their authored motion and draw order.

## What Changes

Apply `lift`, `velocityScaleY`, and `zIndex` when an effect plays through `emitEffect` or `ParticleEmitter`. Report an error when an effect with these settings is used with `SimParticles` or as an `onDeath` child effect.
