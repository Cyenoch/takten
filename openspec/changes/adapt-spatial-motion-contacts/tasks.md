# Tasks

## 1. Solve and inspect contacts

- [x] 1.1 Add support-relative plants, weighted pinning, stride and rigid target warping to the shared pose pass. Document model-space inputs and test foot roll, auxiliary bones, a moving prop and an unreachable plant.
- [x] 1.2 Add bounded probe clearance and end-of-pass contact measurements. Test locked and obstructed tools, partial release, repeated previews and conflicting adjustments. Document the measured error and coverage limits.

## 2. Integrate playback

- [x] 2.1 Resolve current partner joints and manage presentation inputs through existing animation playback. Verify held and interrupted poses, different spawn orders, invalid targets, restore, sockets, extraction and controller removal. Document simulation and presentation lifetimes.
- [x] 2.2 Rebuild dependent poses after runtime resources restore. Verify direct and history restores, failure propagation and replay with a late-registered support cache before any socket read.
- [x] 2.3 Use committed playheads for late restarts with and without partner contacts. Verify next-step hits, hashes and uninterrupted display interpolation.

## 3. Migrate and verify

- [ ] 3.1 Drive stair, pickup, latch and paired guard actions from contact data in the consuming project. Verify the public runtime with changed treads, grip height, prop dimensions and actor separation, including audio alignment and inspection.
- [ ] 3.2 Record headless integration, restore and scene-change results, CPU and memory measurements, source package checks and strict validation in a verification report.
