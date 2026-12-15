## Decisions

- The first seek in a frame records the origin. The final seek sets the destination and decides whether to emit markers. The interval excludes the origin and includes the destination. Seeks sample a position inside the clip and never wrap.
- Traverse the player's clip or the machine's dominant time-driven clip and the sub-clips it starts. Convert each sub-clip crossing to root clip time using its start cue and player speed. Deliver the markers in that order after posing. Simulation seeks and editor pose sampling stay silent.
