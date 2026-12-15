# Design

When converting physical DPI to logical pixels, read the display metrics' device pixel ratio, the platform viewport ratio if display metrics are unavailable, or the renderer's latest requested ratio if neither is available. Read the ratio once for both camera worlds. Use the existing effective canvas size for drawing, pixel snapping, and view limits.
