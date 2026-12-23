# `@takten/audio-minigame`

WeChat and Douyin Mini Game backend implementing `@takten/audio` contracts with decoded sound effects and streamed music.

Hiding the game, an audio interruption or pausing the timeline freezes playback. Streams already fading out to close are released at pause. A paused audition or single step can play effects while music stays paused. The host must be visible and free of interruptions for either to play.

On resume, the backend checks the host context again. When it disappears, effects share the stream budget with music, reserving three slots for music. Streams use gain at normal speed and seek following loops to the current playable offset on `canplay`. Stopping a pending loop closes its stream immediately.

Each new context picks up bus gains and remaining fades from the stream output. The mixer rebuilds the effects chain from the authored settings and active snapshots using the new context's supported nodes. It then resumes surviving loops once, at their tracked positions. Check `mixer.output` for the current path and capabilities.
