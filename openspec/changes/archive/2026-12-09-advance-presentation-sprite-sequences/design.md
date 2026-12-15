# Design

Use the same sequence lookup, cursor advance, and frame sampling for both worlds. Keep the existing simulation system and add a presentation frame callback before drawing. The presentation callback uses `frame.dt`, which respects `App.time`. An application may use `playing` to observe a finished sequence and decide what happens to its entity.
