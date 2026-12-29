import { defineBuiltinAuthoring, definePreset, migrateListCounts } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { NavAgent3D } from "./spatial/agent";
import { MAX_AREAS } from "./areas";
import { MAX_LINES } from "./avoidance";
import {
  MAX_OBSTACLE_POINTS,
  NAV_ARRIVED,
  NAV_FLOW,
  NAV_IDLE,
  NAV_LINK,
  NAV_MOVING,
  NAV_PATH,
  NAV_UNREACHABLE,
  NavAgent,
  NavAvoidance,
  NavLink,
  NavObstacle,
} from "./components";

const distance = { min: 0, unit: "px" };
const state = { state: true } as const;
const floor = { advanced: true, title: { "zh-CN": "楼层", en: "Floor" } } as const;
/** Layers of ground, links and avoidance, named by the project. */
const layers = { names: "navigation", bits: true } as const;
/** Only agents in flow mode read it. */
const flowOnly = { onlyFor: { field: "mode", values: ["flow"] } } as const;
const avoided = { advanced: true, onlyFor: { field: "avoid", values: [true] } } as const;

export const spatialAuthoring = defineBuiltinAuthoring({
  components: [
    [
      NavAgent3D,
      {
        version: 2,
        migrations: { 1: (fields) => fields },
        title: { "zh-CN": "三维寻路角色", en: "3D navigation agent" },
        fields: {
          speed: { min: 0, unit: "m/s", title: { "zh-CN": "移动速度" } },
          acceleration: { min: 0, unit: "m/s²", title: { "zh-CN": "加速度" } },
          turnRate: { min: 0, unit: "rad/s", title: { "zh-CN": "转向速率" } },
          stopDistance: { min: 0, unit: "m", title: { "zh-CN": "停止距离" } },
          footOffset: { unit: "m", title: { "zh-CN": "脚底偏移" } },
          drive: { title: { en: "Drive character motor", "zh-CN": "驱动角色运动" } },
          partial: { title: { en: "Allow partial paths", "zh-CN": "允许部分路径" } },
          continuation: { title: { en: "Continue long routes", "zh-CN": "分段跟随长路径" } },
          suffixHead: { ...state, title: { en: "First suffix slot", "zh-CN": "后续路径首槽位" } },
          suffixCount: { ...state, title: { en: "Retained entries", "zh-CN": "后续路径项数" } },
          suffixRequired: { ...state, title: { en: "Slots requested", "zh-CN": "申请槽位数" } },
          suffixAvailable: {
            ...state,
            title: { en: "Free slots at request", "zh-CN": "申请时可用槽位数" },
          },
          refill: { ...state, title: { en: "Refill pending", "zh-CN": "等待补充路径" } },
          priority: { title: { en: "Avoidance priority", "zh-CN": "避让优先级" } },
          horizon: { min: 0, unit: "s", title: { en: "Time ahead", "zh-CN": "提前避让时间" } },
          layers: { ...layers, title: { "zh-CN": "所在层", en: "Own layers" } },
          mask: { ...layers, title: { "zh-CN": "避让的层", en: "Avoids" } },
          status: {
            ...state,
            title: { "zh-CN": "寻路状态" },
            enumTitles: {
              idle: { "zh-CN": "空闲" },
              pending: { "zh-CN": "等待寻路" },
              walking: { "zh-CN": "行走中" },
              traversing: { "zh-CN": "穿越链接中" },
              arrived: { "zh-CN": "已抵达" },
              partial: { "zh-CN": "仅部分可达" },
              blocked: { "zh-CN": "受阻" },
              unreachable: { "zh-CN": "无法到达" },
              outside: { "zh-CN": "超出地图" },
              ambiguous: { "zh-CN": "楼层不明确" },
              invalid: { "zh-CN": "无效请求" },
              capacity: { "zh-CN": "超出容量" },
            },
          },
          resource: {
            ...state,
            title: { "zh-CN": "耗尽的资源", en: "Resource exhausted" },
            enumTitles: {
              corridor: { "zh-CN": "路径走廊" },
              suffix: { "zh-CN": "后续路径空间" },
              frontier: { "zh-CN": "待搜索节点" },
              expansions: { "zh-CN": "扩展次数" },
            },
          },
          goalX: { ...state, unit: "m", title: { "zh-CN": "目标位置 X", en: "Goal X" } },
          goalY: { ...state, unit: "m", title: { "zh-CN": "目标位置 Y", en: "Goal Y" } },
          goalZ: { ...state, unit: "m", title: { "zh-CN": "目标位置 Z", en: "Goal Z" } },
          goalFloor: { ...state, title: { "zh-CN": "目标楼层", en: "Goal floor" } },
          yieldTo: { ...state, title: { "zh-CN": "让行对象", en: "Yield to" } },
          bayX: { ...state, unit: "m", title: { "zh-CN": "避让点 X", en: "Passing bay X" } },
          bayZ: { ...state, unit: "m", title: { "zh-CN": "避让点 Z", en: "Passing bay Z" } },
          wait: { ...state, title: { "zh-CN": "等待步数", en: "Wait steps" } },
          generation: { ...state, title: { "zh-CN": "请求编号", en: "Request number" } },
          motor: { ...state, title: { "zh-CN": "运动控制权编号", en: "Motor claim" } },
          retries: { ...state, title: { "zh-CN": "重试次数", en: "Retries" } },
          stalled: { ...state, title: { "zh-CN": "停滞步数", en: "Stalled steps" } },
          remaining: {
            ...state,
            unit: "m",
            title: { "zh-CN": "上次推进时到拐点的距离", en: "Distance at last progress" },
          },
          vx: { ...state, unit: "m/s", title: { "zh-CN": "期望速度 X", en: "Desired velocity X" } },
          vz: { ...state, unit: "m/s", title: { "zh-CN": "期望速度 Z", en: "Desired velocity Z" } },
          floor: { ...state, title: { "zh-CN": "当前楼层", en: "Current floor" } },
          corner: { ...state, title: { "zh-CN": "当前拐点", en: "Current corner" } },
          count: { ...state, title: { "zh-CN": "拐点数", en: "Corner count" } },
          length: { ...state, title: { "zh-CN": "走廊多边形数", en: "Corridor polygon count" } },
          incomplete: { ...state, title: { "zh-CN": "路径不完整", en: "Incomplete path" } },
          cost: { ...state, title: { "zh-CN": "路径代价", en: "Path cost" } },
          polygons: { ...state, title: { "zh-CN": "走廊多边形", en: "Corridor polygons" } },
          xs: { ...state, unit: "m", title: { "zh-CN": "拐点坐标 X", en: "Corner X" } },
          ys: { ...state, unit: "m", title: { "zh-CN": "拐点坐标 Y", en: "Corner Y" } },
          zs: { ...state, unit: "m", title: { "zh-CN": "拐点坐标 Z", en: "Corner Z" } },
          crossings: { ...state, title: { "zh-CN": "穿越链接", en: "Crossing links" } },
        },
      },
    ],
  ],
});

