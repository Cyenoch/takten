# Design

Keep motion options in the existing local camera state. A shake request can add trauma or raise its floor. Decay runs first, queued additions are applied, then the strongest requested floor and the camera ceiling are applied. Both request modes use the existing strength policy.

Use the selected clock for local follow, group framing, zoom, look-ahead, zone blends and shake recovery. Interpolation of simulation transforms still uses the frame's alpha. Camera-to-camera blends already use real time.
