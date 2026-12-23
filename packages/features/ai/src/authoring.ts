import { findAssets, readerKind, type DataKind } from "@takten/commands";
import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { Senses3D } from "./spatial";
import { compileTree, readTree, treesIn } from "./compile";
import { AiAgent, Senses, Squad, SquadMember, type AnyBrain } from "./index";

const tree = { asset: "behaviorTree", inSteps: true };
/** Tree files, for `dataKinds` of the project. Pass the brains that `aiPlugin` gets. */
export const behaviorTreeKind = (brains: readonly AnyBrain[]): DataKind =>
  readerKind({
    suffix: ".tree.json",
    read: (r) => {
      const tree = readTree(r, brains);
      // How large it is with the trees of other files is seen when it is loaded.
      if (treesIn(tree.root).size === 0) compileTree(r.at("root"), tree);
    },
    // Only tree nodes have a `file`, but a parameter can be called that too. States can be called `with`.
    assets: (data) => findAssets(data, (path) => path.at(-1) === "file" && path.at(-2) !== "with"),
  });

const state = { state: true } as const;
function perceptionFields(unit: string, names: string) {
  return {
    sightRange: { min: 0, unit, title: { "zh-CN": "视野距离" } },
    sightAngle: {
      angle: true,
      max: Math.PI,
      min: 0,
      title: { "zh-CN": "单侧视角", en: "Sight to each side" },
    },
    lookX: { advanced: true, title: { "zh-CN": "视线方向 X" } },
    lookY: { advanced: true, title: { "zh-CN": "视线方向 Y" } },
    targets: { names, bits: true, title: { "zh-CN": "寻找的层", en: "Looks for" } },
    blockers: { names, bits: true, title: { "zh-CN": "挡住视线的层", en: "View blocked by" } },
    hearing: { min: 0, step: 0.1, title: { "zh-CN": "听力倍数", en: "Hearing factor" } },
    hearAlongPaths: { title: { "zh-CN": "声音沿路径传播", en: "Sound follows paths" } },
    memory: { title: { "zh-CN": "记忆步数", en: "Steps of memory" } },
    every: { min: 1, title: { "zh-CN": "感知间隔步数", en: "Steps between looks" } },
    known: { ...state, title: { "zh-CN": "有发现", en: "Noticed something" } },
    target: { ...state, title: { "zh-CN": "目标" } },
    visible: { ...state, title: { "zh-CN": "看得见目标", en: "Sees the target" } },
    lastX: {
      ...state,
      unit,
      title: { "zh-CN": "最后发现位置 X", en: "Last noticed X" },
    },
    lastY: {
      ...state,
      unit,
      title: { "zh-CN": "最后发现位置 Y", en: "Last noticed Y" },
    },
    lastStep: { ...state, title: { "zh-CN": "最后发现的步数", en: "Last noticed in step" } },
    evidence: {
      ...state,
      title: { "zh-CN": "感知来源" },
      enumTitles: { sight: { "zh-CN": "视觉" }, noise: { "zh-CN": "声响" } },
    },
    pending: { ...state, title: { "zh-CN": "等待视野检查", en: "Sight check pending" } },
    deferred: {
      ...state,
      title: { "zh-CN": "延后原因", en: "Deferred by" },
      enumTitles: {
        scans: { "zh-CN": "扫描次数上限", en: "Scan limit" },
        candidates: { "zh-CN": "候选数量上限", en: "Candidate limit" },
        rays: { "zh-CN": "射线数量上限", en: "Ray limit" },
        capacity: { "zh-CN": "视野候选队列已满", en: "Sight queue full" },
      },
    },
    candidate: { ...state, title: { "zh-CN": "已检查的候选数", en: "Candidates checked" } },
    lastCandidate: { ...state, title: { "zh-CN": "上一个候选实体", en: "Last candidate checked" } },
    sampled: { ...state, title: { "zh-CN": "最近采样步数", en: "Last sample step" } },
    blocker: { ...state, title: { "zh-CN": "遮挡实体", en: "View blocked by entity" } },
  } as const;
}

