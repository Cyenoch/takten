# Tasks

## 1. Displayed view ownership

- [x] 1.1 Extend camera selection and the rendered rectangle helper with explicit World, full entity and destination. Test matching numeric IDs across Worlds, released textures and primary-view defaults.
- [x] 1.2 Publish the last successful target sample from the actual render pass. Verify preparation, held redraws and failed or skipped passes preserve the image's pick ray and do not consume pending input.
- [x] 1.3 Expose an explicit provisional 2D view using the existing camera projection. Check first-frame viewport-local pixels and visible corners against an identical draw with rotation, safe areas and split offsets. Document missing-view behavior.

## 2. Follow, orbit and transitions

- [x] 2.1 Register rig authoring and local controls beside Camera3D. Drive two seats and a portrait texture, checking yaw, pitch, radius, aspect, target loss, slot reuse and malformed limits.
- [x] 2.2 Resolve the sampled rigid subject, pivot and desired pose once per frame. Verify teleport, reparent, same-tick restore, scaled hold, single-step and real-time recovery at different display rates.
- [x] 2.3 Add transition clocks to both dimensions and interpolate compatible 3D lenses and poses. Exercise interrupted blends, equivalent quaternion signs, 2D bounds and shake, implicit real-time 2D timing and incompatible cuts.
- [x] 2.4 Document input routing and shot configuration. Run a recorded action through a blended split viewport and confirm the same action and step hashes headlessly.

## 3. Obstruction and inspection

- [x] 3.1 Integrate optional committed shape queries. Sweep the near volume for perspective and orthographic shots and check the corner-only wall at two aspects and during a switch.
- [x] 3.2 Constrain immediately and restore distance with the selected clock. Verify sensor and body exclusions, a returning door, zero travel, pre-commit and blocked-origin diagnostics with a finite fallback.
- [x] 3.3 Add rig audition and shot evidence to the spatial editor. Compare a full-resolution game frame and preview, then confirm local orbit, exit and one undo preserve independent editor navigation.

## 4. Game adoption

- [x] 4.1 Replace generic position arithmetic in `examples/physics3d/src/renderer.ts` while retaining its authored lead and framing. Verify landscape and portrait delivery and orbit by the lift gate.
- [x] 4.2 Adopt addressed and provisional views in Eggsplode `src/game/fx/camera.ts`. Remove manual view scanning and axis-aligned fallback projection. Verify `cameraView.test.ts` and `fx/camera.test.ts` plus the first-frame HUD in shared and split play.
- [x] 4.3 Run headless, Web, desktop and simulated mini-game replays. Compare actions, hashes, visible projection, rays and capture through a held target and measure query counts. Run `bun run check` and strict OpenSpec validation.
