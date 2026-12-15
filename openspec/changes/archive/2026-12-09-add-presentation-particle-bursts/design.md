## Decisions

`Particles.burst(handle, options)` queues a non-looping effect on the real-time clock. Use the existing shot budget, priority, rendering and clearing paths. `emitEffect` remains tied to simulation cues and scaled time.

An optional `lift` sets vertical launch speed, gravity and restitution. It adds optional height state inside presentation playback. The renderer subtracts that height from the particle's projected Y. The first landing uses the world-space ground position. Invoke callbacks after updating the particle views so callers can safely queue another burst or clear the presentation.
