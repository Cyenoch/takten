import { readerKind } from "@takten/commands";
import { defineBuiltinAuthoring } from "@takten/scene";

import { addWfcSamples, createWfcRules } from "./sampleCommands";
import { readWfc, type WfcDef } from "./wfcDef";

export { scatterObjects } from "./editing/scatterObjects";
export { explainTiles, generateTiles, wfcExplainInput } from "./command";
export { addWfcSamples, createWfcRules } from "./sampleCommands";

/**
 * Makes `*.wfc.json` files editable, with the commands that write nothing but rules: list it in `dataKinds` of
 * `src/authoring.ts`. `generateTiles` also needs maps and tile sets, so the project lists it in `commands` itself.
 */
export const wfcKind = readerKind({
  suffix: ".wfc.json",
  read: readWfc,
  assets: (data) => [{ path: ["tileset"], asset: (data as unknown as WfcDef).tileset }],
  commands: [createWfcRules, addWfcSamples],
});

/** Empty: this package has no components. Tools import every feature the same way. */
export const authoring = defineBuiltinAuthoring({ components: [] });
