import { expect, test } from "bun:test";
import { ComponentRegistry } from "@takten/scene";
import type { HistoryItem } from "@takten/session/client";

import { describeStep } from "../../client/changes";
import { EXPONENTIAL_DAMPING_EDIT } from "./model";
import { valueName } from "./names";

const file = "assets/fx/embers.particle.json";
const files = [{ suffix: ".particle.json", valueName, apply() {} }];
const describe = (change: Partial<HistoryItem>) =>
  describeStep(new ComponentRegistry(), (_, id) => id, files, {
    id: 1,
    source: "user:a",
    label: "particles.edit",
    commands: [],
    time: 0,
    applied: true,
    moves: [],
    values: [],
    changes: change.values?.length ?? 0,
    ...change,
  });
const set = (path: string, value?: unknown) =>
  ({ name: "data.set", input: { file, path: path.split("."), value } }) as never;
const one = (path: string, before?: unknown, after?: unknown, label = "particles.edit") =>
  describe({
    label,
    commands: [set(path, after)],
    values: [{ file, path: path.split("."), before, after } as never],
  });

test("undo history displays the units of the damping mode that was edited", () => {
  expect(one("damping", 20, 40)).toBe("Set Damping on embers from 20 px/s² to 40 px/s²");
  expect(one("damping.max", 2, 4, EXPONENTIAL_DAMPING_EDIT)).toBe(
    "Set Max Damping on embers from 2 1/s to 4 1/s",
  );
});

test("a step in an effect names the value like the panel, from what to what", () => {
  expect(one("lifetime", 0.6, 1.2)).toBe("Set Lifetime on embers from 0.6 s to 1.2 s");
  expect(one("lifetime.1", 1, 2)).toBe("Set Max Lifetime on embers from 1 s to 2 s");
  expect(one("spread", undefined, Math.PI / 2)).toBe("Set Spread Angle on embers to 90°");
  expect(one("blend", "normal", "add")).toBe("Set Blend on embers from Normal to Add");
  expect(one("dampingMode", "linear", "exponential")).toBe(
    "Set Damping Mode on embers from Linear to Exponential",
  );
  expect(one("loop", true, false)).toBe("Set Loop on embers from On to Off");
  expect(one("rate", 5)).toBe("Reset Rate per Second in embers to default");
  expect(one("gravity.1", 0, 40)).toBe("Set Gravity Y on embers from 0 px/s² to 40 px/s²");
  expect(one("bursts.1.count", 10, 20)).toBe("Set Bursts 2 Count on embers from 10 to 20");
  expect(one("trail.seconds", 0.2, 0.4)).toBe("Set Trail Length on embers from 0.2 s to 0.4 s");
  expect(one("shape.points.3", 0, 8)).toBe(
    "Set Emitter Shape Point 2 Y on embers from 0 px to 8 px",
  );
  expect(one("attractors.0.strength", 400, 500)).toBe(
    "Set Attractors 1 Strength on embers from 400 px/s² to 500 px/s²",
  );
  expect(one("trail.points", 8, 12)).toBe("Set Trail Points on embers from 8 to 12");
  expect(one("color.1.color", "#ffff00", "#ff0000")).toBe(
    "Set Color over Lifetime on embers from #ffff00 to #ff0000",
  );
  expect(one("frames", 12, 24)).toBe("Set Animation FPS on embers from 12 to 24");
  expect(one("frames", 12, "life")).toBe("Changed Frame Mode on embers");
  // The panel shows an angle, of which this is the y.
  expect(one("collision.planes.0.normal.1", -1, 1)).toBe(
    "Changed Collision Planes 1 Normal on embers",
  );
  expect(one("scale.curve.0.v", 1, 2)).toBe("Set Scale Over Lifetime Value on embers from 1 to 2");
});

test("a step that sets a list or a part is named by where it did", () => {
  const stops = [{ t: 0, color: "#ffff00" }];
  expect(describe({ commands: [set("color", stops)], changes: 1 })).toBe(
    "Changed Color over Lifetime on embers",
  );
  expect(describe({ commands: [set("collision.planes", [])], changes: 1 })).toBe(
    "Changed Collision Planes on embers",
  );
});