export const authoring = defineBuiltinAuthoring({
  components: [
    [
      NavAgent,
      {
        version: 2,
        migrations: { 1: (fields) => fields },
        title: { "zh-CN": "寻路角色" },
        fields: {
          floor,
          speed: { min: 0, unit: "px/s", title: { "zh-CN": "移动速度" } },
          radius: { ...distance, title: { "zh-CN": "半径" } },
          stopDistance: { ...distance, title: { "zh-CN": "到达距离" } },
          acceleration: { min: 0, unit: "px/s²", advanced: true, title: { "zh-CN": "加速度" } },
          turnRate: {
            min: 0,
            step: 0.1,
            unit: "rad/s",
            advanced: true,
            title: { "zh-CN": "转向速度" },
          },
          slowRadius: { ...distance, advanced: true, title: { "zh-CN": "减速距离" } },
          layers: { ...layers, title: { "zh-CN": "可走的层", en: "Walks on" } },
          mode: {
            enum: { path: NAV_PATH, flow: NAV_FLOW },
            enumTitles: {
              path: { "zh-CN": "单独寻路", en: "Own path" },
              flow: { "zh-CN": "共用流场", en: "Shared flow field" },
            },
            title: { "zh-CN": "寻路方式" },
          },
          partial: { title: { "zh-CN": "到不了时靠近", en: "Goes as near as possible" } },
          moveTransform: {
            advanced: true,
            title: { "zh-CN": "直接移动实体", en: "Moves the entity itself" },
          },
          goalX: { unit: "px", advanced: true, title: { "zh-CN": "目的地 X" } },
          goalY: { unit: "px", advanced: true, title: { "zh-CN": "目的地 Y" } },
          goalFloor: { advanced: true, title: { "zh-CN": "目的地楼层", en: "Goal floor" } },
          status: {
            enum: {
              idle: NAV_IDLE,
              moving: NAV_MOVING,
              arrived: NAV_ARRIVED,
              unreachable: NAV_UNREACHABLE,
              link: NAV_LINK,
            },
            enumTitles: {
              idle: { "zh-CN": "空闲" },
              moving: { "zh-CN": "移动中" },
              arrived: { "zh-CN": "已到达" },
              unreachable: { "zh-CN": "无法到达" },
              link: { "zh-CN": "正在走导航链接", en: "Crossing a link" },
            },
            advanced: true,
            title: { "zh-CN": "状态" },
          },
          vx: { ...state, unit: "px/s", title: { "zh-CN": "速度 X", en: "Velocity X" } },
          vy: { ...state, unit: "px/s", title: { "zh-CN": "速度 Y", en: "Velocity Y" } },
          link: { ...state, title: { "zh-CN": "正在走的导航链接", en: "Link being crossed" } },
          driven: { ...state, title: { "zh-CN": "由物理移动" } },
          linkX: { ...state, title: { "zh-CN": "导航链接终点 X" } },
          linkY: { ...state, title: { "zh-CN": "导航链接终点 Y" } },
          linkFloor: { ...state, title: { "zh-CN": "导航链接终点楼层", en: "Link exit floor" } },
          linkManual: { ...state, title: { "zh-CN": "由游戏控制通过" } },
          cornerX: { ...state, title: { "zh-CN": "各路径点 X" } },
          cornerY: { ...state, title: { "zh-CN": "各路径点 Y" } },
          cornerFloor: { ...state, title: { "zh-CN": "各路径点楼层", en: "Waypoint floors" } },
          cornerLink: { ...state, title: { "zh-CN": "各路径点的导航链接" } },
          cornerCount: { ...state, title: { "zh-CN": "路径点数" } },
          corner: { ...state, title: { "zh-CN": "正在前往的路径点" } },
          pathPartial: { ...state, title: { "zh-CN": "路径到不了目的地" } },
          pathCut: { ...state, title: { "zh-CN": "路径过长被截断" } },
          endX: { ...state, title: { "zh-CN": "路径终点 X" } },
          endY: { ...state, title: { "zh-CN": "路径终点 Y" } },
          endFloor: { ...state, title: { "zh-CN": "路径终点楼层", en: "Path end floor" } },
          pathNone: { ...state, title: { "zh-CN": "没有路径" } },
          pathLeft: { ...state, title: { "zh-CN": "截断后剩余代价" } },
          searchAt: { ...state, title: { "zh-CN": "下次寻路的步数" } },
          pathStart: { ...state, title: { "zh-CN": "上次寻路起点格" } },
          pathGoalX: { ...state, title: { "zh-CN": "上次寻路目的地 X" } },
          pathGoalY: { ...state, title: { "zh-CN": "上次寻路目的地 Y" } },
          pathGoalFloor: {
            ...state,
            title: { "zh-CN": "上次寻路目的地楼层", en: "Last goal floor" },
          },
          pathLayers: { ...state, title: { "zh-CN": "上次寻路可走的层" } },
          pathRadius: { ...state, title: { "zh-CN": "上次寻路半径" } },
          flowNode: { ...state, ...flowOnly, title: { "zh-CN": "正在前往的流场点" } },
          flowing: { ...state, ...flowOnly, title: { "zh-CN": "正在跟随流场" } },
        },
      },
    ],
    [
      NavAvoidance,
      {
        title: { "zh-CN": "避让" },
        fields: {
          distance: { ...distance, title: { "zh-CN": "避让距离" } },
          horizon: {
            min: 0,
            step: 0.1,
            unit: "s",
            title: { "zh-CN": "提前避让时间", en: "Time ahead" },
          },
          maxNeighbors: { min: 0, max: MAX_LINES, title: { "zh-CN": "最多避让人数" } },
          layers: { ...layers, title: { "zh-CN": "所在层", en: "Own layers" } },
          mask: { ...layers, title: { "zh-CN": "避让的层", en: "Avoids" } },
        },
      },
    ],
    [
      NavObstacle,
      {
        version: 3,
        migrations: { 1: migrateListCounts, 2: (fields) => fields },
        title: { "zh-CN": "导航障碍物" },
        fields: {
          floor,
          radius: {
            ...distance,
            // A polygon has its points and no radius.
            onlyFor: { field: "pointCount", values: [0] },
            title: { "zh-CN": "半径" },
          },
          points: { unit: "px", title: { "zh-CN": "顶点" } },
          pointCount: {
            min: 0,
            max: MAX_OBSTACLE_POINTS,
            countOf: { field: "points", size: 2 },
            title: { "zh-CN": "顶点数" },
          },
          avoid: { title: { "zh-CN": "让角色避开", en: "Agents steer around it" } },
          carve: { title: { "zh-CN": "改变地图", en: "Changes the map" } },
          area: {
            min: 0,
            max: MAX_AREAS - 1,
            onlyFor: { field: "carve", values: [true] },
            title: { "zh-CN": "导航区域", en: "Navigation area" },
          },
          vx: { ...avoided, unit: "px/s", title: { "zh-CN": "速度 X", en: "Velocity X" } },
          vy: { ...avoided, unit: "px/s", title: { "zh-CN": "速度 Y", en: "Velocity Y" } },
          layers: { ...layers, onlyFor: avoided.onlyFor, title: { "zh-CN": "所在层" } },
        },
      },
    ],
    [
      NavLink,
      {
        version: 2,
        migrations: { 1: (fields) => fields },
        title: { "zh-CN": "导航链接" },
        fields: {
          startX: { unit: "px", title: { "zh-CN": "起点 X" } },
          startY: { unit: "px", title: { "zh-CN": "起点 Y" } },
          startFloor: { title: { "zh-CN": "起点楼层", en: "Start floor" } },
          endX: { unit: "px", title: { "zh-CN": "终点 X" } },
          endY: { unit: "px", title: { "zh-CN": "终点 Y" } },
          endFloor: { title: { "zh-CN": "终点楼层", en: "End floor" } },
          bidirectional: { title: { "zh-CN": "双向通行" } },
          layers: { ...layers, title: { "zh-CN": "所在层" } },
          enterCost: { min: 0, title: { "zh-CN": "进入代价" } },
          travelCost: {
            min: 0,
            step: 0.1,
            title: { "zh-CN": "每单位长度代价", en: "Cost per unit of length" },
          },
          snap: {
            ...distance,
            advanced: true,
            title: { "zh-CN": "吸附距离", en: "Snap distance" },
          },
          manual: { title: { "zh-CN": "由游戏控制通过", en: "Crossed by the game" } },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "navigation/agent",
      title: { "zh-CN": "寻路角色" },
      category: "navigation",
      components: [
        [Transform2D, {}],
        [NavAgent, {}],
      ],
    }),
    definePreset({
      id: "navigation/crowd-agent",
      title: { "zh-CN": "避让寻路角色" },
      category: "navigation",
      components: [
        [Transform2D, {}],
        [NavAgent, { mode: "flow", radius: 6, stopDistance: 24 }],
        [NavAvoidance, {}],
      ],
    }),
    definePreset({
      id: "navigation/round-obstacle",
      title: { "zh-CN": "圆形障碍物" },
      category: "navigation",
      components: [
        [Transform2D, {}],
        [NavObstacle, { radius: 16 }],
      ],
    }),
    definePreset({
      id: "navigation/carving-obstacle",
      title: { "zh-CN": "挖洞障碍物" },
      category: "navigation",
      components: [
        [Transform2D, {}],
        [
          NavObstacle,
          {
            carve: true,
            // Items are stored in the order of their keys.
            points: {
              "a-x": -16,
              "a-y": -16,
              "b-x": 16,
              "b-y": -16,
              "c-x": 16,
              "c-y": 16,
              "d-x": -16,
              "d-y": 16,
            },
          },
        ],
      ],
    }),
    definePreset({
      id: "navigation/link",
      title: { "zh-CN": "导航链接" },
      category: "navigation",
      components: [
        [Transform2D, {}],
        [NavLink, { endX: 64 }],
      ],
    }),
  ],
});
