# Design

Pixel density and reduced motion are read at the platform seam. Browsers provide CSS screen dimensions, device pixel ratio and the reduced-motion media query. Mini games use host window information. Device classes provide estimates of physical screen diagonal and viewing distance when calibration is absent. The game can supply its own physical DPI, class and distance.

For an offset angle θ, the displacement on the display is viewing distance times tan(θ). Divide the corresponding CSS pixels by the view's current zoom to place it in world units. For roll, limit the chord travelled by the farthest viewport corner to the same geometry using the separately authored roll cap. The simulation transform and snapshots stay independent of display settings. Angular shake applies to canvas views. Texture targets have no physical viewport and use their existing world-unit motion.
