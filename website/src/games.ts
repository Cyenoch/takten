export const games = [
  {
    id: "frostline",
    title: "Frostline",
    genre: ["3D battle royale", "3D 体素大逃杀"],
    description: [
      "Track 31 rivals across the snow. Follow fresh footprints, listen for gunfire and move before the storm cuts off your escape.",
      "雪原上还有 31 名对手。循着脚印追踪，听枪声判断方位，在风暴封路前抢占掩体。",
    ],
    features: [
      "Skeletal blending, 3D navigation and spatial audio",
      "骨骼动画混合、3D 寻路与空间音频",
    ],
  },
  {
    id: "emberfall",
    title: "Emberfall",
    genre: ["2D action", "2D 动作"],
    description: [
      "Light three altars to break the guardian’s shield. Each lit altar echoes your pulse, so lure enemies into range.",
      "收集余烬，点亮三座祭坛，击破守卫的护盾。把敌人引到祭坛旁，让提灯和祭坛一同释放光波。",
    ],
    features: [
      "Dynamic lights, particle effects and AI perception",
      "动态光照、粒子特效与 AI 感知",
    ],
  },
] as const;
