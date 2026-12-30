import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { CharacterRoot, uniformModelScale } from "./characterRoot";
import { Sprite } from "@takten/sprite";
import { Transform2D } from "@takten/transform";

import {
  AnimationPart,
  AnimationPlayer,
  AnimationStateMachine,
  Bone2D,
  IK_SOLVERS,
  IkChain2D,
  JiggleBone2D,
  PhysicalBone2D,
  RootMotion2D,
  RootMotion3D,
  SocketAttachment3D,
  SkinnedMesh2D,
  SkinSet,
} from "./index";

export { editVfx, type VfxChange } from "./vfx/commands";
export { surfacePresets, surfacePreset, type SurfacePreset } from "./vfx/surfacePresets";
export { animationCommands } from "./commands";
export { animationKinds, vfxKind, vfxLibraryKind } from "./kinds";

const clip = { asset: "animation", inSteps: true };
const machine = { asset: "stateMachine", inSteps: true };
const angle = { angle: true } as const;
const share = { min: 0, max: 1, step: 0.01 };
const state = { state: true } as const;
/** Says nothing without knowing how the engine plays animations. */
const inner = { state: true, advanced: true } as const;
/** Both components play layers the same way. */
const playback = {
  depth: { ...inner, title: { "zh-CN": "使用中的层数" } },
  pending: { ...inner, title: { "zh-CN": "下一步显示方式" } },
  ended: { ...inner, title: { "zh-CN": "到达结尾" } },
  time: {
    ...inner,
    unit: { en: "1/1000 step", "zh-CN": "千分之一步" },
    title: { "zh-CN": "各层播放时间" },
  },
  rate: { ...inner, title: { "zh-CN": "各层播放倍率" } },
  fadeLength: { ...inner, title: { "zh-CN": "各层过渡总步数" } },
  fadeElapsed: { ...inner, title: { "zh-CN": "各层过渡已过步数" } },
  fadeEase: { ...inner, title: { "zh-CN": "各层过渡缓动" } },
  captureLength: { ...inner, title: { "zh-CN": "原姿势过渡总步数" } },
  captureElapsed: { ...inner, title: { "zh-CN": "原姿势过渡已过步数" } },
  captureEase: { ...inner, title: { "zh-CN": "原姿势过渡缓动" } },
};

