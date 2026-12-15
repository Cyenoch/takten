# Design

`Playback.ended` also holds for an effect with no rate once the time passes its last burst (`at + (times - 1) × every`). Effects with a rate, and looping effects, keep the old rule, so `onFinished` comes earlier only when nothing more could be emitted or seen.

In `render-pixi`, a burst without an emitter always sorts with the same key in its layer: the same line, slot and part. Such bursts with equal layer, z-index, blend mode and texture source can therefore be drawn as one `ParticleNode` without changing the order against anything else. The node writes world positions (the view matrix applied on the CPU) and multiplies the view tint and alpha into the vertex colours, and the mesh stays white and opaque. Bursts with an outline keep their own node, because the ink mesh reads the vertex colours and the mesh alpha. Views of emitters keep one node each, because they sort by their emitter's line.
