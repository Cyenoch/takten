## 1. Spatial lighting

- [x] 1.1 Use bounded local light arrays on WebGPU and preserve the per-light shadow path. Verify the full, empty and restored views with `spatial-scene-local-lights`, including WebGPU pipeline counts and uncapped directional and hemisphere contributions.
- [x] 1.2 Stabilize material lighting order and cascade uniforms. Verify depth target retirement, restored shadows, multiple cameras and device replacement with the spatial shadow pixel suites. Confirm identical terrain shader source and pipeline descriptors before and after the directional shadow transition.

## 2. Integration

- [x] 2.1 Run the spatial WebKit pixel suites on WebGPU and WebGL2 and compare matched high-tier game frames, projection data and simulation hashes.
- [x] 2.2 Run the web release entry in ephemeral WebKit views. Report frame intervals, synchronous API returns, asynchronous completion and actual variant coverage separately, including remaining first-use costs.

## Verification

- On macOS WebKit, the spatial pixel suites passed 325 WebGPU and 320 WebGL2 checks. Switching already-used local light types created zero new WebGPU render pipelines. Restoring cascades introduced zero new shader sources, down from four. The Three, render graph and diagnostic suites passed 105 tests.
- Across eight 1280 × 720 high-tier game frames, 24 of 7,372,800 pixels changed by one channel level at most. All simulation hashes and camera data matched.
- The seed-42 instrumented web release route used two terrain pipeline descriptors, down from 26. The default release input window still had a 1,495 ms interval on the candidate run. Machine shader cache state was uncontrolled and no GPU queue waits were added to the frame measurements.