/** Asset fields need `resolveAsset: animations.resolveAsset` when a scene is compiled; it also knows part names. */
export const authoring = defineBuiltinAuthoring({
  validateResolved(entities, _registry, report) {
    const owners = new Map<string, string>();
    for (const [actor, { components, parent }] of entities) {
      if (components.AnimationPlayer && components.AnimationStateMachine)
        report(
          actor,
          "AnimationStateMachine",
          "machine",
          "AnimationPlayer conflicts with AnimationStateMachine",
        );
      const root = components.CharacterRoot;
      if (!root) continue;
      const spatial = root.space !== "planar";
      const motor = spatial ? "CharacterMotor3D" : "CharacterMotor2D";
      const body = !spatial && components.CharacterMotor2D ? actor : parent;
      const fail = (reason: string) => report(actor, "CharacterRoot", "space", reason);
      if (!body || !entities.get(body)?.components[motor]) {
        fail(`expected ${motor} on the character`);
        continue;
      }
      const other = owners.get(body);
      if (other) fail(`body ${body} already driven by CharacterRoot ${other}`);
      owners.set(body, actor);
      if (Boolean(components.AnimationPlayer) === Boolean(components.AnimationStateMachine))
        fail("expected a simulation player or state machine");
      if (spatial ? components.RootMotion2D : components.RootMotion3D)
        fail("conflicting root motion dimension");
      const pose = spatial ? components.Transform3D : components.Transform2D;
      if (
        !pose ||
        (spatial
          ? !uniformModelScale(
              Number(pose.scaleX ?? 1),
              Number(pose.scaleY ?? 1),
              Number(pose.scaleZ ?? 1),
            )
          : !components.RootMotion2D || pose.scaleX === 0 || pose.scaleY === 0)
      )
        fail(
          spatial
            ? "expected Transform3D with a positive uniform scale"
            : "expected RootMotion2D and a nonsingular Transform2D",
        );
    }
  },
  components: [
    [
      CharacterRoot,
      {
        title: { "zh-CN": "角色根运动", en: "Character root motion" },
        fields: {
          space: {
            title: { "zh-CN": "运动空间", en: "Motion space" },
            enumTitles: {
              planar: { "zh-CN": "二维平面", en: "2D plane" },
              spatial: { "zh-CN": "三维空间", en: "3D space" },
            },
          },
          blend: {
            title: { "zh-CN": "根运动混合方式", en: "Root motion blending" },
            enumTitles: {
              add: { "zh-CN": "叠加位移", en: "Add displacement" },
              replacePlanar: { "zh-CN": "替代平面移动", en: "Replace planar movement" },
            },
          },
          body: { title: { "zh-CN": "受驱动的角色实体", en: "Driven character entity" } },
          feedbackStep: { title: { "zh-CN": "运动反馈步号", en: "Motion feedback step" } },
          qx: { title: { "zh-CN": "初始旋转四元数 X", en: "Rest rotation quaternion X" } },
          qy: { title: { "zh-CN": "初始旋转四元数 Y", en: "Rest rotation quaternion Y" } },
          qz: { title: { "zh-CN": "初始旋转四元数 Z", en: "Rest rotation quaternion Z" } },
          qw: { title: { "zh-CN": "初始旋转四元数 W", en: "Rest rotation quaternion W" } },
        },
      },
    ],
    [
      RootMotion3D,
      {
        title: { "zh-CN": "三维根运动" },
        fields: {
          x: { ...state, title: { "zh-CN": "本步请求位移 X", en: "Requested movement X" } },
          y: { ...state, title: { "zh-CN": "本步请求位移 Y", en: "Requested movement Y" } },
          z: { ...state, title: { "zh-CN": "本步请求位移 Z", en: "Requested movement Z" } },
          yaw: { ...state, ...angle, title: { "zh-CN": "本步请求偏航角", en: "Requested yaw" } },
        },
      },
    ],
    [
      SocketAttachment3D,
      {
        title: { "zh-CN": "挂点附件" },
        fields: {
          actor: { title: { "zh-CN": "目标实体" } },
          socket: { title: { "zh-CN": "挂点" } },
        },
      },
    ],
    [
      AnimationPlayer,
      {
        title: { "zh-CN": "动画播放器" },
        fields: {
          clip: { ...clip, title: { "zh-CN": "动画片段" } },
          fade: { min: 0, step: 0.05, unit: "s", title: { "zh-CN": "过渡时间", en: "Fade time" } },
          reset: { ...clip, advanced: true, title: { "zh-CN": "复位动画", en: "Rest pose" } },
          speed: { step: 0.1, title: { "zh-CN": "播放速度", en: "Playback speed" } },
          queue: { ...clip, ...state, title: { "zh-CN": "排队的动画", en: "Queued clips" } },
          ...playback,
          source: { ...inner, title: { "zh-CN": "各层片段" } },
        },
      },
    ],
    [
      AnimationStateMachine,
      {
        title: { "zh-CN": "动画状态机" },
        fields: {
          machine: { ...machine, title: { "zh-CN": "状态机" } },
          reset: { ...clip, advanced: true, title: { "zh-CN": "复位动画", en: "Rest pose" } },
          speed: { step: 0.1, title: { "zh-CN": "播放速度", en: "Playback speed" } },
          running: { ...machine, ...inner, title: { "zh-CN": "运行中的状态机" } },
          stateSteps: {
            ...state,
            title: { "zh-CN": "状态已过步数", en: "Steps in this state" },
          },
          taken: { ...inner, title: { "zh-CN": "进入当前状态的转换" } },
          parameters: { ...state, title: { "zh-CN": "参数值", en: "Parameter values" } },
          destination: { ...inner, title: { "zh-CN": "要前往的状态" } },
          fading: { ...inner, title: { "zh-CN": "混合空间各点权重" } },
          ...playback,
          source: { ...inner, title: { "zh-CN": "各层状态" } },
        },
      },
    ],
    [
      AnimationPart,
      {
        title: { "zh-CN": "动画部件" },
        fields: {
          id: { asset: "part", title: { "zh-CN": "部件名", en: "Part name" } },
        },
      },
    ],
    [
      Bone2D,
      {
        title: { "zh-CN": "骨骼" },
        fields: {
          length: { min: 0, unit: "px", title: { "zh-CN": "长度" } },
          restX: { unit: "px", title: { "zh-CN": "初始位置 X", en: "Rest position X" } },
          restY: { unit: "px", title: { "zh-CN": "初始位置 Y", en: "Rest position Y" } },
          restRotation: { ...angle, title: { "zh-CN": "初始旋转" } },
          restScaleX: { title: { "zh-CN": "初始缩放 X" } },
          restScaleY: { title: { "zh-CN": "初始缩放 Y" } },
          minAngle: { ...angle, title: { "zh-CN": "最小角度" } },
          maxAngle: { ...angle, title: { "zh-CN": "最大角度" } },
        },
      },
    ],
    [
      IkChain2D,
      {
        title: { "zh-CN": "反向运动学", en: "Inverse kinematics" },
        fields: {
          bones: { min: 1, title: { "zh-CN": "骨骼数量", en: "Number of bones" } },
          solver: {
            enum: IK_SOLVERS,
            enumTitles: {
              twoBone: { "zh-CN": "两根骨骼", en: "Two bones" },
              twoBoneSequential: { "zh-CN": "双骨依次求解", en: "Sequential two-bone" },
              fabrik: { "zh-CN": "FABRIK", en: "FABRIK" },
              ccd: { "zh-CN": "CCD", en: "CCD" },
            },
            title: { "zh-CN": "求解方式" },
          },
          flip: {
            onlyFor: { field: "solver", values: ["twoBone", "twoBoneSequential"] },
            title: { "zh-CN": "反向弯曲", en: "Bend the other way" },
          },
          weight: { ...share, title: { "zh-CN": "权重" } },
          iterations: {
            onlyFor: { field: "solver", values: ["fabrik", "ccd"] },
            advanced: true,
            title: { "zh-CN": "最多迭代次数", en: "Most iterations" },
          },
          order: { advanced: true, title: { "zh-CN": "执行顺序" } },
        },
      },
    ],
    [
      JiggleBone2D,
      {
        title: { "zh-CN": "抖动骨骼" },
        fields: {
          frequency: { min: 0, step: 0.1, unit: "Hz", title: { "zh-CN": "摆动频率" } },
          damping: { min: 0, step: 0.05, title: { "zh-CN": "阻尼" } },
          gravityX: { unit: "px/s²", title: { "zh-CN": "重力 X" } },
          gravityY: { unit: "px/s²", title: { "zh-CN": "重力 Y" } },
          weight: { ...share, title: { "zh-CN": "权重" } },
          running: { ...inner, title: { "zh-CN": "抖动生效中" } },
          x: { ...inner, title: { "zh-CN": "末端位置 X", en: "End position X" } },
          y: { ...inner, title: { "zh-CN": "末端位置 Y", en: "End position Y" } },
          vx: { ...inner, title: { "zh-CN": "末端速度 X", en: "End velocity X" } },
          vy: { ...inner, title: { "zh-CN": "末端速度 Y", en: "End velocity Y" } },
          posed: { ...inner, title: { "zh-CN": "抖动前的旋转" } },
          written: { ...inner, title: { "zh-CN": "抖动后的旋转" } },
        },
      },
    ],
    [
      PhysicalBone2D,
      {
        title: { "zh-CN": "物理骨骼" },
        fields: {
          radius: { min: 0, step: 0.5, unit: "px", title: { "zh-CN": "半径" } },
          active: { title: { "zh-CN": "由物理控制", en: "Moved by physics" } },
          follow: {
            min: 0,
            max: 1,
            step: 0.05,
            title: { "zh-CN": "跟随动画强度", en: "Follows the animation" },
          },
        },
      },
    ],
    [
      RootMotion2D,
      {
        title: { "zh-CN": "根运动" },
        fields: {
          part: { asset: "part", title: { "zh-CN": "根部件", en: "Root part" } },
          x: { ...state, title: { "zh-CN": "上一步位移 X", en: "Last step move X" } },
          y: { ...state, title: { "zh-CN": "上一步位移 Y", en: "Last step move Y" } },
          rotation: { ...state, title: { "zh-CN": "上一步旋转" } },
        },
      },
    ],
    [
      SkinSet,
      {
        title: { "zh-CN": "皮肤套装" },
        fields: {
          set: { asset: "skinSet", inSteps: true, title: { "zh-CN": "套装" } },
          shown: { asset: "skinSet", inSteps: true, ...inner, title: { "zh-CN": "当前套装" } },
        },
      },
    ],
    [
      SkinnedMesh2D,
      {
        title: { "zh-CN": "蒙皮网格" },
        fields: {
          skin: { asset: "skin", inSteps: false, title: { "zh-CN": "皮肤" } },
          texture: { asset: "texture", inSteps: false },
          tint: { color: true },
          alpha: share,
          layer: { names: "layer" },
          skeleton: { title: { "zh-CN": "骨架实体", en: "Skeleton" } },
        },
      },
    ],
  ],
  // What `play(..., { capture })` and `playOneShot` set up, and the speed the engine tracks for ragdolls.
  internal: [
    "ModelHold",
    "AnimationLayerState3D",
    "ModelPoseCapture",
    "AnimationCapture",
    "AnimationOneShot",
    "PhysicalBoneMotion2D",
  ],
  presets: [
    definePreset({
      id: "animation/player",
      title: { "zh-CN": "动画播放器" },
      category: "animation",
      components: [
        [Transform2D, {}],
        [Sprite, {}],
        [AnimationPlayer, {}],
      ],
    }),
    definePreset({
      id: "animation/state-machine",
      title: { "zh-CN": "动画状态机" },
      category: "animation",
      components: [
        [Transform2D, {}],
        [Sprite, {}],
        [AnimationStateMachine, {}],
      ],
    }),
    definePreset({
      id: "animation/bone",
      title: { "zh-CN": "骨骼" },
      category: "animation",
      components: [
        [Transform2D, {}],
        [AnimationPart, { id: "bone" }],
        [Bone2D, { length: 32 }],
      ],
    }),
    definePreset({
      id: "animation/skinned-mesh",
      title: { "zh-CN": "蒙皮网格" },
      category: "animation",
      components: [
        [Transform2D, {}],
        [SkinnedMesh2D, {}],
      ],
      children: {
        bone: [
          [Transform2D, {}],
          [AnimationPart, { id: "bone" }],
          [Bone2D, { length: 32 }],
        ],
      },
    }),
  ],
});
