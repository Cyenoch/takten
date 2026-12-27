# Tasks

## 1. Spatial source activity

- [x] 1.1 Reproduce idle eviction during repeated spatial reads and after a pause. Add a real collector check with an idle control.
- [x] 1.2 Refresh source activity on spatial reads and verify atlas, sky and environment reuse in two views on WebGL2 and WebGPU.
- [x] 1.3 Verify update, explicit unload, replacement, device recovery and teardown. Compare steady and forced collections in Suncrest.
- [x] 1.4 Replay a screenshot after the idle interval, collect unused images and check the next frame on WebGL2 and WebGPU.
- [x] 1.5 Cover scheduled collection after a pause with split views, a preceding named target and a split screenshot. Verify idle release within the same presentation, explicit cleanup and standalone Pixi renders.
