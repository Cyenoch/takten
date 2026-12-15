import { expect, setDefaultTimeout } from "bun:test";
import { runSnapshotTests } from "../../physics2d-box2d/src/testing/snapshotTests";
import { newInstance } from "./testing/instances";
import { rapierCave } from "./testing/rapierCave";

setDefaultTimeout(30_000);
runSnapshotTests(
  () => rapierCave({ rapier: newInstance(), imageBytes: 1_000_000 }),
  (physics) => expect(physics.counts().blocks).toBeGreaterThan(5),
);
