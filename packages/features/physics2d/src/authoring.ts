import {
  componentFieldValue,
  defineBuiltinAuthoring,
  definePreset,
  fixedArrayEntries,
  fixedArrayIndex,
  isObject,
  migrateListCounts,
  type ComponentType,
  type JsonObject,
  type JsonValue,
} from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { Area2D, AreaMode } from "./areas";
import { RayCast2D, ShapeCast2D } from "./casts";
import { CharacterMotor2D } from "./motor";
import {
  BodyType,
  CharacterController2D,
  Collider2D,
  MAX_POLYGON_VERTICES,
  PlatformLeave,
  RigidBody2D,
  ShapeKind,
  SurfaceVelocity2D,
  Velocity2D,
} from "./components";
import { Joint2D, JointA, JointB, JointKind } from "./joints";
import { driveCopies, DrivePhase2D, DriveSource2D, KinematicDrive2D } from "./drive";
import { Hulls, InvalidGeometry2D, partCount } from "./queries/hulls";

const damping = { min: 0, step: 0.1 };
const length = { min: 0, unit: "px" };
const speedX = { unit: "px/s", title: { "zh-CN": "速度 X", en: "Velocity X" } };
const speedY = { unit: "px/s", title: { "zh-CN": "速度 Y", en: "Velocity Y" } };
const angular = { unit: "rad/s", title: { "zh-CN": "角速度", en: "Angular velocity" } };
const state = { state: true } as const;
/** Collider layers, named by the project; every mask over them uses this list. */
const layers = { names: "physics", bits: true } as const;

const convex = {
  circle: ShapeKind.Circle,
  box: ShapeKind.Box,
  capsule: ShapeKind.Capsule,
  polygon: ShapeKind.Polygon,
  segment: ShapeKind.Segment,
};
export const colliderShapes = { ...convex, chain: ShapeKind.Chain, loop: ShapeKind.Loop };
const convexTitles = {
  circle: { "zh-CN": "圆形" },
  box: { "zh-CN": "矩形" },
  capsule: { "zh-CN": "胶囊" },
  polygon: { "zh-CN": "多边形" },
  segment: { "zh-CN": "线段" },
};
const forShapes = (...values: readonly string[]) => ({
  onlyFor: { field: "shape", values },
});
const size = {
  radius: { ...length, ...forShapes("circle", "capsule", "segment") },
  halfWidth: { ...length, ...forShapes("box"), title: { "zh-CN": "半宽" } },
  halfHeight: { ...length, ...forShapes("box", "capsule"), title: { "zh-CN": "半高" } },
} as const;
const vertices = (...shapes: readonly string[]) => ({
  vertexCount: {
    min: 0,
    max: MAX_POLYGON_VERTICES,
    title: { "zh-CN": "顶点数" },
    countOf: { field: "vertices", size: 2 },
    ...forShapes(...shapes),
  },
  vertices: { ...forShapes(...shapes), title: { "zh-CN": "顶点" }, unit: "px" },
});
const cast = {
  targetX: { unit: "px", title: { "zh-CN": "终点 X", en: "End X" } },
  targetY: { unit: "px", title: { "zh-CN": "终点 Y", en: "End Y" } },
  layers: { ...layers, title: { "zh-CN": "检测的层" } },
  sensors: { title: { "zh-CN": "检测触发区域", en: "Hit sensors" } },
  hitOwnBody: { advanced: true, title: { "zh-CN": "检测自身刚体" } },
  fraction: { ...state, title: { "zh-CN": "命中距离比例", en: "Hit fraction" } },
} as const;
const areaMode = {
  enum: {
    off: AreaMode.Off,
    combine: AreaMode.Combine,
    "combine-replace": AreaMode.CombineReplace,
    replace: AreaMode.Replace,
    "replace-combine": AreaMode.ReplaceCombine,
  },
  enumTitles: {
    off: { "zh-CN": "不改变" },
    combine: { "zh-CN": "叠加" },
    "combine-replace": { "zh-CN": "叠加，忽略更低优先级", en: "Combine, ignore lower" },
    replace: { "zh-CN": "替换", en: "Replace all" },
    "replace-combine": { "zh-CN": "替换，再叠加更低优先级", en: "Replace, combine lower" },
  },
};
const forAreas = (field: string) => ({
  onlyFor: { field, values: Object.keys(areaMode.enum).filter((mode) => mode !== "off") },
});
const onlyIf = (field: string, value: boolean) => ({ onlyFor: { field, values: [value] } });
/** Forces and collisions do not move other bodies, and those never sleep. */
const dynamic = { onlyFor: { field: "type", values: ["dynamic"] } };
const forJoints = (...values: readonly string[]) => ({ onlyFor: { field: "kind", values } });

/** Stored points. The first and last of an open chain describe adjacent edges. */
const segmentVertices = { min: 2, max: 2, initial: { p0x: -32, p1x: 32 } };
const chainVertices = {
  min: 4,
  max: MAX_POLYGON_VERTICES,
  initial: { p0x: -96, p1x: -32, p2x: 32, p3x: 96 },
};
const closedVertices = {
  min: 3,
  max: MAX_POLYGON_VERTICES,
  initial: { p0y: -32, p1x: 32, p1y: 32, p2x: -32, p2y: 32 },
};

