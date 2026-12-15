## Design

Bind compiled track outputs to each World and use an animator per World. The presentation animator advances by real or scaled elapsed frame time, selected by the animation plugin. Reuse the existing playback state, interpolation, part discovery, and state transitions. Clip time uses ticks and fade and transition durations retain their step-sized units. Keep any fractional clock remainder outside the simulation Arena. Simulation keeps its fixed-step clock.

Named marker tracks carry string keys and use the same crossing rules as existing clip cues. The presentation runtime delivers them through frame callbacks. Seeking and editor sampling update the pose without dispatching cues. Presentation playback does not enqueue simulation events, audio cues, or particle cues.

The editor uses its isolated edit World to display a prefab and sample the same clip tracks as runtime playback. The normal timeline commands edit marker keys and participate in undo.
