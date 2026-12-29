# Tasks

## 1. Views and local emission

- [x] 1.1 Provide common orthographic and perspective cluster selection with bounded storage and exact-reference tests.
- [ ] 1.2 Integrate WebGL2 and WebGPU lighting, small views, layers, sparse and dense coverage and device diagnostics.
- [x] 1.3 Support native local light selection and clustered shading, including transparent and animated receivers.

## 2. Visibility and shadows

- [x] 2.1 Expose authored occlusion intent, enforce meaningful bounds and distinguish suppressed direct light from optional detail.
- [ ] 2.2 Cache stationary shadow work and refresh moving and removed occluders on both browser backends.
- [x] 2.3 Implement native local projections, offscreen caster selection and cache lifecycle.
- [ ] 2.4 Check room openings, floors, cutaway policy, moving characters, multiple views and restoration.

## 3. Indirect lighting

- [x] 3.1 Provide a validated probe volume and offline diffuse integration with geometric visibility and reproducible inputs.
- [x] 3.2 Apply indirect irradiance and rejection on all supported devices. Exercise removal, replacement and lightmap precedence.

## 4. Authoring and measurement

- [ ] 4.1 Surface per-view lighting evidence in the editor and CLI, including shadow and probe decisions and unavailable timing.
- [ ] 4.2 Verify real pixel coverage and measure fixed-exposure scenes in both closed and open environments, including hot and cold runs.
- [ ] 4.3 Update authoring documentation, validate the source and packages, run independent reviews and resolve findings.
