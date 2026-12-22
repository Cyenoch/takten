# Joint2D

Component of @takten/physics2d.

Connects two bodies. Lives on an entity of its own, related to them by `JointA` and `JointB`; build it with `addJoint`.
Destroying a body destroys its joints, destroying the joint entity separates the bodies.

Anchors belong on or near the bodies. A row of joints whose anchors are many times farther from the bodies than the
bodies are wide can gain speed on its own; so can bodies that slid that far apart without limits. Box2D throws when the
speed gets out of all bounds.

An entity with it also needs [JointA](JointA.md).

## Fields

- `kind`: one of `"distance"`, `"groove"`, `"prismatic"` (Slider), `"revolute"` (Hinge), `"weld"`. Default: `"revolute"`.
- `anchorAX`: number in px. Default: `0`. Where it holds each entity, relative to it; world coordinates on a side without an entity.
- `anchorAY`: number in px. Default: `0`.
- `anchorBX`: number in px. Default: `0`.
- `anchorBY`: number in px. Default: `0`.
- `axis`: angle in radians. Default: `0`. Only has an effect if `kind` is `"prismatic"` or `"groove"`. Prismatic and groove: direction of the axis relative to `a`, in radians.
- `restAngle`: angle in radians. Default: `0`. Only has an effect if `kind` is `"revolute"` or `"prismatic"` or `"weld"`. Rotation of `b` relative to `a` that counts as 0.
- `length`: number of at least 0 in px. Default: `0`. Only has an effect if `kind` is `"distance"`. Distance: what the spring or the rod keeps.
- `hertz` (Spring frequency): number of at least 0 in Hz. Default: `0`. Above 0 a spring with this many oscillations per second: of a distance joint around `length`, of a revolute one around angle 0, of a prismatic or groove one around position 0, of a weld in both position and angle. A body that turns about an anchor far from its centre of mass swings slower.
- `damping` (Spring damping): number of at least 0. Default: `1`. Of that spring. 0 swings forever, 1 comes to rest without overshooting.
- `limited`: true or false. Default: `false`. Only has an effect if `kind` is `"distance"` or `"revolute"` or `"prismatic"` or `"groove"`. Keeps the length (distance), angle (revolute) or position on the axis (prismatic, groove) in this range.
- `lower`: number. Default: `0`. Only has an effect if `limited` is `true`.
- `upper`: number. Default: `0`. Only has an effect if `limited` is `true`.
- `motorSpeed`: number. Default: `0`. Only has an effect if `kind` is `"revolute"` or `"prismatic"` or `"groove"`. Radians per second (revolute, groove) or units per second along the axis (prismatic).
- `motorMax` (Motor strength): number of at least 0. Default: `0`. Only has an effect if `kind` is `"revolute"` or `"prismatic"` or `"groove"`. Strongest torque (revolute, groove) or force (prismatic) of the motor; 0: no motor.
- `collide` (Bodies collide): true or false. Default: `false`. Whether the two bodies collide with each other.
- `breakForce`: number of at least 0. Default: `0`. The joint breaks, with a `JointBreak2D`, when it has to hold more than this; 0: never.
- `breakTorque`: number of at least 0. Default: `0`.
- `force`: number. Default: `0`. System state. Read only.
- `torque`: number. Default: `0`. System state. Read only.
- `state` (Solver data): object with up to 8 items in the order of their keys, each: number. Default: empty. System state. Read only.

## Example

With the defaults:

```json
{
  "Joint2D": {},
  "JointA": {
    "target": "door"
  }
}
```
