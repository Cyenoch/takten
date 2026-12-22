import { defineBuiltinAuthoring, definePreset, migrateListCounts } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { Area2D, AreaMode } from "./areas";
import { RayCast2D, ShapeCast2D } from "./casts";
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

/**
 * A joint in a document is written as the component stores it: anchors, axis and rest angle relative to the bodies, and
 * the length of a distance joint. `addJoint` computes these from world positions.
 */
export const authoring = defineBuiltinAuthoring({
  relations: [
    [JointA, { title: { "zh-CN": "关节实体 A" } }],
    [JointB, { optional: true, title: { "zh-CN": "关节实体 B" } }],
  ],
  components: [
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
            enum: { ...convex, chain: ShapeKind.Chain, loop: ShapeKind.Loop },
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
