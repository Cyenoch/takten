# Design

Store each bus's local rate and optional time-scale binding in the mixer. A voice multiplies its authored and variant pitch by the effective rate of its bus and ancestors. Apply the time scale once along a bus path with a fixed floor at 0.125 to keep hit-stop from holding a decoded voice indefinitely. Read time scale at voice start and on presentation frames. Refresh playing voices only when their effective rates change, using the existing pitch automation. Stream-only hosts continue their usual playback through the existing pitch capability check. Music tracks have their own transport and beat scheduling.

`playAt` samples the same listener locator as simulation cues on the first positioned play each frame or after a listener selection changes. A sound out of earshot takes no voice. The existing mixer handles voice limits, variants, and gain. Web Audio keeps the file-duration limit on the source and recomputes the trim fade from decoded time as playback rate changes.
