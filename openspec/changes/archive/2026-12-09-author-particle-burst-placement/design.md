# Design

`readEffect` reads the burst defaults for files and inline definitions. `Particles.burst` resolves lift fields before queueing the shot, so a caller can attach a ground-contact callback while inheriting the authored motion. Ground-plane flattening uses the existing `velocityScaleY` factor. The burst passes its resolved z-index to the same renderer submission path as an explicit `BurstOptions.zIndex`. These defaults are for `Particles.burst`. The placement of entity emitters and simulation events follows their own APIs.
