# Motion contact verification

## Consumer run

A headless game ran at 60 Hz with seed 2026 on macOS arm64, Bun 1.5.0 and Effect 4.2.0. The integration snapshot used the engine source at `a750e599`. The checks measured world-space contact markers and probes. Retained mesh and audio captures cover the original route.

| Input change                                                     | Observed contact                                                                        |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Raise each of 17 risers by 2 mm                                  | Nine landings rose from 34 to 2 mm in 4 mm steps. The four floor landings stayed level. |
| Raise the tread covering by 12 mm                                | Eight soles rose 12 mm and kept 1.4 mm clearance.                                       |
| Raise the door pull by 30 mm and extend the pickup grip by 20 mm | The palm rose 30 mm. Four pickup samples tracked the grip within 0.1 mm.                |
| Increase the tool probe radius from 71.511 to 86.511 mm          | At step 2253 the center moved from 84.263 to 86.511 mm from the door plane.             |
| Reduce actor separation from 1.0373 to 1.0090 m                  | Wrist markers met within 0.1 mm at step 1715.                                           |

The reachable variants produced 13 landings at the authored cue steps. The 48 kHz recording placed each footstep and the block at the step index times 800 samples. Inspection covered seven contact IDs across 23 steps. The original route had zero measured intersections between soles and stairs or between the tool and door.

With 18 treads on the same route, four targets exceeded reach by 12.7–65.1 mm. Diagnostics identified all four and preserved leg lengths. The runtime reported nine landings while the authored track still played 13 cues.

## Restore and scene transitions

Rewinding from the handover to the block reproduced both wrist contact and the simulation hash. Replaying each variant restored its handover hash. Changing scenes retired the old actor and its footfall. Automatic and high rendering quality produced the same 2,282 simulation states.

## Cost and checks

On the automatic tier, the first refresh took 24.63 ms. After 60 warm-up frames the next 2,221 headless frames took 0.168 ms at the median and 0.352 ms at p95. Process heap after garbage collection measured 199.4 MiB before refresh, 203.1 MiB after refresh and 216.2 MiB at handover. These figures cover the game and all its active systems.

The source run passed 95 consumer tests, 368 animation tests, 21 weather tests and four camera policy tests. The older packaged shader helper accepted three arguments and failed three startup tests. The source helper accepted the fourth argument. Scoped type, lint and formatting checks passed. Strict OpenSpec validation passed all 83 entries before archival. Mobile devices and mini-game hosts were outside this run.
