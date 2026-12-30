# Tasks

## 1. Allocate shadows per view

- [x] 1.1 Capture isolated walls at each tier, then add 16, 32 and 64 hidden lights respectively. Preserve the failing and control pixel coordinates in the backend fixtures.
- [x] 1.2 Filter contributing layers before ranking and document tie and cache rules. Reverse two cameras and a minimap, toggle a door and compare to isolated results.

## 2. Unify coverage

- [x] 2.1 Reproduce the transparent-shader foreground against hidden and alpha-zero controls at both sample points. Confirm the affected tiers on WebGL2 and WebGPU.
- [x] 2.2 Share coverage semantics and document shader inputs. Check masked, rotated, mirrored and fractional edges over normal maps within one channel unit against the ordered reference.

## 3. Exercise a real room

- [x] 3.1 Repeat the wall and foreground tests through device recreation and split targets. Verify production lighting in Eggsplode and record render cost, layer isolation and identical gameplay hashes.

The WebGL2 and WebGPU `light-coverage` suites each passed 42 checks, including recovery, opposing cameras, a separate minimap and door changes. An empty first layer with transparent or black clear previously raised the shadow sample from 16 to 218. Outward-facing spotlights raised it from 16 to 137. Both now preserve 16. A nonblack opaque background still receives light. Two overlapping opaque members of one half-opacity group match a single member, including a material over a plain sprite.

The `work-surface-crowd` fixture put 4,096 transparent materials over one lit normal floor. The original surface meshes took 4,101 calls in WebGL2 and overflowed the WebGPU local uniform batch. Both backends now take six calls and match the isolated floor pixel for pixel. Alternating ordinary sprites with independent programs took 8,194 calls, versus six when the program opted into mixed draws. Both matched the same visible-sprite reference.

At high quality the 1280 × 720 `perf-coverage` fixture measured four draws for an ordinary foreground and six for a sampled cutout. Mean CPU time was 0.07 / 0.15 ms on WebGL2 and 0.08 / 0.12 ms on WebGPU. WebGPU pass timestamps averaged 0.13 / 0.14 ms. WebGL2 GPU timing was unavailable. Eggsplode excludes Light2D from its production runtime. The ordinary battle reproduces the same game hashes, while the lit production-room check remains open.

## Acceptance decision

The project owner waived the remaining acceptance runs for archival. Both render backends passed the isolated coverage checks. Eggsplode excludes the lighting plugin, so its live combat lighting cost is unmeasured.