export function colliderVertices(
  shape: JsonValue,
): { readonly min: number; readonly max: number; readonly initial: JsonObject } | undefined {
  switch (shape) {
    case "segment":
      return segmentVertices;
    case "chain":
      return chainVertices;
    case "polygon":
    case "loop":
      return closedVertices;
    default:
      return undefined;
  }
}

const outline = new Hulls(1);

/** Check the stored outline in ECS order and precision, including the closing edge of a loop. */
function vertexError(
  type: ComponentType,
  collider: JsonObject,
  shape: JsonValue,
): string | undefined {
  const limits = colliderVertices(shape);
  if (!limits) return undefined;
  const count = Number(componentFieldValue(type, collider, "vertexCount"));
  if (count < limits.min || count > limits.max) {
    const expected = limits.min === limits.max ? limits.min : `${limits.min} to ${limits.max}`;
    return `a ${shape} needs ${expected} vertices, got ${count}`;
  }
  const list = type.fields.get("vertices");
  if (list?.kind !== "list" || !isObject(collider.vertices)) return "missing collider vertices";
  const entries = fixedArrayEntries(list, collider.vertices, 2 * count);
  if (typeof entries === "string") return entries;
  const source = {
    shape: colliderShapes[shape as keyof typeof colliderShapes],
    vertices: Float32Array.from(entries, ([, value]) => Number(value)),
    vertexCount: count,
    base: 0,
    radius: 0,
    halfWidth: 0,
    halfHeight: 0,
    offsetX: 0,
    offsetY: 0,
  };
  try {
    const parts = partCount(source.shape, count);
    for (let part = 0; part < parts; part++) outline.set(0, source, 0, 0, 0, null, part);
  } catch (cause) {
    if (!(cause instanceof InvalidGeometry2D)) throw cause;
    return cause.message;
  }
  return undefined;
}

/** Extend an open chain or split the closing edge without changing existing point IDs. */
export function appendColliderVertex(
  type: ComponentType,
  colliders: readonly JsonObject[],
): JsonObject | null {
  // The inspector only offers an addition for a shared point list. A convex
  // split also works for loops and chains, and a loop split works for chains.
  const byShape = new Map(
    colliders.map((item) => [componentFieldValue(type, item, "shape"), item]),
  );
  const collider = byShape.get("polygon") ?? byShape.get("loop") ?? byShape.get("chain");
  if (!collider || byShape.has("segment")) return null;
  const shape = componentFieldValue(type, collider, "shape");
  const limits = colliderVertices(shape);
  const count = Number(componentFieldValue(type, collider, "vertexCount"));
  const list = type.fields.get("vertices");
  const items = collider.vertices;
  if (
    !limits ||
    count < limits.min ||
    count >= limits.max ||
    list?.kind !== "list" ||
    !isObject(items)
  )
    return null;
  const entries = fixedArrayEntries(list, items, count * 2);
  if (typeof entries === "string") return null;
  const tail = entries.at(-1)![0];
  const positional = fixedArrayIndex(tail) !== undefined;
  const xKey = positional ? `slot-${2 * count}` : tail + "_x";
  const yKey = positional ? `slot-${2 * count + 1}` : tail + "_y";
  const coordinate = (index: number) => Math.fround(Number(entries.at(index)![1]));
  const x = coordinate(-2),
    y = coordinate(-1);
  const candidate = (px: number, py: number, base = items) => {
    if (!Number.isFinite(Math.fround(px)) || !Number.isFinite(Math.fround(py))) return null;
    const vertices = { ...base, [xKey]: Math.fround(px), [yKey]: Math.fround(py) };
    return vertexError(type, { vertices }, shape) ? null : vertices;
  };
  if (shape === "chain") {
    if (x !== coordinate(-4) || y !== coordinate(-3)) {
      return candidate(2 * x - coordinate(-4), 2 * y - coordinate(-3));
    }
    // A free end repeats its last point. Extend the last real edge and
    // keep the new endpoint repeated as its own neighbour.
    const nx = Math.fround(2 * x - coordinate(-6));
    const ny = Math.fround(2 * y - coordinate(-5));
    return candidate(nx, ny, { ...items, [entries.at(-2)![0]]: nx, [tail]: ny });
  }
  const dx = coordinate(0) - x,
    dy = coordinate(1) - y;
  const mx = x + dx / 2,
    my = y + dy / 2;
  if (shape === "loop") return candidate(mx, my);
  // Move outwards from the closing edge. Shallow corners limit the offset
  // to a fraction of the edge length. Stop at the stored midpoint precision.
  const side = dx * (coordinate(3) - y) - dy * (coordinate(2) - x);
  for (let scale = side > 0 ? 0.25 : -0.25; scale !== 0; scale /= 2) {
    const px = Math.fround(mx + dy * scale),
      py = Math.fround(my - dx * scale);
    const vertices = candidate(px, py);
    if (vertices) return vertices;
    if (px === Math.fround(mx) && py === Math.fround(my)) break;
  }
  return null;
}

