# Tasks

## 1. Model admission

- [x] 1.1 Account for resolved texture storage and document each budget. Test exact capacity with distinct images, shared samplers, color roles and mip policies.
- [x] 1.2 Verify that a one-byte miss, failed decode and retained readers release the right reservations through the asset registry.
- [x] 1.3 Pack mixed vertex attributes once and document the import behavior. Verify normalized integer colors and floating-point positions through a packaged model and the default transfer limit.
- [x] 1.4 Share the geometry estimate across admission, transfers and diagnostics. Verify WebGPU alignment and expanded joint indices across recovery.
- [x] 1.5 Use the connected device for queued and in-flight loads. Verify WebGL2 fallback before and after drawing, held model revisions, reloads, failed recovery and disposal.
- [x] 1.6 Restore original vertex inputs for WebGL2 and verify a skinned draw after two WebGPU losses.

## 2. Integrated verification

- [x] 2.1 Check model catalogs against the default limits and compare actual WebGL2 and WebGPU texture allocations, recovery and disposal with the admission estimate. Run static checks and strict OpenSpec validation.
