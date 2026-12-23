# Camera rig verification

## Review regressions, 2026-12-23

### Closed door in the static viewport

Run `bun test src/client/viewport/cameraPreview.test.ts` from `packages/tools/editor`. The test compiles a scene, spawns it in separate preview and game Apps and applies document patches through the edit viewport's scene pipeline. Both use Rapier 0.21.0 and the headless renderer.

The requested eye is 6 m from the pivot. A fixed door at Z = 3 m has a child panel with half-depth 0.1 m. The rig has a 0.03 m margin. The subject's own collider and a closer sensor are excluded.

| Sample                              | Result      | Distance |
| ----------------------------------- | ----------- | -------: |
| Game before first commit            | uncommitted |      6 m |
| Game at step 1                      | constrained |   2.87 m |
| Static preview, 30 draws at step 0  | constrained |   2.87 m |
| Door translated 10 m sideways       | clear       |      6 m |
| Original document restored by patch | constrained |   2.87 m |

Before the fix the static preview reported `uncommitted`. The regression checks the hit collider, unchanged World hash across draws, independent game result and absent simulation step on the preview shot. It also checks preview rays and overlaps across edits.

### Held texture and orbit ownership

Run `bun test packages/features/camera/src/rig3d.test.ts` from the repository root. A 5 m orbit camera queues a quarter turn after the first draw to a texture with `everyFrames: 0`. Before the fix the next draw retained that turn across all three discontinuities.

| Change before redraw                 | Previous eye (X, Z) | Verified eye (X, Z) |
| ------------------------------------ | ------------------- | ------------------- |
| Restore snapshot at the same tick    | (5, 0)              | (0, 5)              |
| Bind a replacement subject at X = 50 | (55, 0)             | (50, 5)             |
| Snap the subject to X = 50           | (55, 0)             | (50, 5)             |

An uninterrupted hold retains the gesture through preparation, a failed draw and a skipped draw. A separate presentation camera snap discards the old yaw and accumulates two fresh distance deltas before the next draw, yielding (0, 8).

### Coverage

These tests exercise the published camera pose, real physics queries and edit-time scene patches with Bun 1.5.0. Native viewport screenshots, browser and simulator runs, cross-host replay and the repository-wide check are outside this regression pass.

## Integrated delivery and query counts

In Eggsplode, the shared and split layouts projected the HUD during the director’s after-views callback. After rotating the camera, the projected point matched the canvas pass drawn later in the same frame. The original mismatch was 86.25 and 63.12 logical pixels respectively. A second regression sends an explosion in the frame that changes a two-player surface from 1500 × 1200 to 1488 × 1200. Both views now evaluate visibility and projection after the layout changes. The next frame receives no duplicate shockwave.

The 432-step Sunshift patrol matched the recorded state at every step in Chrome, the desktop WebView, the CLI, the built server and the two simulated mini-game hosts. The desktop route captured the pier, gate, lift, roof and beacon and completed the restart interaction. The separate orbit, portrait and editor checks covered local gestures and a held target. See the [patrol measurements](../2026-12-23-add-navigation3d/verification.md#sunshift-patrol).

A counter around the real Rapier service measured 30 box sweeps and zero overlap calls across 30 closed-door preview draws. The 200 × 400 texture test measured one sweep on its first draw, 30 during 30 held frames and one on refresh. The displayed view retained its original identity throughout the hold. Picking the center gave an origin at Z = 2.87000012 m and direction (0, 0, −1). Holding a texture saves a render pass but still evaluates the camera constraint during preparation.
