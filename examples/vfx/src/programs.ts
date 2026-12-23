import { compileParticleProgram, type ProgramEmitter } from "@takten/particles";

const integrate = { id: "travel", op: "integrate" } as const;
const fade = [
  { id: "cool", write: "fade", value: { op: "subtract", left: "lifetime", right: "age" } },
] as const;
const flame: ProgramEmitter = {
  id: "embers",
  priority: "ambient",
  space: "local",
  transform: "origin",
  rate: 230,
  lifetime: 1,
  capacity: 240,
  shape: { kind: "box", halfSize: { x: 0.39, y: 0.05, z: 0.39 } },
  speed: 2.7,
  update: [
    { id: "spiral", op: "orbit", rate: 9 },
    { id: "turbulence", op: "curl", strength: 1.5 },
    integrate,
  ],
  render: fade,
  publish: { death: "cooled" },
};
export const vortex = compileParticleProgram({
  channels: { cooled: 16 },
  emitters: [
    flame,
    {
      id: "smoke",
      priority: "ambient",
      capacity: 250,
      lifetime: 1,
      listen: ["cooled"],
      update: [
        { id: "slow", op: "drag", rate: 4 },
        { id: "eddy", op: "curl", strength: 2 },
        integrate,
      ],
      render: fade,
    },
  ],
});
export const dust =
  import.meta.env.PLATFORM === "web"
    ? compileParticleProgram({
        emitters: [
          {
            id: "dust",
            capacity: 1024,
            priority: "ambient",
            lifetime: 3,
            bursts: [{ at: 0, count: 1024 }],
            shape: { kind: "box", halfSize: { x: 2.3, y: 0.46, z: 2.3 } },
            update: [
              { id: "turn", op: "orbit", rate: 4.2 },
              { id: "pull", op: "attract", strength: 0.85 },
              integrate,
            ],
          },
        ],
      })
    : undefined;
export const debris = compileParticleProgram({
  emitters: [
    {
      id: "debris",
      capacity: 190,
      lifetime: 3,
      bursts: [{ at: 0, count: 180 }],
      transform: "origin",
      space: "local",
      shape: { kind: "box", halfSize: { x: 1.8, y: 0.35, z: 1.8 } },
      update: [
        { id: "turn", op: "orbit", rate: 3 },
        { id: "pull", op: "attract", strength: 0.6 },
        integrate,
      ],
      render: [
        { id: "twist", write: "rotation", value: { op: "multiply", left: "position", right: 3 } },
      ],
    },
  ],
});
export const fracture = compileParticleProgram({
  emitters: [
    {
      id: "shards",
      priority: "impact",
      capacity: 100,
      lifetime: 1,
      bursts: [{ at: 0, count: 100 }],
      shape: { kind: "model", source: "shell" },
      speed: 2.6,
      update: [{ id: "fall", op: "gravity", acceleration: { x: 0, y: -7, z: 0 } }, integrate],
      render: fade,
    },
    {
      id: "plume",
      priority: "impact",
      capacity: 80,
      lifetime: 1,
      bursts: [{ at: 0.12, count: 80 }],
      transform: "origin",
      shape: { kind: "cone", halfAngle: 0.85 },
      speed: 2.5,
      update: [integrate],
      render: fade,
    },
  ],
});
export const arc = compileParticleProgram({
  emitters: [
    { id: "bolt", priority: "impact", capacity: 1, lifetime: 1.5, bursts: [{ at: 0, count: 1 }] },
  ],
});
