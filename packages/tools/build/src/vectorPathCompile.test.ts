import { describe, expect, test } from "bun:test";
import { VectorPathError } from "@takten/ui";

import { transformTsxAutoReactive } from "./tsxAutoReactiveTransform";
import { compileIconPath, compileVectorPath } from "./vectorPathCompile";

describe("Tool-side vector path compilation & TSX transforms (Change #11)", () => {
  test("compiles curved stroke icons and holes through public PixiJS GraphicsPath without DOM", () => {
    const iconRes = compileIconPath(
      "M 10 20 C 10 8 38 8 38 20 S 66 32 66 20",
      { x: 0, y: 0, width: 80, height: 40 },
      { source: "wave.svg" },
    );
    expect(iconRes.verification.pixiMatchedGeometry).toBe(true);
    expect(iconRes.icon.strokes.length).toBe(1);
    expect(iconRes.verification.pixiInstructionCount).toBeGreaterThan(0);
    expect(iconRes.verification.contourCount).toBe(1);
    for (const stroke of iconRes.icon.strokes) {
      for (let i = 0; i < stroke.length; i += 2) {
        expect(stroke[i]!).toBeGreaterThanOrEqual(0);
        expect(stroke[i]!).toBeLessThanOrEqual(24);
        expect(stroke[i + 1]!).toBeGreaterThanOrEqual(0);
        expect(stroke[i + 1]!).toBeLessThanOrEqual(24);
      }
    }

    // Concentric squares with same winding: nonzero vs evenodd produce different triangle areas.
    const sameWinding = "M 0 0 H 40 V 40 H 0 Z M 10 10 H 30 V 30 H 10 Z";
    const nonzero = compileVectorPath(sameWinding, { fillRule: "nonzero", source: "ring.svg" });
    const evenodd = compileVectorPath(sameWinding, { fillRule: "evenodd", source: "ring.svg" });
    const areaOf = (chunks: readonly { positions: Float32Array; indices: Uint32Array }[]) => {
      let total = 0;
      for (const m of chunks) {
        for (let i = 0; i < m.indices.length; i += 3) {
          const ia = m.indices[i]! * 2;
          const ib = m.indices[i + 1]! * 2;
          const ic = m.indices[i + 2]! * 2;
          const ax = m.positions[ia]!;
          const ay = m.positions[ia + 1]!;
          const bx = m.positions[ib]!;
          const by = m.positions[ib + 1]!;
          const cx = m.positions[ic]!;
          const cy = m.positions[ic + 1]!;
          total += Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) * 0.5;
        }
      }
      return total;
    };
    expect(areaOf(nonzero.chunks)).toBeCloseTo(1600, 1); // 40x40 solid
    expect(areaOf(evenodd.chunks)).toBeCloseTo(1200, 1); // 40x40 - 20x20 hole
    expect(
      compileVectorPath("M0 0h20v20h-20z M4 4v10h10v-10z").verification.pixiMatchedGeometry,
    ).toBe(true);
    expect(evenodd.verification.pixiMatchedGeometry).toBe(true);
    expect(evenodd.verification.pixiInstructionCount).toBeGreaterThan(0);
  });

  test("rejects invalid path commands and budget overflows with located diagnostics", () => {
    expect(() => compileVectorPath("M 0 0 Q 1 1 2 2 K 3 3", { source: "bad.svg" })).toThrow(
      VectorPathError,
    );
    expect(() =>
      compileVectorPath("M 0 0 L 1 1 L 2 2 L 3 3", { source: "over.svg", maxCommands: 2 }),
    ).toThrow(VectorPathError);
  });

  test("TSX auto-reactive transform wraps spatial Follow/Offscreen and Vector dynamic props cleanly", () => {
    const source = `import { Follow, Offscreen, Vector } from "@takten/ui";
export function Hud(props: { sweep: () => number; tint: () => number; phase: () => number; pt: () => any; shown: () => boolean; view: () => any }) {
  return (
    <>
      <Follow space="3d" at={props.pt()} visible={props.shown()} view={props.view} />
      <Offscreen space="3d" at={props.pt()} visible={props.shown()} view={props.view} />
      <Vector
        shape={{ kind: "sector", cx: 20, cy: 20, outer: 18, inner: 12, start: 0, sweep: props.sweep() }}
        color={props.tint()}
        dashOffset={props.phase()}
      />
    </>
  );
}`;
    const res = transformTsxAutoReactive(source, "hud.tsx");
    expect(res.changed).toBe(true);
    expect(res.code).toContain("at={() => (props.pt())}");
    expect(res.code).toContain("visible={() => (props.shown())}");
    // Vector shape stays a static object while only `sweep` is wrapped!
    expect(res.code).toContain("sweep: () => (props.sweep())");
    expect(res.code).not.toContain("shape={() => ({");
    expect(res.code).toContain("color={() => (props.tint())}");
    expect(res.code).toContain("dashOffset={() => (props.phase())}");
  });
});
