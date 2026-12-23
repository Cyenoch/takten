# Joint3D

Component of @takten/physics3d.

Connect two distinct bodies through JointBodyA3D and JointBodyB3D. Anchors are local to each body.

An entity with it also needs [JointBodyA3D](JointBodyA3D.md) and [JointBodyB3D](JointBodyB3D.md).

## Fields

- `type`: one of `"fixed"`, `"prismatic"`, `"revolute"`, `"spherical"`. Default: `"fixed"`.
- `ax` (Anchor A X): number in m. Default: `0`.
- `ay` (Anchor A Y): number in m. Default: `0`.
- `az` (Anchor A Z): number in m. Default: `0`.
- `bx` (Anchor B X): number in m. Default: `0`.
- `by` (Anchor B Y): number in m. Default: `0`.
- `bz` (Anchor B Z): number in m. Default: `0`.
- `axisX`: number. Default: `0`. Only has an effect if `type` is `"revolute"` or `"prismatic"`. Local hinge or slider axis.
- `axisY`: number. Default: `1`. Only has an effect if `type` is `"revolute"` or `"prismatic"`.
- `axisZ`: number. Default: `0`. Only has an effect if `type` is `"revolute"` or `"prismatic"`.
- `aqx` (Frame A X): number. Default: `0`. Only has an effect if `type` is `"fixed"`. Local frame on the first body for a fixed joint.
- `aqy` (Frame A Y): number. Default: `0`. Only has an effect if `type` is `"fixed"`.
- `aqz` (Frame A Z): number. Default: `0`. Only has an effect if `type` is `"fixed"`.
- `aqw` (Frame A W): number. Default: `1`. Only has an effect if `type` is `"fixed"`.
- `bqx` (Frame B X): number. Default: `0`. Only has an effect if `type` is `"fixed"`. Local frame on the second body for a fixed joint.
- `bqy` (Frame B Y): number. Default: `0`. Only has an effect if `type` is `"fixed"`.
- `bqz` (Frame B Z): number. Default: `0`. Only has an effect if `type` is `"fixed"`.
- `bqw` (Frame B W): number. Default: `1`. Only has an effect if `type` is `"fixed"`.
- `limited`: true or false. Default: `false`. Only has an effect if `type` is `"revolute"` or `"prismatic"`. Bound rotation in radians or translation in metres.
- `min`: number. Default: `0`. Only has an effect if `limited` is `true`.
- `max`: number. Default: `0`. Only has an effect if `limited` is `true`.
- `contactsEnabled`: true or false. Default: `false`.

### Drive

- `motor`: true or false. Default: `false`. Only has an effect if `type` is `"revolute"` or `"prismatic"`.
- `targetPosition`: number. Default: `0`. Only has an effect if `motor` is `true`.
- `targetVelocity`: number. Default: `0`. Only has an effect if `motor` is `true`.
- `stiffness`: number of at least 0. Default: `0`. Only has an effect if `motor` is `true`.
- `damping`: number of at least 0. Default: `0`. Only has an effect if `motor` is `true`.
- `maxForce`: number of at least 0. Default: `100`. Only has an effect if `motor` is `true`. Maximum motor force (N) or torque (N·m).

## Example

With the defaults:

```json
{
  "Joint3D": {},
  "JointBodyA3D": {
    "target": "door"
  },
  "JointBodyB3D": {
    "target": "body2"
  }
}
```
