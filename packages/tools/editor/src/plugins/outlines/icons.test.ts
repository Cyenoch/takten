import { expect, test } from "bun:test";

import { iconOf } from "../../client/entityIcon";
import { entityIcons } from "./icons";

const icon = (components: Parameters<typeof iconOf>[1]) => iconOf(entityIcons, components);

test("Collider2D picks a distinct icon for each shape, static ground, platform and sensor", () => {
  const results = [
    icon({ Transform2D: {}, Collider2D: { shape: "box" } }),
    icon({ Transform2D: {}, Collider2D: { shape: "circle" } }),
    icon({ Transform2D: {}, Collider2D: { shape: "capsule" } }),
    icon({ Transform2D: {}, Collider2D: { shape: "polygon" } }),
    icon({ Transform2D: {}, Collider2D: { shape: "chain" } }),
    icon({ Transform2D: {}, Collider2D: { shape: "box", oneWay: true } }),
    icon({ Transform2D: {}, Collider2D: { shape: "box", isSensor: true } }),
  ];
  expect(results).toEqual([
    "colliderBox",
    "colliderCircle",
    "colliderCapsule",
    "colliderPolygon",
    "staticGround",
    "platform",
    "trigger",
  ]);
  expect(new Set(results).size).toBe(results.length);
  expect(icon({ Collider2D: { shape: "segment" } })).toBe("staticGround");
  expect(icon({ Collider2D: { shape: "loop" } })).toBe("staticGround");
  expect(icon({ RigidBody2D: { type: "static" } })).toBe("staticGround");
});

test("variants of lights, occluders, primitives and sprite modifiers pick distinct icons", () => {
  expect(icon({ PointLight2D: { range: 150 } })).toBe("light");
  expect(icon({ PointLight2D: { range: 150, cone: Math.PI * 2 } })).toBe("light");
  expect(icon({ PointLight2D: { range: 150, cone: 1.2 } })).toBe("spotLight");

  expect(icon({ LightOccluder2D: { pointCount: 4 } })).toBe("occluder");
  expect(icon({ LightOccluder2D: { closed: false, pointCount: 2 } })).toBe("occluderStroke");

  expect(icon({ Sprite: {} })).toBe("sprite");
  expect(icon({ Sprite: {}, NineSlice: {} })).toBe("nineSlice");
  expect(icon({ Sprite: {}, TilingSprite: {} })).toBe("tilingSprite");
  expect(icon({ Sprite: {}, TilingSprite: {}, Parallax: {} })).toBe("parallax");

  expect(icon({ Primitive2D: { kind: "rect" } })).toBe("primitiveRect");
  expect(icon({ Primitive2D: { kind: "ellipse" } })).toBe("primitiveEllipse");
  expect(icon({ Polygon2D: {} })).toBe("polygon");
  expect(icon({ Line2D: {} })).toBe("line");
});

test("ray cast, shape cast, nav obstacle, nav link, path, camera and camera zone all differ", () => {
  const results = [
    icon({ RayCast2D: {} }),
    icon({ ShapeCast2D: {} }),
    icon({ NavObstacle: {} }),
    icon({ NavLink: {} }),
    icon({ PathFollow: {} }),
    icon({ Camera2D: {} }),
    icon({ CameraZone: {} }),
    icon({ AudioSource2D: {} }),
    icon({ AudioListener2D: {} }),
    icon({ Text2D: {} }),
  ];
  expect(new Set(results).size).toBe(results.length);
});

test("a helper component does not hide what the entity is", () => {
  expect(icon({ Sprite: {}, VisibilityNotifier: {} })).toBe("sprite");
  expect(icon({ Sprite: {}, CameraTarget: {} })).toBe("sprite");
});
