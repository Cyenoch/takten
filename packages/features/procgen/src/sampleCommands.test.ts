import { expect, test } from "bun:test";
import {
  CommandError,
  EditSession,
  parseData,
  projectCommands,
  type DataRoot,
} from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";

import { wfcKind } from "./authoring";
import type { WfcDef } from "./tilemap";

const me = "user:a";
const EXISTING = "assets/country.wfc.json";
const CREATED = "assets/fresh.wfc.json";
const SAMPLE_A = { rows: ["1:0,0 1:1,0 1:0,0", "1:1,0 1:1,0 1:1,0", "1:0,0 1:1,0 1:0,0"] };
const SAMPLE_B = { rows: ["1:2,0 1:1,0 1:2,0", "1:1,0 1:2,0 1:1,0", "1:2,0 1:1,0 1:2,0"] };

function makeSession() {
  const existing: WfcDef = {
    tileset: "country.tileset.json",
    model: "patterns",
    turn: true,
    mirror: true,
    samples: [SAMPLE_A],
    names: { grass: "1:0,0", path: "1:1,0" },
    symmetric: { grass: "all" },
  };
  const registry = new ComponentRegistry();
  return new EditSession({
    registry,
    documents: new Map(),
    data: new Map<string, DataRoot>([
      [EXISTING, parseData(wfcKind, JSON.stringify(existing), EXISTING)],
    ]),
    kinds: [wfcKind],
    commands: projectCommands({ registry, dataKinds: [wfcKind] }),
    assetsDir: "assets",
  });
}

test("wfc.createRules creates rules reusing sibling tile names, rejects duplicates, and supports undo/redo", () => {
  const session = makeSession();
  session.run(
    "wfc.createRules",
    {
      file: CREATED,
      tileset: "country.tileset.json",
      samples: [SAMPLE_A],
      turns: true,
      symmetric: { "1:0,0": "all" },
    },
    me,
  );
  const made = session.data.get(CREATED) as unknown as WfcDef;
  expect(made.names).toEqual({ grass: "1:0,0", path: "1:1,0" });
  expect(made.symmetric).toEqual({ grass: "all" });
  expect(made.samples).toHaveLength(1);

  expect(() =>
    session.run(
      "wfc.createRules",
      { file: CREATED, tileset: "country.tileset.json", samples: [SAMPLE_A] },
      me,
    ),
  ).toThrow(CommandError);

  session.undo(me);
  expect(session.data.has(CREATED)).toBe(false);
  session.redo(me);
  expect(session.data.has(CREATED)).toBe(true);
});

test("wfc.addSamples preserves sequential samples, keeps known tile symmetries, and rejects missing files", () => {
  const session = makeSession();
  session.run(
    "wfc.addSamples",
    {
      file: EXISTING,
      samples: [SAMPLE_B],
      symmetric: { "1:0,0": "leftRight", "1:2,0": "both" },
    },
    me,
  );
  session.run(
    "wfc.addSamples",
    {
      file: EXISTING,
      samples: [SAMPLE_A],
    },
    me,
  );

  const updated = session.data.get(EXISTING) as unknown as WfcDef;
  expect(updated.samples).toHaveLength(3);
  // Existing symmetry for 1:0,0 ("grass") is preserved; only the newly seen tile 1:2,0 is added.
  expect(updated.symmetric).toEqual({ grass: "all", "1:2,0": "both" });

  expect(() =>
    session.run("wfc.addSamples", { file: "assets/missing.wfc.json", samples: [SAMPLE_A] }, me),
  ).toThrow("assets/missing.wfc.json");

  session.undo(me);
  expect((session.data.get(EXISTING) as unknown as WfcDef).samples).toHaveLength(2);
  session.undo(me);
  expect((session.data.get(EXISTING) as unknown as WfcDef).samples).toHaveLength(1);
});

function catchCommandError(work: () => void): CommandError {
  try {
    work();
  } catch (error) {
    if (error instanceof CommandError) return error;
    throw error;
  }
  throw new Error("expected CommandError");
}

test("wfc.createRules and wfc.addSamples validate samples with the bounded WFC reader before expanding rows", () => {
  const session = makeSession();
  const mistyped = {
    rows: ["1:0,0 1:1,0 1:0,0", "1:1,0 not-a-tile 1:1,0", "1:0,0 1:1,0 1:0,0"],
  };

  const createBad = catchCommandError(() =>
    session.run(
      "wfc.createRules",
      { file: CREATED, tileset: "country.tileset.json", samples: [mistyped] },
      me,
    ),
  );
  expect(createBad.code).toBe("INVALID_DOCUMENT");
  expect(createBad.issues[0]?.file).toBe(CREATED);
  expect(createBad.issues[0]?.path).toBe("/samples/0/rows/1");

  const addBad = catchCommandError(() =>
    session.run("wfc.addSamples", { file: EXISTING, samples: [mistyped] }, me),
  );
  expect(addBad.code).toBe("INVALID_DOCUMENT");
  expect(addBad.issues[0]?.file).toBe(EXISTING);
  expect(addBad.issues[0]?.path).toBe("/samples/1/rows/1");

  // Unbounded run-length row is rejected before `readPattern` expands it.
  const huge = {
    rows: ["999999999*1:0,0", "1:0,0 1:1,0 1:0,0", "1:0,0 1:1,0 1:0,0"],
  };
  const createHuge = catchCommandError(() =>
    session.run(
      "wfc.createRules",
      { file: CREATED, tileset: "country.tileset.json", samples: [huge] },
      me,
    ),
  );
  expect(createHuge.code).toBe("INVALID_DOCUMENT");
  expect(createHuge.issues[0]?.path).toBe("/samples/0/rows/0");

  const addHuge = catchCommandError(() =>
    session.run("wfc.addSamples", { file: EXISTING, samples: [huge] }, me),
  );
  expect(addHuge.code).toBe("INVALID_DOCUMENT");
  expect(addHuge.issues[0]?.path).toBe("/samples/1/rows/0");
});