export const spatialAuthoring = defineBuiltinAuthoring({
  components: [
    [
      Senses3D,
      {
        title: { "zh-CN": "三维感知", en: "3D senses" },
        fields: {
          ...perceptionFields("m", "physics3d"),
          lookZ: { advanced: true, title: { "zh-CN": "视线方向 Z" } },
          verticalAngle: {
            angle: true,
            min: 0,
            max: Math.PI,
            title: { "zh-CN": "垂直单侧视角", en: "Vertical half angle" },
          },
          footOffset: { unit: "m", title: { "zh-CN": "脚底偏移" } },
          lastZ: {
            ...state,
            unit: "m",
            title: { "zh-CN": "最后发现位置 Z", en: "Last noticed Z" },
          },
        },
      },
    ],
  ],
});

export const authoring = defineBuiltinAuthoring({
  components: [
    [
      AiAgent,
      {
        title: { "zh-CN": "AI 角色" },
        fields: {
          tree: { ...tree, title: { "zh-CN": "行为树", en: "Behaviour tree" } },
          every: { min: 1, title: { "zh-CN": "思考间隔步数", en: "Steps between decisions" } },
          running: { ...tree, ...state, title: { "zh-CN": "运行中的行为树" } },
          wake: { ...state, title: { "zh-CN": "下一步就思考" } },
          cells: { ...state, title: { "zh-CN": "各节点的记忆" } },
          board: { ...state, title: { "zh-CN": "黑板数据" } },
          results: { ...state, title: { "zh-CN": "各节点的结果" } },
        },
      },
    ],
    [
      Squad,
      {
        title: { "zh-CN": "小队" },
        fields: {
          melee: { title: { "zh-CN": "同时近战人数", en: "Melee attackers at once" } },
          ranged: { title: { "zh-CN": "同时远程人数", en: "Ranged attackers at once" } },
          interval: { title: { "zh-CN": "进攻间隔步数", en: "Steps between turns" } },
          limit: { min: 1, title: { "zh-CN": "单次进攻最多步数", en: "Longest turn in steps" } },
          nextTurn: { ...state, title: { "zh-CN": "下次进攻最早步数" } },
          boardId: { ...state, title: { "zh-CN": "小队黑板编号" } },
          board: { ...state, title: { "zh-CN": "小队黑板数据" } },
        },
      },
    ],
    [
      SquadMember,
      {
        title: { "zh-CN": "小队成员" },
        fields: {
          squad: { title: { "zh-CN": "小队" } },
          turn: { ...state, title: { "zh-CN": "当前进攻类型" } },
          turnEnd: { ...state, title: { "zh-CN": "进攻结束步数" } },
          asks: { ...state, title: { "zh-CN": "申请的进攻类型" } },
          askedAt: { ...state, title: { "zh-CN": "申请开始步数" } },
          askEnd: { ...state, title: { "zh-CN": "申请最后有效步数" } },
          priority: { ...state, title: { "zh-CN": "申请优先级" } },
          around: { ...state, title: { "zh-CN": "包围的目标", en: "Surrounds" } },
          placeX: { ...state, title: { "zh-CN": "相对包围目标的位置 X" } },
          placeY: { ...state, title: { "zh-CN": "相对包围目标的位置 Y" } },
        },
      },
    ],
    [
      Senses,
      {
        title: { "zh-CN": "感知" },
        fields: perceptionFields("px", "physics"),
      },
    ],
  ],
  presets: [
    definePreset({
      id: "ai/agent",
      title: { "zh-CN": "AI 角色", en: "AI agent" },
      category: "logic",
      components: [
        [Transform2D, {}],
        [Senses, {}],
        [AiAgent, {}],
      ],
    }),
  ],
});
