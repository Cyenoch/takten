# Tasks

## 1. Explain draw boundaries

- [x] 1.1 Extend the pixel work checks with contiguous, every-eighth, two-source and deliberately incompatible cases. Correlate counters with actual backend submissions.
- [x] 1.2 Publish split records with entity, texture, material and view identity. Verify capacity, blend, mask and destination barriers in the inspector and document reason codes.

## 2. Reduce avoidable breaks

- [x] 2.1 Implement the common material family and multi-texture binding limits. Verify the 32- and 8-draw overhead ceilings on both backends and profile mobile slot limits.
- [x] 2.2 Add measured atlas planning with sampling and residency constraints. Repack and reload a fixture, compare bytes, pivots, edge pixels and upload totals and document opt-in use.
- [x] 2.3 Exercise intersecting Y-sorted alpha, arbitrary programs, additive layers and clipping through device loss. Compare reference images and all treatment parameters.

## 3. Validate production cost

- [x] 3.1 Migrate applicable Eggsplode occlusion paths and measure five matched runs. Check the 5% P95 guard, report unmeasured GPU costs explicitly and verify no dropped effects or hidden objects.

The paired WebKit WebGL2 fight used high quality, 1280 × 720 at DPR 2, seed 1, one player and the iron greatsword. Five 600-frame runs per build covered steps 330–930. CPU P95 was 4/3/3/3/3 ms before and 3/3/3/3/3 ms after. Median change was 0% against a 5% limit. GPU timing was unavailable. All ten runs finished at hash `fb80523a` with six kills and five hits. Draw P95 was 34, visible P95 was 32 and peak visibility was 37 throughout. Visibility varied at five frame indices across baseline repeats. For every candidate frame, at least one baseline repeat at the same index matched the step, visible count, draw count, pass count, per-pass draws and ordered break records (pass, index, reason and detail). All 3,000 candidate frames matched. The recorded fight made zero submissions of the retained occlusion material. Its seven Eggsplode tests passed. A separate WebGL2 and WebGPU replay used that exported shader with ordinary sprites, partial and whole-object fades, elliptical radii and feathering. Mixed submission reduced seven calls to one. Centre samples at zero, half and full fade were 255, 178 and 102. Both paths matched within one channel unit and survived device recreation.

## Acceptance decision

The project owner waived the remaining acceptance runs for archival. Five matched desktop runs and a separate replay of the exported shader passed. The fight recorded zero occlusion submissions. Production occlusion timing and device GPU cost remain unmeasured.
