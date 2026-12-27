import type { AnyDataComponentDef, ComponentSnapshot } from "@takten/ecs";
import { affine3D, type Affine3D } from "@takten/math";
import {
  componentFieldValue,
  encodeScalarValue,
  unknownNames,
  type ComponentRegistry,
  defineBuiltinAuthoring,
  definePreset,
  type Authoring,
  type ResolvedEntity,
} from "@takten/scene";
import { Transform3D } from "@takten/transform";
import { validateAssembly, type AssemblyEntity } from "./assembly";
import { CharacterMotor3D } from "./motor";
import { spatialSpawnValidator } from "./spawn";
import {
  CharacterController3D,
  Collider3D,
  Joint3D,
  JointBodyA3D,
  JointBodyB3D,
  RigidBody3D,
  Velocity3D,
} from "./components";
import { geometryCatalog3D, type GeometryCatalog3D } from "./geometry";

declare module "@takten/scene" {
  interface GeometryAuthoring3D {
    readonly shapes?: GeometryCatalog3D["shapes"];
  }
}

// Physics definitions and Transform3D use scalar fields. Resolve defaults, names and masks
// with the same registry and encoder as the scene compiler.
function read<D extends AnyDataComponentDef>(
  registry: ComponentRegistry,
  entity: ResolvedEntity,
  def: D,
) {
  const fields = entity.components[def.name];
  if (!fields) return undefined;
  const type = registry.get(def.name)!;
  const result: Record<string, unknown> = {};
  for (const [field, scalar] of type.fields) {
    if (scalar.kind === "list")
      throw new Error(`[physics3d] expected a scalar at ${def.name}.${field}`);
    const value = componentFieldValue(type, fields, field);
    // A document can retain old layer names while being repaired. The resolver reports
    // their source. Keep checking the other occurrences without encoding invalid names.
    if (
      scalar.kind === "flags" &&
      (typeof value !== "string" || unknownNames(scalar, value).length)
    )
      return undefined;
    if (
      scalar.kind === "enum" &&
      (typeof value !== "string" || !Object.hasOwn(scalar.values, value))
    ) {
      if (!scalar.deferred) return undefined;
      // The resolver reports the unknown name. Retain the collider's mass and pose
      // for independent assembly checks on this occurrence.
      result[field] = scalar.values[scalar.default];
      continue;
    }
    result[field] = encodeScalarValue(scalar, value, () => 0);
  }
  return result as ComponentSnapshot<D["schema"]>;
}

export interface FixedOccurrence3D {
  readonly id: string;
  readonly body: string;
  /** Complete shape-local to world transform, including the collider offset. */
  readonly world: Affine3D;
  readonly collider: ComponentSnapshot<typeof Collider3D.schema>;
  readonly geometry?: GeometryCatalog3D["shapes"][number];
}

/** Consume validated, expanded scenes with the same defaults and layer masks as assembly. */
export function fixedOccurrences3D(
  entities: ReadonlyMap<string, ResolvedEntity>,
  registry: ComponentRegistry,
): FixedOccurrence3D[] {
  const occurrences: FixedOccurrence3D[] = [];
  for (const entity of entities.values()) {
    const collider = read(registry, entity, Collider3D);
    if (!collider || collider.sensor) continue;
    const world = affine3D.fromTRS(affine3D.identity(), {
      ...collider,
      scaleX: 1,
      scaleY: 1,
      scaleZ: 1,
    });
    let body: string | undefined;
    let current: ResolvedEntity | undefined = entity;
    while (current) {
      const rigid = read(registry, current, RigidBody3D);
      if (rigid && rigid.type !== "fixed") break;
      if (rigid) body = current.id;
      const pose = read(registry, current, Transform3D);
      if (pose) affine3D.multiply(world, affine3D.fromTRS(affine3D.identity(), pose), world);
      current = current.parent === null ? undefined : entities.get(current.parent);
    }
    if (body === undefined) continue;
    const geometry = registry.geometry3D?.shapes?.[collider.geometry];
    occurrences.push({ id: entity.id, body, world, collider, ...(geometry && { geometry }) });
  }
  return occurrences;
}

