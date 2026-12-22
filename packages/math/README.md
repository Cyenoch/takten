# `@takten/math`

Deterministic math for Takten: cross-engine bit-exact transcendental functions (`detSin`, `detCos`, `detAtan2`, `detHypot`, `detPow`, etc.), seeded PRNG, 2D vectors (`Vec2`), affine matrices (`Mat2d`), curves, and geometry helpers.

## Spatial math

`Vec3` holds `x, y, z`. A `Pose3D` adds a unit quaternion `qx, qy, qz, qw` and signed `scaleX, scaleY, scaleZ`. Coordinates are right-handed, +Y up and local −Z forward, with one unit per glTF meter. `Affine3D` has rows `m00…m03`, `m10…m13`, `m20…m23` and an implicit last row of (0, 0, 0, 1). Translation is in the last column.

```ts
import { affine3D } from "@takten/math";

const local = affine3D.fromTRS(affine3D.identity(), pose);
const world = affine3D.multiply(local, parent, local);
const point = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, world, vertex);
const inverse = affine3D.invert(affine3D.identity(), world);
const recovered = affine3D.decompose(affine3D.multiply(inverse, inverse, world));
```

- Operations with an `out` argument write to it, return it and allow in-place use. Column vectors transform in the order `parent × T × R × S × point`. Composition and inversion retain shear.
- `affine3D.normalizeRotation(pose)` normalizes the quaternion in place. `affine3D.interpolate(out, a, b, alpha)` linearly interpolates translation and scale. It follows the shorter quaternion arc by reversing the second sign when the dot product is negative. At an absolute dot product of at least `1 - 1e-6` it normalizes the linear blend.
- Inversion and decomposition reject bases with absolute determinant at most `1e-12` times the product of axis lengths. Decomposition puts a reflection on X and recomposes the result. A reconstruction error greater than `1e-9` times the respective axis length rejects that pose as shear.
- [gl-matrix](https://github.com/toji/gl-matrix/blob/v3.4.4/src/quat.js#L296-L330) and [wgpu-matrix](https://github.com/greggman/wgpu-matrix/blob/06c8d8c0f66779a2008e0697cc092fa3d9d2cfcf/src/quat-impl.ts#L316-L319) use host trigonometry for quaternion interpolation. Takten uses `detAtan2` and `detSin` so that the same replay samples match across engines.