/** Fields to change together when selecting a new collider shape. Keep every usable dimension. */
export function colliderShapeFields(
  type: ComponentType,
  collider: JsonObject,
  shape: JsonValue,
): JsonObject {
  const fields: Record<string, JsonValue> = { shape };
  const limits = colliderVertices(shape);
  if (limits && vertexError(type, collider, shape)) fields.vertices = limits.initial;
  // A segment may have zero radius and a capsule may have zero half-height.
  const positive =
    shape === "box"
      ? ["halfWidth", "halfHeight"]
      : shape === "circle" || shape === "capsule"
        ? ["radius"]
        : [];
  for (const field of positive) {
    if (componentFieldValue(type, collider, field) === 0)
      fields[field] = type.fields.get(field)!.default;
  }
  return fields;
}

/**
 * A joint in a document is written as the component stores it: anchors, axis and rest angle relative to the bodies, and
 * the length of a distance joint. `addJoint` computes these from world positions.
 */
export const authoring = defineBuiltinAuthoring({
  validateResolved(entities, registry, report) {
    const type = registry.get("Collider2D")!;
    const copied = driveCopies<string>(
      (id) => {
        const parent = entities.get(id)?.parent;
        return parent && entities.get(parent)?.components.Transform2D ? parent : null;
      },
      (id) => {
        const driver = entities.get(id)?.components.KinematicDrive2D?.driver;
        return typeof driver === "string" ? driver : null;
      },
    );
    for (const [writer, { components }] of entities) {
      const copy = components.CopyTransform;
      if (!components.Transform2D || typeof copy?.target !== "string") continue;
      if (copy.position === false && copy.rotation === false && copy.scale === false) continue;
      copied.add(copy.target, writer, copy.global !== false);
    }
    for (const [id, { components }] of entities) {
      if (components.CharacterMotor2D) {
        const velocity = components.Velocity2D;
        if (
          !components.CharacterController2D ||
          !components.Transform2D ||
          !velocity ||
          components.RigidBody2D?.type !== "kinematic"
        )
          report(
            id,
            "CharacterMotor2D",
            "",
            "expected a kinematic CharacterController2D with Transform2D and Velocity2D",
          );
        if (velocity && (velocity.vx || velocity.vy))
          report(id, "CharacterMotor2D", "", "Velocity2D conflicts with CharacterMotor2D steering");
      }
      const drive = components.KinematicDrive2D;
      if (drive) {
        const error = (message: string) =>
          report(id, "KinematicDrive2D", "driver", `platform "${id}": ${message}`);
        const driver = typeof drive.driver === "string" ? entities.get(drive.driver) : undefined;
        const velocity = components.Velocity2D;
        if (
          !components.Transform2D ||
          !velocity ||
          components.RigidBody2D?.type !== "kinematic" ||
          entities.get(id)!.parent
        )
          error("needs a root kinematic RigidBody2D with Transform2D and Velocity2D");
        if (
          (components.Transform2D?.scaleX ?? 1) !== 1 ||
          (components.Transform2D?.scaleY ?? 1) !== 1
        )
          error("needs a unit-scale Transform2D");
        if (velocity && (velocity.vx || velocity.vy || velocity.angular))
          error("conflicting Velocity2D writer");
        if (copied.sources.has(id)) error("conflicting CopyTransform writer");
        for (const writer of ["CharacterController2D", "PathFollow", "RootMotion2D"])
          if (components[writer]) error(`conflicting ${writer} writer`);
        if (!driver?.components.Transform2D)
          error(`expected a simulation driver with Transform2D, got ${drive.driver}`);
        else {
          const source = driver.components;
          if (source.PathFollow && drive.source !== "path")
            error(`driver "${driver.id}" has a conflicting PathFollow writer`);
          if (source.RootMotion2D && drive.source !== "clip")
            error(`driver "${driver.id}" has a conflicting RootMotion2D writer`);
          if (drive.source === "path" && !source.PathFollow)
            error(`driver "${driver.id}" needs PathFollow`);
          if (drive.source === "clip" && (!source.RootMotion2D || !source.AnimationPlayer?.clip))
            error(`driver "${driver.id}" needs simulation RootMotion2D and AnimationPlayer.clip`);
          for (let at = driver; ;) {
            if (at.id === id) {
              error(`driver "${driver.id}" creates an ancestry cycle`);
              break;
            }
            const t = at.components.Transform2D;
            if (!t || (t.scaleX ?? 1) !== 1 || (t.scaleY ?? 1) !== 1 || at.components.RigidBody2D)
              error(`driver "${driver.id}" needs a rigid frame without a body at "${at.id}"`);
            if (!at.parent) {
              if (copied.feedsBack(id, driver.id))
                error(`driver "${driver.id}" creates a CopyTransform cycle`);
              break;
            }
            at = entities.get(at.parent)!;
          }
        }
      }
      const collider = components.Collider2D;
      if (!collider) continue;
      const shape = componentFieldValue(type, collider, "shape");
      const problem = vertexError(type, collider, shape);
      if (problem) report(id, "Collider2D", "vertices", problem);
    }
  },
  internal: ["CharacterSlide2D"],
  relations: [
    [JointA, { title: { "zh-CN": "关节实体 A" } }],
    [JointB, { optional: true, title: { "zh-CN": "关节实体 B" } }],
  ],
  components: [
    [
      KinematicDrive2D,
      {
        title: { "zh-CN": "运动学平台驱动", en: "Kinematic platform drive" },
        fields: {
          driver: { title: { "zh-CN": "驱动实体", en: "Driver entity" } },
          source: {
            title: { "zh-CN": "运动来源", en: "Motion source" },
            enum: { pose: DriveSource2D.Pose, path: DriveSource2D.Path, clip: DriveSource2D.Clip },
            enumTitles: {
              pose: { "zh-CN": "实体位姿", en: "Entity pose" },
              path: { "zh-CN": "路径", en: "Path" },
              clip: { "zh-CN": "动画片段", en: "Animation clip" },
            },
          },
          place: { title: { "zh-CN": "直接放置", en: "Place directly" } },
          phase: {
            ...state,
            title: { "zh-CN": "驱动阶段", en: "Drive phase" },
            enumTitles: {
              released: { "zh-CN": "已解除驱动", en: "Released" },
              placing: { "zh-CN": "放置中", en: "Placing" },
              following: { "zh-CN": "跟随中", en: "Following" },
              holding: { "zh-CN": "保持位姿", en: "Holding pose" },
            },
            enum: {
              released: DrivePhase2D.Released,
              placing: DrivePhase2D.Placing,
              following: DrivePhase2D.Following,
              holding: DrivePhase2D.Holding,
            },
          },
          boundDriver: {
            ...state,
            title: { "zh-CN": "已绑定的驱动实体", en: "Bound driver entity" },
          },
          boundSource: {
            ...state,
            title: { "zh-CN": "已绑定的运动来源编号", en: "Bound motion source ID" },
          },
          sampleStep: { ...state, title: { "zh-CN": "采样步号", en: "Sample step" } },
          solvedStep: { ...state, title: { "zh-CN": "解算步号", en: "Solved step" } },
          targetX: {
            ...state,
            unit: "px",
            title: { "zh-CN": "目标位置 X", en: "Target position X" },
          },
          targetY: {
            ...state,
            unit: "px",
            title: { "zh-CN": "目标位置 Y", en: "Target position Y" },
          },
          targetRotation: {
            ...state,
            angle: true,
            title: { "zh-CN": "目标旋转角", en: "Target rotation" },
          },
          solvedX: {
            ...state,
            unit: "px",
            title: { "zh-CN": "解算后位置 X", en: "Solved position X" },
          },
          solvedY: {
            ...state,
            unit: "px",
            title: { "zh-CN": "解算后位置 Y", en: "Solved position Y" },
          },
          solvedRotation: {
            ...state,
            angle: true,
            title: { "zh-CN": "解算后旋转角", en: "Solved rotation" },
          },
          vx: { ...state, ...speedX },
          vy: { ...state, ...speedY },
          angular: { ...state, ...angular },
        },
      },
    ],
    [
      RigidBody2D,
      {
        title: { "zh-CN": "刚体" },
        fields: {
          type: {
            enum: {
              static: BodyType.Static,
              kinematic: BodyType.Kinematic,
              dynamic: BodyType.Dynamic,
            },
            enumTitles: {
              static: { "zh-CN": "静态" },
              kinematic: { "zh-CN": "运动学" },
              dynamic: { "zh-CN": "动态" },
            },
            title: { "zh-CN": "类型" },
          },
          mass: { ...dynamic, min: 0, title: { "zh-CN": "质量" } },
          linearDamping: { ...damping, ...dynamic, title: { "zh-CN": "线性阻尼" } },
          angularDamping: { ...damping, ...dynamic, title: { "zh-CN": "角阻尼" } },
          gravityScale: { ...dynamic, step: 0.1, title: { "zh-CN": "重力倍数" } },
          fixedRotation: { ...dynamic, title: { "zh-CN": "固定旋转" } },
          bullet: {
            ...dynamic,
            advanced: true,
            title: { "zh-CN": "高速防穿透", en: "Bullet (no tunnelling)" },
          },
          canSleep: { ...dynamic, advanced: true, title: { "zh-CN": "允许休眠" } },
          sleeping: { ...dynamic, advanced: true, title: { "zh-CN": "休眠中" } },
        },
      },
    ],
    [
      Velocity2D,
      {
        title: { "zh-CN": "速度" },
        fields: {
          vx: speedX,
          vy: speedY,
          angular,
        },
      },
    ],
    [
      Collider2D,
      {
        version: 2,
        migrations: { 1: migrateListCounts },
        title: { "zh-CN": "碰撞体" },
        fields: {
          shape: {
            enum: colliderShapes,
            enumTitles: {
              ...convexTitles,
              chain: { "zh-CN": "折线" },
              loop: { "zh-CN": "闭合折线", en: "Closed chain" },
            },
            title: { "zh-CN": "形状" },
          },
          ...size,
          ...vertices("polygon", "segment", "chain", "loop"),
          offsetX: { unit: "px" },
          offsetY: { unit: "px" },
          friction: {
            ...onlyIf("isSensor", false),
            min: 0,
            step: 0.05,
            title: { "zh-CN": "摩擦" },
          },
          restitution: {
            ...onlyIf("isSensor", false),
            min: 0,
            step: 0.05,
            title: { "zh-CN": "弹性", en: "Bounciness" },
          },
          density: { min: 0, step: 0.1, title: { "zh-CN": "密度" } },
          layer: { ...layers, title: { "zh-CN": "所在层" } },
          mask: { ...layers, title: { "zh-CN": "碰撞的层", en: "Collides with" } },
          isSensor: { title: { "zh-CN": "只检测不阻挡", en: "Sensor" } },
          oneWay: { title: { "zh-CN": "单向" } },
          oneWayMargin: {
            ...length,
            ...onlyIf("oneWay", true),
            advanced: true,
            title: { "zh-CN": "单向容差" },
          },
        },
      },
    ],
    [
      SurfaceVelocity2D,
      {
        title: { "zh-CN": "表面速度" },
        fields: {
          vx: speedX,
          vy: speedY,
          angular,
        },
      },
    ],
    [
      CharacterMotor2D,
      {
        title: { "zh-CN": "2D 角色运动", en: "2D character motor" },
        fields: {
          acceleration: { unit: "px/s²", title: { "zh-CN": "加速度", en: "Acceleration" } },
          braking: { unit: "px/s²", title: { "zh-CN": "制动减速度", en: "Braking deceleration" } },
          gravityScale: { title: { "zh-CN": "重力倍率", en: "Gravity scale" } },
          jumpSpeed: { unit: "px/s", title: { "zh-CN": "起跳速度", en: "Jump speed" } },
          releaseSpeed: {
            unit: "px/s",
            title: { "zh-CN": "松开跳跃键后的上升限速", en: "Rise speed limit on release" },
          },
          bufferSteps: { title: { "zh-CN": "跳跃输入缓冲步数", en: "Jump buffer steps" } },
          graceSteps: { title: { "zh-CN": "离地后允许起跳的步数", en: "Jump grace steps" } },
          yRatio: {
            title: { "zh-CN": "脚底椭圆高宽比", en: "Foot ellipse height-to-width ratio" },
          },
          cornerLimit: {
            unit: "px",
            title: { "zh-CN": "边角修正最大距离", en: "Maximum corner correction" },
          },
          cornerIncrement: {
            unit: "px",
            title: { "zh-CN": "边角修正步长", en: "Corner correction increment" },
          },
          cornerAttempts: {
            title: { "zh-CN": "边角修正尝试次数", en: "Corner correction attempts" },
          },
          frozen: { title: { "zh-CN": "运动已冻结", en: "Motion frozen" } },
          owner: { title: { "zh-CN": "控制者编号", en: "Controller ID" } },
          generation: { title: { "zh-CN": "控制权代次", en: "Control generation" } },
          intentStep: { title: { "zh-CN": "输入生效步号", en: "Input step" } },
          desiredX: { unit: "px/s", title: { "zh-CN": "目标速度 X", en: "Target velocity X" } },
          desiredY: { unit: "px/s", title: { "zh-CN": "目标速度 Y", en: "Target velocity Y" } },
          jumpHeld: { title: { "zh-CN": "按住跳跃键", en: "Jump held" } },
          buffered: { title: { "zh-CN": "跳跃缓冲剩余步数", en: "Jump buffer steps left" } },
          grace: { title: { "zh-CN": "离地起跳宽限剩余步数", en: "Jump grace steps left" } },
          cut: { title: { "zh-CN": "已请求缩短跳跃", en: "Jump cut requested" } },
          pendingX: {
            unit: "px",
            title: { "zh-CN": "待应用的额外位移 X", en: "Pending extra displacement X" },
          },
          pendingY: {
            unit: "px",
            title: { "zh-CN": "待应用的额外位移 Y", en: "Pending extra displacement Y" },
          },
          rootStep: { title: { "zh-CN": "根运动生效步号", en: "Root motion step" } },
          rootX: { unit: "px", title: { "zh-CN": "根运动位移 X", en: "Root displacement X" } },
          rootY: { unit: "px", title: { "zh-CN": "根运动位移 Y", en: "Root displacement Y" } },
          replacePlanar: {
            title: { "zh-CN": "根运动替代平面移动", en: "Root motion replaces planar movement" },
          },
          step: { title: { "zh-CN": "运动解算步号", en: "Motion solve step" } },
          phase: {
            title: { "zh-CN": "运动阶段", en: "Movement phase" },
            enumTitles: {
              placement: { "zh-CN": "放置", en: "Placement" },
              planar: { "zh-CN": "平面移动", en: "Planar movement" },
              supported: { "zh-CN": "着地", en: "Grounded" },
              rising: { "zh-CN": "上升", en: "Rising" },
              falling: { "zh-CN": "下落", en: "Falling" },
            },
          },
          takeoff: { title: { "zh-CN": "本步起跳", en: "Took off this step" } },
          landed: { title: { "zh-CN": "本步落地", en: "Landed this step" } },
          requestedX: {
            unit: "px",
            title: { "zh-CN": "请求位移 X", en: "Requested displacement X" },
          },
          requestedY: {
            unit: "px",
            title: { "zh-CN": "请求位移 Y", en: "Requested displacement Y" },
          },
          achievedX: { unit: "px", title: { "zh-CN": "实际位移 X", en: "Actual displacement X" } },
          achievedY: { unit: "px", title: { "zh-CN": "实际位移 Y", en: "Actual displacement Y" } },
          requestedCarryX: {
            unit: "px",
            title: { "zh-CN": "请求随动位移 X", en: "Requested carry displacement X" },
          },
          requestedCarryY: {
            unit: "px",
            title: { "zh-CN": "请求随动位移 Y", en: "Requested carry displacement Y" },
          },
          carryX: {
            unit: "px",
            title: { "zh-CN": "实际随动位移 X", en: "Actual carry displacement X" },
          },
          carryY: {
            unit: "px",
            title: { "zh-CN": "实际随动位移 Y", en: "Actual carry displacement Y" },
          },
          beltX: { unit: "px", title: { "zh-CN": "传送带位移 X", en: "Conveyor displacement X" } },
          beltY: { unit: "px", title: { "zh-CN": "传送带位移 Y", en: "Conveyor displacement Y" } },
          correctionX: {
            unit: "px",
            title: { "zh-CN": "位置修正量 X", en: "Position correction X" },
          },
          correctionY: {
            unit: "px",
            title: { "zh-CN": "位置修正量 Y", en: "Position correction Y" },
          },
          externalX: {
            unit: "px/s",
            title: { "zh-CN": "继承的平台速度 X", en: "Inherited platform velocity X" },
          },
          externalY: {
            unit: "px/s",
            title: { "zh-CN": "继承的平台速度 Y", en: "Inherited platform velocity Y" },
          },
          relativeVx: { unit: "px/s", title: { "zh-CN": "相对速度 X", en: "Relative velocity X" } },
          relativeVy: { unit: "px/s", title: { "zh-CN": "相对速度 Y", en: "Relative velocity Y" } },
          normalX: { title: { "zh-CN": "碰撞法线 X", en: "Collision normal X" } },
          normalY: { title: { "zh-CN": "碰撞法线 Y", en: "Collision normal Y" } },
          gait: { unit: "px/s", title: { "zh-CN": "相对平面速率", en: "Relative planar speed" } },
        },
      },
    ],
    [
      CharacterController2D,
      {
        title: { "zh-CN": "角色控制器" },
        fields: {
          vx: speedX,
          vy: speedY,
          upX: { advanced: true, title: { "zh-CN": "上方向 X" } },
          upY: { advanced: true, title: { "zh-CN": "上方向 Y" } },
          maxSlope: { min: 0, angle: true, title: { "zh-CN": "最大坡度" } },
          stepHeight: { ...length, title: { "zh-CN": "台阶高度" } },
          snapDistance: { ...length, title: { "zh-CN": "贴地距离" } },
          skin: {
            min: 0,
            step: 0.1,
            unit: "px",
            advanced: true,
            title: { "zh-CN": "间隙", en: "Gap" },
          },
          dropThrough: { title: { "zh-CN": "穿过单向平台" } },
          pushForce: { min: 0, title: { "zh-CN": "推力" } },
          platformLeave: {
            enum: {
              "add-velocity": PlatformLeave.AddVelocity,
              "add-upward": PlatformLeave.AddUpward,
              nothing: PlatformLeave.Nothing,
            },
            enumTitles: {
              "add-velocity": { "zh-CN": "加上平台速度", en: "Add the platform's" },
              "add-upward": { "zh-CN": "加上平台速度，向下除外", en: "Add it, except downward" },
              nothing: { "zh-CN": "不加" },
            },
            title: { "zh-CN": "离开平台时的速度", en: "Velocity on leaving a platform" },
            advanced: true,
          },
          grounded: { ...state, title: { "zh-CN": "在地面" } },
          onWall: { ...state, title: { "zh-CN": "碰到墙" } },
          onCeiling: { ...state, title: { "zh-CN": "碰到顶" } },
          ground: { ...state, title: { "zh-CN": "脚下实体" } },
          groundTag: { ...state, title: { "zh-CN": "地面标签" } },
          groundNormalX: { ...state, title: { "zh-CN": "地面法线 X" } },
          groundNormalY: { ...state, title: { "zh-CN": "地面法线 Y" } },
          platformVx: {
            ...state,
            unit: "px/s",
            title: { "zh-CN": "平台速度 X", en: "Platform velocity X" },
          },
          platformVy: {
            ...state,
            unit: "px/s",
            title: { "zh-CN": "平台速度 Y", en: "Platform velocity Y" },
          },
          beltVx: {
            ...state,
            unit: "px/s",
            title: { "zh-CN": "传送带速度 X", en: "Belt velocity X" },
          },
          beltVy: {
            ...state,
            unit: "px/s",
            title: { "zh-CN": "传送带速度 Y", en: "Belt velocity Y" },
          },
          expectedX: { ...state, unit: "px", title: { "zh-CN": "预计位置 X" } },
          expectedY: { ...state, unit: "px", title: { "zh-CN": "预计位置 Y" } },
          groundX: { ...state, unit: "px", title: { "zh-CN": "地面预计位置 X" } },
          groundY: { ...state, unit: "px", title: { "zh-CN": "地面预计位置 Y" } },
          groundRotation: { ...state, angle: true, title: { "zh-CN": "地面预计旋转" } },
        },
      },
    ],
    [
      Area2D,
      {
        title: { "zh-CN": "物理区域" },
        fields: {
          priority: {},
          gravityMode: { ...areaMode, title: { "zh-CN": "重力方式" } },
          gravityX: { ...onlyIf("toPoint", false), unit: "px/s²", title: { "zh-CN": "重力 X" } },
          gravityY: { ...onlyIf("toPoint", false), unit: "px/s²", title: { "zh-CN": "重力 Y" } },
          toPoint: { ...forAreas("gravityMode"), title: { "zh-CN": "吸向一点" } },
          pointX: { ...onlyIf("toPoint", true), unit: "px", title: { "zh-CN": "吸引点 X" } },
          pointY: { ...onlyIf("toPoint", true), unit: "px", title: { "zh-CN": "吸引点 Y" } },
          pull: { ...onlyIf("toPoint", true), unit: "px/s²", title: { "zh-CN": "吸引加速度" } },
          unitDistance: {
            ...length,
            ...onlyIf("toPoint", true),
            title: { "zh-CN": "吸引基准距离", en: "Distance of full pull" },
          },
          linearMode: {
            ...areaMode,
            title: { "zh-CN": "线性阻尼方式", en: "Linear damping mode" },
          },
          linearDamping: {
            ...damping,
            ...forAreas("linearMode"),
            title: { "zh-CN": "线性阻尼" },
          },
          angularMode: {
            ...areaMode,
            title: { "zh-CN": "角阻尼方式", en: "Angular damping mode" },
          },
          angularDamping: {
            ...damping,
            ...forAreas("angularMode"),
            title: { "zh-CN": "角阻尼" },
          },
        },
      },
    ],
    [
      RayCast2D,
      {
        title: { "zh-CN": "射线检测" },
        fields: {
          ...cast,
          hit: { ...state, title: { "zh-CN": "命中" } },
          entity: { ...state, title: { "zh-CN": "命中的实体", en: "Hit entity" } },
          body: { ...state, title: { "zh-CN": "命中的刚体", en: "Hit body" } },
          tag: { ...state, title: { "zh-CN": "命中的地面标签", en: "Hit ground tag" } },
          x: { ...state, unit: "px", title: { "zh-CN": "命中点 X", en: "Hit X" } },
          y: { ...state, unit: "px", title: { "zh-CN": "命中点 Y", en: "Hit Y" } },
          nx: { ...state, title: { "zh-CN": "命中法线 X", en: "Hit normal X" } },
          ny: { ...state, title: { "zh-CN": "命中法线 Y", en: "Hit normal Y" } },
        },
      },
    ],
    [
      ShapeCast2D,
      {
        version: 2,
        migrations: { 1: migrateListCounts },
        title: { "zh-CN": "形状检测" },
        fields: {
          ...cast,
          shape: { enum: convex, enumTitles: convexTitles, title: { "zh-CN": "形状" } },
          ...size,
          ...vertices("polygon", "segment"),
          margin: { min: 0, step: 0.1, unit: "px", title: { "zh-CN": "间隙" } },
          hits: { ...state, title: { "zh-CN": "命中数量", en: "Hit count" } },
          entities: { ...state, title: { "zh-CN": "命中的实体", en: "Hit entities" } },
          bodies: { ...state, title: { "zh-CN": "命中的刚体", en: "Hit bodies" } },
          tags: { ...state, title: { "zh-CN": "命中的地面标签", en: "Hit ground tags" } },
          x: { ...state, unit: "px", title: { "zh-CN": "命中点 X", en: "Hit X" } },
          y: { ...state, unit: "px", title: { "zh-CN": "命中点 Y", en: "Hit Y" } },
          nx: { ...state, title: { "zh-CN": "命中法线 X", en: "Hit normal X" } },
          ny: { ...state, title: { "zh-CN": "命中法线 Y", en: "Hit normal Y" } },
          fractions: { ...state, title: { "zh-CN": "各命中距离比例", en: "Hit fractions" } },
        },
      },
    ],
    [
      Joint2D,
      {
        title: { "zh-CN": "关节" },
        needs: [JointA],
        fields: {
          kind: {
            enum: {
              distance: JointKind.Distance,
              revolute: JointKind.Revolute,
              prismatic: JointKind.Prismatic,
              weld: JointKind.Weld,
              groove: JointKind.Groove,
            },
            enumTitles: {
              distance: { "zh-CN": "距离" },
              revolute: { "zh-CN": "铰链", en: "Hinge" },
              prismatic: { "zh-CN": "滑轨", en: "Slider" },
              weld: { "zh-CN": "焊接" },
              groove: { "zh-CN": "滑槽" },
            },
            title: { "zh-CN": "类型" },
          },
          anchorAX: { unit: "px", title: { "zh-CN": "锚点 A X" } },
          anchorAY: { unit: "px", title: { "zh-CN": "锚点 A Y" } },
          anchorBX: { unit: "px", title: { "zh-CN": "锚点 B X" } },
          anchorBY: { unit: "px", title: { "zh-CN": "锚点 B Y" } },
          axis: { ...forJoints("prismatic", "groove"), angle: true, title: { "zh-CN": "轴方向" } },
          restAngle: {
            ...forJoints("revolute", "prismatic", "weld"),
            angle: true,
            title: { "zh-CN": "初始夹角" },
          },
          length: { ...length, ...forJoints("distance"), title: { "zh-CN": "长度" } },
          hertz: {
            min: 0,
            step: 0.1,
            unit: "Hz",
            title: { "zh-CN": "弹簧频率", en: "Spring frequency" },
          },
          damping: { ...damping, title: { "zh-CN": "弹簧阻尼", en: "Spring damping" } },
          limited: {
            ...forJoints("distance", "revolute", "prismatic", "groove"),
            title: { "zh-CN": "限制范围" },
          },
          lower: { ...onlyIf("limited", true), title: { "zh-CN": "下限" } },
          upper: { ...onlyIf("limited", true), title: { "zh-CN": "上限" } },
          motorSpeed: {
            ...forJoints("revolute", "prismatic", "groove"),
            title: { "zh-CN": "马达速度" },
          },
          motorMax: {
            ...forJoints("revolute", "prismatic", "groove"),
            min: 0,
            title: { "zh-CN": "马达最大力", en: "Motor strength" },
          },
          collide: { title: { "zh-CN": "两端互相碰撞", en: "Bodies collide" } },
          breakForce: { min: 0, title: { "zh-CN": "断开的力" } },
          breakTorque: { min: 0, title: { "zh-CN": "断开的扭矩" } },
          force: { ...state, title: { "zh-CN": "当前受力" } },
          torque: { ...state, title: { "zh-CN": "当前扭矩" } },
          state: { ...state, title: { "zh-CN": "求解器数据", en: "Solver data" } },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "physics2d/static-body",
      title: { "zh-CN": "静态物体" },
      category: "physics",
      components: [
        [Transform2D, {}],
        [Collider2D, { halfWidth: 64 }],
      ],
    }),
    definePreset({
      id: "physics2d/rigid-body",
      title: { "zh-CN": "刚体" },
      category: "physics",
      components: [
        [Transform2D, {}],
        [Collider2D, {}],
        [RigidBody2D, {}],
        [Velocity2D, {}],
      ],
    }),
    definePreset({
      id: "physics2d/character-body",
      title: { "zh-CN": "角色" },
      category: "physics",
      components: [
        [Transform2D, {}],
        [Collider2D, { shape: "capsule" }],
        [RigidBody2D, { type: "kinematic" }],
        [Velocity2D, {}],
        [CharacterController2D, {}],
      ],
    }),
    definePreset({
      id: "physics2d/moving-platform",
      title: { "zh-CN": "移动平台" },
      category: "physics",
      components: [
        [Transform2D, {}],
        [Collider2D, { halfWidth: 32 }],
        [RigidBody2D, { type: "kinematic" }],
        [Velocity2D, { vx: 40 }],
      ],
    }),
    definePreset({
      id: "physics2d/one-way-platform",
      title: { "zh-CN": "单向平台" },
      category: "physics",
      components: [
        [Transform2D, {}],
        [Collider2D, { halfWidth: 32, halfHeight: 4, oneWay: true }],
      ],
    }),
    definePreset({
      id: "physics2d/conveyor-belt",
      title: { "zh-CN": "传送带" },
      category: "physics",
      components: [
        [Transform2D, {}],
        [Collider2D, { halfWidth: 64 }],
        [SurfaceVelocity2D, { vx: 60 }],
      ],
    }),
    definePreset({
      id: "physics2d/sensor",
      title: { "zh-CN": "触发区域" },
      category: "physics",
      components: [
        [Transform2D, {}],
        [Collider2D, { halfWidth: 32, halfHeight: 32, isSensor: true }],
      ],
    }),
    definePreset({
      id: "physics2d/gravity-area",
      title: { "zh-CN": "重力区域" },
      category: "physics",
      components: [
        [Transform2D, {}],
        [Collider2D, { halfWidth: 64, halfHeight: 64, isSensor: true }],
        [Area2D, { gravityMode: "replace", gravityY: -300 }],
      ],
    }),
    definePreset({
      id: "physics2d/ray-cast",
      title: { "zh-CN": "射线检测" },
      category: "physics",
      components: [
        [Transform2D, {}],
        [RayCast2D, { targetY: 64 }],
      ],
    }),
    definePreset({
      id: "physics2d/shape-cast",
      title: { "zh-CN": "形状检测" },
      category: "physics",
      components: [
        [Transform2D, {}],
        [ShapeCast2D, { targetY: 64 }],
      ],
    }),
  ],
});
