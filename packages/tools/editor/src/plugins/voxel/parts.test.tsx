import { expect, test } from "bun:test";
import { evaluateVoxel } from "@takten/voxel";
import { act, useState } from "react";

import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom, loadTestCreateRoot } from "../../ui/testDomHarness";
import { partWords, voxel as words } from "../../client/messages/voxel";
import { recipeDocument } from "./model";
import { propose } from "./tools";

test(
  "the part tree follows parent links across interleaved edits, keeps folds and separates batch selection from the keyboard cursor",
  async () => {
    const createRoot = await loadTestCreateRoot();
    const {
      mods: { Parts },
    } = await compileEditorTestModule<typeof import("./parts")>({
      resolveFrom: import.meta.dir,
      code: `export { Parts } from "${import.meta.dir}/parts.tsx";`,
    });
    const grid = propose(evaluateVoxel(recipeDocument("blank", [8, 8, 8], [0, 0, 0], 0.01)), [
      { kind: "insertPart", part: "sibling" },
      { kind: "insertPart", part: "child", value: { parent: "body", ops: [] } },
      { kind: "insertPart", part: "tip", value: { parent: "child", ops: [] } },
    ]).next;
    function Panel() {
      const [part, focus] = useState("body");
      return (
        <Parts
          doc={grid.doc}
          boundParts={() => new Set()}
          grid={grid}
          part={part}
          status={1}
          focus={focus}
          op={undefined}
          solo={false}
          toggleSolo={() => {}}
          fg="gold"
          scope={{}}
          previewParts={() => undefined}
          preview={() => {}}
          frame={() => {}}
          select={() => {}}
        />
      );
    }
    const dom = installTestDom();
    const container = dom.doc.createElement("div");
    dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => root.render(<Panel />));
      const tree = container.querySelector('[role="tree"]')!;
      const rows = () => tree.querySelectorAll('[role="treeitem"]');
      const chosen = () =>
        rows()
          .filter((r) => r.getAttribute("aria-selected") === "true")
          .map((r) => r.getAttribute("aria-label"));
      const press = async (key: string) =>
        act(async () => {
          tree.dispatchEvent({ type: "keydown", bubbles: true, key, preventDefault() {} });
        });
      expect(tree.getAttribute("aria-label")).toBe(partWords.hierarchy);
      expect(rows().map((r) => r.getAttribute("aria-level"))).toEqual(["1", "2", "3", "1"]);
      await press("ArrowRight");
      expect(chosen()).toEqual(["child"]);
      await press("ArrowLeft");
      await press("ArrowDown");
      expect(chosen()).toEqual(["sibling"]);
      expect(rows()).toHaveLength(3);
      await act(async () => container.querySelector(`[aria-label="${words.distribute}"]`)!.click());
      await press("ArrowUp");
      expect(chosen()).toEqual(["sibling"]);
      await press(" ");
      expect(chosen()).toEqual(["child", "sibling"]);
      await press("ArrowRight");
      expect(rows()).toHaveLength(4);
      await press("Escape");
      expect(chosen()).toEqual(["sibling"]);
      await press("Home");
      await press("ArrowLeft");
      expect(rows()).toHaveLength(2);
      await press("ArrowRight");
      expect(chosen()).toEqual(["body"]);
      expect(rows()).toHaveLength(4);
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  },
  EDITOR_TEST_BUILD_TIMEOUT_MS,
);