const sourceTitles = {
  motor: { en: "Motor", "zh-CN": "运动驱动" },
  velocity: { en: "Velocity", "zh-CN": "三轴速度" },
};
const layers = { names: "physics3d", bits: true } as const;
const driven = { field: "type", values: ["revolute", "prismatic"] };
const frame = { onlyFor: { field: "type", values: ["fixed"] }, advanced: true } as const;
const motor = { group: "jointDrive", onlyFor: { field: "motor", values: [true] } };
const limits = { onlyFor: { field: "limited", values: [true] } };
const box = { unit: "m", min: 0, onlyFor: { field: "shape", values: ["box"] } };
const offset = { unit: "m", group: "colliderPose" };
const rotation = { group: "colliderPose", advanced: true } as const;

export function physics3dAuthoring(geometry: GeometryCatalog3D = geometryCatalog3D()): Authoring {
  const names = geometry.shapes.map((shape) => shape.name);
  return defineBuiltinAuthoring({
    geometry3D: { names, fingerprint: geometry.fingerprint, shapes: geometry.shapes },
    validateSpatialSpawn: spatialSpawnValidator(geometry),
    validateResolved(entities, registry, report) {
      const assembly = new Map<string, AssemblyEntity>();
      for (const [id, entity] of entities) {
        assembly.set(id, {
          id,
          parent: entity.parent,
          components: {
            Transform3D: read(registry, entity, Transform3D),
            RigidBody3D: read(registry, entity, RigidBody3D),
            Velocity3D: read(registry, entity, Velocity3D),
            CharacterMotor3D: read(registry, entity, CharacterMotor3D),
            CharacterController3D: read(registry, entity, CharacterController3D),
            Collider3D: read(registry, entity, Collider3D),
            Joint3D: read(registry, entity, Joint3D),
            JointBodyA3D: entity.components.JointBodyA3D,
            JointBodyB3D: entity.components.JointBodyB3D,
          },
        });
      }
      validateAssembly(assembly, report, geometry);
    },
    groups: {
      colliderPose: { en: "Local pose", "zh-CN": "局部位姿" },
      jointDrive: { en: "Drive", "zh-CN": "驱动" },
    },
    relations: [
      [JointBodyA3D, { domain: "game", title: { en: "Joint body A", "zh-CN": "关节刚体 A" } }],
      [JointBodyB3D, { domain: "game", title: { en: "Joint body B", "zh-CN": "关节刚体 B" } }],
    ],
    components: [
      [
        CharacterMotor3D,
        {
          domain: "game",
          title: { "zh-CN": "3D 角色运动", en: "3D character motor" },
          fields: {
            acceleration: { unit: "m/s²", title: { "zh-CN": "加速度", en: "Acceleration" } },
            braking: { unit: "m/s²", title: { "zh-CN": "制动减速度", en: "Braking deceleration" } },
            gravityScale: { title: { "zh-CN": "重力倍率", en: "Gravity scale" } },
            jumpSpeed: { unit: "m/s", title: { "zh-CN": "起跳速度", en: "Jump speed" } },
            releaseSpeed: {
              unit: "m/s",
              title: { "zh-CN": "松开跳跃键后的上升限速", en: "Rise speed limit on release" },
            },
            bufferSteps: { title: { "zh-CN": "跳跃输入缓冲步数", en: "Jump buffer steps" } },
            graceSteps: { title: { "zh-CN": "离地后允许起跳的步数", en: "Jump grace steps" } },
            verticalLaunch: {
              title: { "zh-CN": "起跳时清零水平速度", en: "Clear horizontal velocity on takeoff" },
            },
            heading: { angle: true, title: { "zh-CN": "朝向角", en: "Heading" } },
            frozen: { title: { "zh-CN": "运动已冻结", en: "Motion frozen" } },
            owner: { title: { "zh-CN": "控制者编号", en: "Controller ID" } },
            generation: { title: { "zh-CN": "控制权代次", en: "Control generation" } },
            intentStep: { title: { "zh-CN": "输入生效步号", en: "Input step" } },
            intentMode: {
              title: { en: "Input mode", "zh-CN": "输入模式" },
              enumTitles: sourceTitles,
            },
            source: {
              title: { en: "Movement source", "zh-CN": "运动来源" },
              enumTitles: sourceTitles,
            },
            desiredHalfHeight: {
              unit: "m",
              title: { en: "Target capsule half-height", "zh-CN": "目标胶囊半高" },
            },
            desiredY: { unit: "m/s", title: { "zh-CN": "目标速度 Y", en: "Target velocity Y" } },
            desiredX: { unit: "m/s", title: { "zh-CN": "目标速度 X", en: "Target velocity X" } },
            desiredZ: { unit: "m/s", title: { "zh-CN": "目标速度 Z", en: "Target velocity Z" } },
            intentAcceleration: {
              unit: "m/s²",
              title: { "zh-CN": "本步加速度", en: "Input acceleration" },
            },
            facing: { angle: true, title: { "zh-CN": "目标朝向角", en: "Target heading" } },
            jumpHeld: { title: { "zh-CN": "按住跳跃键", en: "Jump held" } },
            buffered: { title: { "zh-CN": "跳跃缓冲剩余步数", en: "Jump buffer steps left" } },
            grace: { title: { "zh-CN": "离地起跳宽限剩余步数", en: "Jump grace steps left" } },
            cut: { title: { "zh-CN": "已请求缩短跳跃", en: "Jump cut requested" } },
            teleport: {
              title: { "zh-CN": "传送时的速度处理", en: "Teleport velocity policy" },
              enumTitles: {
                none: { "zh-CN": "无传送", en: "No teleport" },
                keep: { "zh-CN": "保留速度", en: "Keep velocity" },
                clear: { "zh-CN": "清零速度", en: "Clear velocity" },
              },
            },
            rootStep: { title: { "zh-CN": "根运动生效步号", en: "Root motion step" } },
            rootX: { unit: "m", title: { "zh-CN": "根运动位移 X", en: "Root displacement X" } },
            rootY: { unit: "m", title: { "zh-CN": "根运动位移 Y", en: "Root displacement Y" } },
            rootZ: { unit: "m", title: { "zh-CN": "根运动位移 Z", en: "Root displacement Z" } },
            rootYaw: { angle: true, title: { "zh-CN": "根运动偏航角增量", en: "Root yaw delta" } },
            replacePlanar: {
              title: { "zh-CN": "根运动替代平面移动", en: "Root motion replaces planar movement" },
            },
            vx: { unit: "m/s", title: { "zh-CN": "速度 X", en: "Velocity X" } },
            vy: { unit: "m/s", title: { "zh-CN": "速度 Y", en: "Velocity Y" } },
            vz: { unit: "m/s", title: { "zh-CN": "速度 Z", en: "Velocity Z" } },
            step: { title: { "zh-CN": "运动解算步号", en: "Motion solve step" } },
            phase: {
              title: { "zh-CN": "运动阶段", en: "Movement phase" },
              enumTitles: {
                placement: { "zh-CN": "放置", en: "Placement" },
                supported: { "zh-CN": "着地", en: "Grounded" },
                rising: { "zh-CN": "上升", en: "Rising" },
                falling: { "zh-CN": "下落", en: "Falling" },
              },
            },
            takeoff: { title: { "zh-CN": "本步起跳", en: "Took off this step" } },
            landed: { title: { "zh-CN": "本步落地", en: "Landed this step" } },
            support: { title: { "zh-CN": "支撑实体", en: "Supporting entity" } },
            relativeVx: {
              unit: "m/s",
              title: { "zh-CN": "相对速度 X", en: "Relative velocity X" },
            },
            relativeVy: {
              unit: "m/s",
              title: { "zh-CN": "相对速度 Y", en: "Relative velocity Y" },
            },
            relativeVz: {
              unit: "m/s",
              title: { "zh-CN": "相对速度 Z", en: "Relative velocity Z" },
            },
            gait: { unit: "m/s", title: { "zh-CN": "相对平面速率", en: "Relative planar speed" } },
          },
        },
      ],
      [
        RigidBody3D,
        {
          domain: "game",
          title: { "zh-CN": "3D 刚体" },
          fields: {
            type: {
              title: { "zh-CN": "类型" },
              enumTitles: {
                fixed: { "zh-CN": "固定" },
                dynamic: { "zh-CN": "动态" },
                kinematic: { "zh-CN": "运动学" },
              },
            },
            gravityScale: { title: { "zh-CN": "重力倍率" } },
            linearDamping: { title: { "zh-CN": "线性阻尼" }, min: 0 },
            angularDamping: { title: { "zh-CN": "角阻尼" }, min: 0 },
            lockTranslations: { title: { "zh-CN": "锁定平移轴" }, min: 0, max: 7 },
            lockRotations: { title: { "zh-CN": "锁定旋转轴" }, min: 0, max: 7 },
            canSleep: { title: { "zh-CN": "允许休眠" } },
            ccd: { title: { en: "Continuous collision detection", "zh-CN": "连续碰撞检测" } },
          },
        },
      ],
      [
        Velocity3D,
        {
          domain: "game",
          title: { "zh-CN": "3D 速度" },
          fields: {
            x: { title: { en: "Velocity X", "zh-CN": "速度 X" }, unit: "m/s" },
            y: { title: { en: "Velocity Y", "zh-CN": "速度 Y" }, unit: "m/s" },
            z: { title: { en: "Velocity Z", "zh-CN": "速度 Z" }, unit: "m/s" },
            wx: { title: { en: "Angular velocity X", "zh-CN": "角速度 X" }, unit: "rad/s" },
            wy: { title: { en: "Angular velocity Y", "zh-CN": "角速度 Y" }, unit: "rad/s" },
            wz: { title: { en: "Angular velocity Z", "zh-CN": "角速度 Z" }, unit: "rad/s" },
            sleeping: { title: { "zh-CN": "休眠中" }, state: true },
          },
        },
      ],
      [
        Collider3D,
        {
          domain: "game",
          title: { "zh-CN": "3D 碰撞体" },
          fields: {
            shape: {
              title: { "zh-CN": "形状" },
              enumTitles: {
                box: { "zh-CN": "长方体" },
                sphere: { "zh-CN": "球体" },
                capsule: { "zh-CN": "胶囊体" },
                cylinder: { "zh-CN": "圆柱体" },
                hull: { en: "Convex hull", "zh-CN": "凸包" },
                trimesh: { en: "Triangle mesh", "zh-CN": "三角网格" },
                heightfield: { en: "Heightfield", "zh-CN": "高度场" },
                compound: { en: "Fixed compound", "zh-CN": "固定组合体" },
              },
            },
            hx: { ...box, title: { en: "Half extent X", "zh-CN": "半尺寸 X" } },
            hy: { ...box, title: { en: "Half extent Y", "zh-CN": "半尺寸 Y" } },
            hz: { ...box, title: { en: "Half extent Z", "zh-CN": "半尺寸 Z" } },
            radius: {
              unit: "m",
              min: 0,
              onlyFor: { field: "shape", values: ["sphere", "capsule", "cylinder"] },
            },
            halfHeight: {
              title: { "zh-CN": "半高" },
              unit: "m",
              min: 0,
              onlyFor: { field: "shape", values: ["capsule", "cylinder"] },
            },
            geometry: {
              title: { "zh-CN": "几何体" },
              enum: { "": -1, ...Object.fromEntries(names.map((name, index) => [name, index])) },
              deferred: true,
              enumTitles: { "": { en: "None", "zh-CN": "无" } },
              onlyFor: { field: "shape", values: ["hull", "trimesh", "heightfield", "compound"] },
            },
            x: { ...offset, title: { en: "Offset X", "zh-CN": "偏移 X" } },
            y: { ...offset, title: { en: "Offset Y", "zh-CN": "偏移 Y" } },
            z: { ...offset, title: { en: "Offset Z", "zh-CN": "偏移 Z" } },
            qx: { ...rotation, title: { en: "Rotation X", "zh-CN": "旋转 X" } },
            qy: { ...rotation, title: { en: "Rotation Y", "zh-CN": "旋转 Y" } },
            qz: { ...rotation, title: { en: "Rotation Z", "zh-CN": "旋转 Z" } },
            qw: { ...rotation, title: { en: "Rotation W", "zh-CN": "旋转 W" } },
            density: { title: { "zh-CN": "密度" }, unit: "kg/m³", min: 0 },
            friction: { title: { "zh-CN": "摩擦系数" }, min: 0 },
            restitution: { title: { "zh-CN": "恢复系数" }, min: 0, max: 1 },
            surface: { min: 0, max: 65535, title: { "zh-CN": "表面标签" } },
            sensor: { title: { "zh-CN": "传感器" } },
            membership: { ...layers, title: { "zh-CN": "所属碰撞层" } },
            filter: { ...layers, title: { "zh-CN": "交互碰撞层" } },
          },
        },
      ],
      [
        Joint3D,
        {
          domain: "game",
          title: { "zh-CN": "3D 关节" },
          needs: [JointBodyA3D, JointBodyB3D],
          fields: {
            type: {
              title: { "zh-CN": "类型" },
              enumTitles: {
                fixed: { "zh-CN": "固定" },
                spherical: { "zh-CN": "球形" },
                revolute: { "zh-CN": "铰链" },
                prismatic: { "zh-CN": "滑动" },
              },
            },
            ax: { title: { en: "Anchor A X", "zh-CN": "锚点 A X" }, unit: "m" },
            ay: { title: { en: "Anchor A Y", "zh-CN": "锚点 A Y" }, unit: "m" },
            az: { title: { en: "Anchor A Z", "zh-CN": "锚点 A Z" }, unit: "m" },
            bx: { title: { en: "Anchor B X", "zh-CN": "锚点 B X" }, unit: "m" },
            by: { title: { en: "Anchor B Y", "zh-CN": "锚点 B Y" }, unit: "m" },
            bz: { title: { en: "Anchor B Z", "zh-CN": "锚点 B Z" }, unit: "m" },
            axisX: { title: { "zh-CN": "轴向 X" }, onlyFor: driven },
            axisY: { title: { "zh-CN": "轴向 Y" }, onlyFor: driven },
            axisZ: { title: { "zh-CN": "轴向 Z" }, onlyFor: driven },
            aqx: { ...frame, title: { en: "Frame A X", "zh-CN": "局部旋转 A X" } },
            aqy: { ...frame, title: { en: "Frame A Y", "zh-CN": "局部旋转 A Y" } },
            aqz: { ...frame, title: { en: "Frame A Z", "zh-CN": "局部旋转 A Z" } },
            aqw: { ...frame, title: { en: "Frame A W", "zh-CN": "局部旋转 A W" } },
            bqx: { ...frame, title: { en: "Frame B X", "zh-CN": "局部旋转 B X" } },
            bqy: { ...frame, title: { en: "Frame B Y", "zh-CN": "局部旋转 B Y" } },
            bqz: { ...frame, title: { en: "Frame B Z", "zh-CN": "局部旋转 B Z" } },
            bqw: { ...frame, title: { en: "Frame B W", "zh-CN": "局部旋转 B W" } },
            limited: { title: { "zh-CN": "限制行程" }, onlyFor: driven },
            min: { ...limits, title: { "zh-CN": "下限" } },
            max: { ...limits, title: { "zh-CN": "上限" } },
            motor: { title: { "zh-CN": "启用电机" }, group: "jointDrive", onlyFor: driven },
            targetPosition: { ...motor, title: { "zh-CN": "目标位置" } },
            targetVelocity: { ...motor, title: { "zh-CN": "目标速度" } },
            stiffness: { ...motor, title: { "zh-CN": "刚度" }, min: 0 },
            damping: { ...motor, title: { "zh-CN": "阻尼" }, min: 0 },
            maxForce: { ...motor, title: { "zh-CN": "最大驱动力" }, min: 0 },
            contactsEnabled: { title: { "zh-CN": "允许两端碰撞" } },
          },
        },
      ],
      [
        CharacterController3D,
        {
          domain: "game",
          title: { "zh-CN": "3D 角色控制器" },
          fields: {
            skin: { title: { en: "Skin width", "zh-CN": "接触间距" }, min: 0, unit: "m" },
            mass: { title: { "zh-CN": "质量" }, min: 0, unit: "kg" },
            maxSlope: { title: { "zh-CN": "最大爬坡角" }, min: 0, max: Math.PI / 2, angle: true },
            minSlide: { title: { "zh-CN": "最小滑坡角" }, min: 0, max: Math.PI / 2, angle: true },
            stepHeight: { title: { "zh-CN": "台阶高度" }, min: 0, unit: "m" },
            stepWidth: { title: { "zh-CN": "台阶宽度" }, min: 0, unit: "m" },
            groundSurface: { state: true, title: { "zh-CN": "支撑面标签" } },
            snap: { title: { en: "Ground snap", "zh-CN": "贴地距离" }, min: 0, unit: "m" },
          },
        },
      ],
    ],
    presets: [
      definePreset({
        id: "physics3d/dynamic-box",
        category: "physics",
        title: { en: "Dynamic box 3D", "zh-CN": "3D 动态箱体" },
        components: [
          [Transform3D, {}],
          [RigidBody3D, {}],
          [Velocity3D, {}],
          [Collider3D, {}],
        ],
      }),
      definePreset({
        id: "physics3d/fixed-box",
        category: "physics",
        title: { en: "Fixed box 3D", "zh-CN": "3D 固定箱体" },
        components: [
          [Transform3D, {}],
          [RigidBody3D, { type: "fixed" }],
          [Collider3D, {}],
        ],
      }),
      definePreset({
        id: "physics3d/character",
        category: "physics",
        title: { en: "Character 3D", "zh-CN": "3D 角色" },
        components: [
          [Transform3D, {}],
          [RigidBody3D, { type: "kinematic" }],
          [Collider3D, { shape: "capsule" }],
          [CharacterController3D, {}],
        ],
      }),
    ],
  });
}

export const authoring = physics3dAuthoring();
