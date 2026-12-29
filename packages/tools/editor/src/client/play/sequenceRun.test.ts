import { expect, test } from "bun:test";
import { Animations, animationPlugin } from "@takten/animation";
import { compileTimelineData } from "@takten/animation/documents";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineComponent, i32 } from "@takten/ecs";
import { affine3D } from "@takten/math";
import { transformPlugin } from "@takten/transform";

import {
  cutTo,
  duplicateCamera,
  newSequence,
  setChannel,
} from "../../plugins/animation/sequenceEditing";
import { worldContact } from "./sequencePicture";
import { SequenceRun } from "./sequenceRun";

const file = "sequences/entry.timeline.json";
const role = { kind: "actor", id: "traveller", property: "speed" };
const scene = newSequence("station.scene", 60);
const script = setChannel(
  cutTo(duplicateCamera(scene, "main", "platform"), 91, "platform"),
  role,
  0,
  2,
);
const Distance = defineComponent("Distance", { value: i32() });

function start() {
  const jumps: number[] = [];
  let sampled = 0;
  const app = buildTestApp(
    createApp({ maxEntities: 4 })
      .component(Distance)
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(animationPlugin())
      .system("update", "walk", (app) => {
        const paths = app.get(Animations);
        const actor = app.world.spawn();
        app.world.add(actor, Distance, { value: 0 });
        return () => {
          const speed = paths
            .spatialSequenceOf(paths.timeline(file))
            .valueAt("actor", role.id, role.property, app.stepIndex);
          app.world.setField(
            actor,
            Distance,
            "value",
            app.world.getField(actor, Distance, "value") + Number(speed),
          );
        };
      })
      .presentationFrame("pose", (app) => () => {
        sampled = app.stepIndex;
      }),
  );
  const paths = app.get(Animations);
  const handle = paths.replaceTimeline(file, compileTimelineData(script, file));
  const unbind = paths.bindSpatialSequence(handle, () => app.stepIndex);
  app.onTimelineSeek((delta) => jumps.push(delta));
  const run = new SequenceRun(app, file, script);
  function seek(step: number) {
    run.seek(step);
    while (!run.advance(10)) {
      /* finish the requested frame in bounded slices */
    }
    return {
      step: sampled,
      shot: paths.spatialSequenceOf(handle).shotAt(sampled).camera,
      hash: app.world.stateHash(),
    };
  }
  return { app, run, seek, jumps, unbind };
}

test("scrub, change motion and resume through the same cut with the bound game", () => {
  const { app, run, seek, jumps } = start();
  expect(seek(0).step).toBe(0);
  const original = seek(235);
  expect(seek(90).shot).toBe("main");
  expect(seek(91).shot).toBe("platform");
  expect(seek(235)).toEqual(original);
  expect(jumps.slice(-3)).toEqual([-145, 1, 144]);
  expect(app.executionPhase).toBe("scrub_resim");
  const newLens = setChannel(
    script,
    { kind: "camera3d", id: "platform", property: "focalLength" },
    91,
    70,
  );
  run.replace(newLens);
  expect(seek(235)).toEqual(original);
  run.replace(setChannel(script, role, 0, 4));
  expect(seek(235).hash).not.toBe(original.hash);
  run.replace(script);
  expect(seek(235)).toEqual(original);
  seek(90);
  run.play(1);
  expect(app.stepIndex).toBe(91);
  expect(app.executionPhase).toBe("playing");
  expect(seek(235)).toEqual(original);
  run.dispose();
});

test("preempt a long seek without presenting intermediate steps, reject mismatched frames", () => {
  const { run, seek, unbind, jumps } = start();
  seek(0);
  run.seek(230);
  expect(run.advance(0)).toBe(false);
  expect(seek(12).step).toBe(12);
  expect(jumps.at(-1)).toBe(12);
  expect(() => seek(300)).toThrow(/300/);
  unbind();
  expect(() => seek(12)).toThrow(/sequence/);
  run.dispose();
});

test("the inspected point and its penetration use the displayed actor's basis", () => {
  const transform = { ...affine3D.identity(), m00: 2, m01: 1, m11: 3, m03: 5 };
  const contact = {
    id: "boot",
    joint: "toe",
    kind: "plant",
    weight: 1,
    position: { x: 1, y: 0, z: 0 },
    target: { x: 1.5, y: 0.2, z: 0 },
    normal: { x: 0, y: 1, z: 0 },
    penetration: 0.2,
    residual: Math.hypot(0.5, 0.2),
    reachable: true,
  } as const;
  const point = worldContact(transform, contact);
  expect(point.position).toEqual({ x: 7, y: 0, z: 0 });
  expect(point.penetration).toBeCloseTo(0.6);
  expect(point.residual).toBeCloseTo(Math.hypot(1.2, 0.6));
  const probe = worldContact(transform, {
    ...contact,
    kind: "clearance",
    target: { x: 1, y: 0.2, z: 0 },
  });
  expect(probe.target.x).toBeCloseTo(7);
  expect(probe.target.y).toBeCloseTo(0.6);
  expect(probe.residual).toBeCloseTo(0.6);
});
