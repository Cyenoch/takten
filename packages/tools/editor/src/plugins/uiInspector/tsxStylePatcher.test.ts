import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { openEditor } from "../../run";
import { ServiceClient } from "../../client/service";
import { createEditorTestHost } from "../../testing";
import { patchTsxStyleAtLocation } from "./tsxStylePatcher";
import { createTsxUiWritebackAdapter } from "./tsxWriteback";
import type { UiStyleWritebackTarget } from "./codeFormat";

let tempRoot: string;

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "takten-tsx-writeback-"));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function makeProject(dir: string): void {
  mkdirSync(join(dir, "src/ui"), { recursive: true });
  mkdirSync(join(dir, "scenes"), { recursive: true });
  mkdirSync(join(dir, ".takten"), { recursive: true });
  writeFileSync(
    join(dir, "takten.json"),
    JSON.stringify(
      { name: "TsxUiGame", entry: "src/main.ts", startScene: "scenes/main.scene" },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(dir, "src/authoring.ts"),
    'import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\nexport const commands = [];\n',
  );
  writeFileSync(join(dir, "src/main.ts"), "export const ready = true;\n");
  writeFileSync(join(dir, "scenes/main.scene"), JSON.stringify({ entities: {} }) + "\n");
  writeFileSync(join(dir, ".takten/generated.tsx"), "export const gen = 1;\n");
}

function fakeWritebackTarget(
  debugSource: UiStyleWritebackTarget["debugSource"],
  overrides: Record<string, unknown>,
): UiStyleWritebackTarget {
  return {
    nodeId: 1,
    nodeName: "Panel",
    debugSource,
    overrides: overrides as UiStyleWritebackTarget["overrides"],
    code: "",
    liveNode: {} as UiStyleWritebackTarget["liveNode"],
    inspectedNode: {} as UiStyleWritebackTarget["inspectedNode"],
    run: {} as UiStyleWritebackTarget["run"],
  };
}

describe("patchTsxStyleAtLocation (pure AST patcher)", () => {
  test("inserts style={{ ... }} on self-closing, zero-prop, multi-line, and generic JSX elements", () => {
    const src = [
      `import { Box } from "@takten/ui";`,
      `export function Screen() {`,
      `  return (`,
      `    <Box>`,
      `      <Box id="chip" />`,
      `      <Box<number>`,
      `        id="multi"`,
      `        focusable`,
      `      />`,
      `    </Box>`,
      `  );`,
      `}`,
    ].join("\n");

    const r1 = patchTsxStyleAtLocation(src, {
      file: "src/ui/Screen.tsx",
      line: 4,
      column: 5,
      overrides: { width: 320, hidden: false },
    });
    expect(r1.applied).toBe(true);
    if (!r1.applied) return;
    expect(r1.code).toContain("<Box style={{ width: 320, hidden: false }}>");

    const r2 = patchTsxStyleAtLocation(r1.code, {
      file: "src/ui/Screen.tsx",
      line: 5,
      column: 7,
      overrides: { background: "#1e1e2e", "z-index": 4 },
    });
    expect(r2.applied).toBe(true);
    if (!r2.applied) return;
    expect(r2.code).toContain('<Box id="chip" style={{ background: "#1e1e2e", "z-index": 4 }} />');

    const r3 = patchTsxStyleAtLocation(r2.code, {
      file: "src/ui/Screen.tsx",
      line: 6,
      column: 7,
      overrides: { opacity: 0.75 },
    });
    expect(r3.applied).toBe(true);
    if (!r3.applied) return;
    expect(r3.code).toContain("focusable\n        style={{ opacity: 0.75 }}\n      />");

    // Zero-attribute generic JSX element (<Box<T> />) places style after typeParameters.
    const genericSrc = `export function Gen() {\n  return <Box<number> />;\n}\n`;
    const rGen = patchTsxStyleAtLocation(genericSrc, {
      file: "src/ui/Gen.tsx",
      line: 2,
      column: 10,
      overrides: { width: 140 },
    });
    expect(rGen.applied).toBe(true);
    if (!rGen.applied) return;
    expect(rGen.code).toContain("<Box<number> style={{ width: 140 }} />");
  });

  test("removes penultimate and final property together without a trailing comma cleanly", () => {
    const singleLine = `<Box style={{ a: 1, b: 2, c: 3 }} />`;
    const res1 = patchTsxStyleAtLocation(singleLine, {
      file: "src/ui/MultiClear.tsx",
      line: 1,
      column: 1,
      overrides: { b: undefined, c: undefined },
    });
    expect(res1.applied).toBe(true);
    if (!res1.applied) return;
    expect(res1.code).toBe(`<Box style={{ a: 1 }} />`);

    const multiLine = [
      `<Box`,
      `  style={{`,
      `    a: 1,`,
      `    b: 2,`,
      `    c: 3`,
      `  }}`,
      `/>`,
    ].join("\n");
    const res2 = patchTsxStyleAtLocation(multiLine, {
      file: "src/ui/MultiClear.tsx",
      line: 1,
      column: 1,
      overrides: { b: undefined, c: undefined },
    });
    expect(res2.applied).toBe(true);
    if (!res2.applied) return;
    expect(res2.code).toContain("a: 1\n");
    expect(res2.code).not.toContain("b:");
    expect(res2.code).not.toContain("c:");

    // Clearing all properties alongside an insertion leaves valid TSX.
    const allClearedPlusInsert = patchTsxStyleAtLocation(`<Box style={{ a: 1, b: 2 }} />`, {
      file: "src/ui/MultiClear.tsx",
      line: 1,
      column: 1,
      overrides: { a: undefined, b: undefined, width: 99 },
    });
    expect(allClearedPlusInsert.applied).toBe(true);
    if (!allClearedPlusInsert.applied) return;
    expect(allClearedPlusInsert.code).toContain("width: 99");
    expect(allClearedPlusInsert.code).not.toContain("a:");
    expect(allClearedPlusInsert.code).not.toContain("b:");
  });

  test("updates, inserts, nests, and deletes static properties while preserving comments, props, and spreads", () => {
    const src = [
      `export function Hud({ extra, base }: { extra: Record<string, unknown>; base: object }) {`,
      `  return (`,
      `    <Box`,
      `      id="hud-panel"`,
      `      {...extra}`,
      `      style={{`,
      `        ...base,`,
      `        // primary surface`,
      `        width: 200,`,
      `        color: "#cdd6f4",`,
      `        padding: { top: 4, bottom: 12 },`,
      `        opacity: 0.9,`,
      `      }}`,
      `      onPress={() => {}}`,
      `    />`,
      `  );`,
      `}`,
    ].join("\n");

    const patched = patchTsxStyleAtLocation(src, {
      file: "src/ui/Hud.tsx",
      line: 3,
      column: 5,
      overrides: {
        width: 360,
        opacity: undefined,
        hidden: true,
        padding: { top: 8, left: 16, bottom: undefined },
        hover: { background: "#313244" },
        "z-index": 12,
      },
    });
    expect(patched.applied).toBe(true);
    if (!patched.applied) return;

    expect(patched.code).toContain("{...extra}");
    expect(patched.code).toContain("onPress={() => {}}");
    expect(patched.code).toContain("...base,");
    expect(patched.code).toContain("// primary surface");
    expect(patched.code).toContain("width: 360,");
    expect(patched.code).toContain('color: "#cdd6f4",');
    expect(patched.code).not.toContain("opacity: 0.9");
    expect(patched.code).toContain("hidden: true,");
    expect(patched.code).toContain('hover: { background: "#313244" },');
    expect(patched.code).toContain('"z-index": 12,');
    expect(patched.code).toContain("padding: { top: 8, left: 16 },");
  });

  test("refuses dynamic style={expr}, missing/mismatched locations, and non-finite numbers without modifying code", () => {
    const src = [
      `export function DynamicHud({ dyn }: { dyn: object }) {`,
      `  return (`,
      `    <Box>`,
      `      <Box style={dyn} />`,
      `      <Box style={getStyle()} />`,
      `      <Box style="invalid" />`,
      `      <Box style />`,
      `    </Box>`,
      `  );`,
      `}`,
    ].join("\n");

    for (const line of [4, 5, 6, 7]) {
      const res = patchTsxStyleAtLocation(src, {
        file: "src/ui/DynamicHud.tsx",
        line,
        column: 7,
        overrides: { width: 100 },
      });
      expect(res.applied).toBe(false);
      expect(res.message.toLowerCase()).toContain("non-object style");
    }

    const wrongLoc = patchTsxStyleAtLocation(src, {
      file: "src/ui/DynamicHud.tsx",
      line: 4,
      column: 2,
      overrides: { width: 100 },
    });
    expect(wrongLoc.applied).toBe(false);
    expect(wrongLoc.message).toContain("No JSX element found");

    const nonFinite = patchTsxStyleAtLocation(src, {
      file: "src/ui/DynamicHud.tsx",
      line: 3,
      column: 5,
      overrides: { width: Number.NaN },
    });
    expect(nonFinite.applied).toBe(false);
    expect(nonFinite.message).toContain("non-finite");
  });
});

describe("builtin TSX UiStyleWritebackAdapter & POST /_editor/ui/writeback", () => {
  test(
    "adapter filters non-.tsx sources, rejects missing/out-of-root/dynamic targets, and writes back cleanly over authenticated server",
    async () => {
      const project = join(tempRoot, "http-writeback");
      const outsideTsx = join(tempRoot, "outside-secret.tsx");
      writeFileSync(outsideTsx, "export const Outside = () => <Box />;\n");
      makeProject(project);

      const hudPath = join(project, "src/ui/Hud.tsx");
      const originalHud = [
        `import { Box, Text } from "@takten/ui";`,
        ``,
        `export function Hud() {`,
        `  return (`,
        `    <Box id="root" style={{ width: 300 }}>`,
        `      <Text id="title">Score</Text>`,
        `    </Box>`,
        `  );`,
        `}`,
      ].join("\n");
      writeFileSync(hudPath, originalHud);
      writeFileSync(
        join(project, "src/ui/Dynamic.tsx"),
        `export function Dyn({ s }: { s: object }) {\n  return <Box style={s} />;\n}\n`,
      );
      symlinkSync(outsideTsx, join(project, "src/ui/escape.tsx"));

      const env = await createEditorTestHost(project);
      const { url, token, stop } = await openEditor(env.host, 0);
      const origin = new URL(url).origin;

      try {
        const hostHeader = new URL(origin).host;
        const client = new ServiceClient(token);
        const service = {
          requestJson: async (method: "GET" | "POST", path: string, body?: unknown) => {
            const res = await fetch(`${origin}${path}`, {
              method,
              headers: {
                Host: hostHeader,
                Origin: origin,
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
              ...(method !== "GET" && body !== undefined ? { body: JSON.stringify(body) } : {}),
            });
            const text = await res.text();
            let data: unknown = null;
            try {
              data = JSON.parse(text);
            } catch {
              data = null;
            }
            return { ok: res.ok, status: res.status, data, text };
          },
          post: (path: string, body: unknown) => client.post(`${origin}${path}`, body),
        };
        const fakeEditor = { service } as unknown as Parameters<
          ReturnType<typeof createTsxUiWritebackAdapter>["writeBack"]
        >[1];
        const adapter = createTsxUiWritebackAdapter();

        expect(
          adapter.canWriteBack(
            fakeWritebackTarget({ file: "src/ui/Hud.tsx", line: 5, column: 5 }, {}),
            fakeEditor,
          ),
        ).toBe(true);
        expect(
          adapter.canWriteBack(
            fakeWritebackTarget({ file: "scenes/main.scene", line: 1, column: 1 }, {}),
            fakeEditor,
          ),
        ).toBe(false);
        expect(adapter.canWriteBack(fakeWritebackTarget(undefined, {}), fakeEditor)).toBe(false);

        const write = async (
          target: UiStyleWritebackTarget,
        ): Promise<{ readonly applied: boolean; readonly message?: string }> =>
          (await adapter.writeBack(target, fakeEditor)) as {
            readonly applied: boolean;
            readonly message?: string;
          };

        // Missing debugSource returns { applied: false } cleanly.
        const missingRes = await write(fakeWritebackTarget(undefined, { width: 100 }));
        expect(missingRes.applied).toBe(false);

        // Success writeback updates Hud.tsx on disk atomically.
        const okRes = await write(
          fakeWritebackTarget(
            { file: "src/ui/Hud.tsx", line: 5, column: 5 },
            {
              width: 480,
              background: "#181825",
            },
          ),
        );
        expect(okRes.applied).toBe(true);
        const updatedDisk = readFileSync(hudPath, "utf8");
        expect(updatedDisk).toContain('background: "#181825"');
        expect(updatedDisk).toContain("width: 480");
        expect(updatedDisk).toContain('<Text id="title">Score</Text>');

        // Traversal, symlink escape, and .takten generated files are rejected without disk mutation.
        for (const badFile of [
          "../outside-secret.tsx",
          "src/ui/escape.tsx",
          ".takten/generated.tsx",
        ]) {
          const res = await write(
            fakeWritebackTarget({ file: badFile, line: 1, column: 1 }, { width: 10 }),
          );
          expect(res.applied).toBe(false);
        }
        expect(readFileSync(outsideTsx, "utf8")).toBe("export const Outside = () => <Box />;\n");

        // Dynamic style={expr} refuses cleanly on server too.
        const dynRes = await write(
          fakeWritebackTarget({ file: "src/ui/Dynamic.tsx", line: 2, column: 10 }, { width: 10 }),
        );
        expect(dynRes.applied).toBe(false);
        expect(dynRes.message).toContain("non-object style");

        // Unauthenticated raw POST is blocked by authGuard (403).
        const noAuth = await fetch(`${origin}/_editor/ui/writeback`, {
          method: "POST",
          headers: {
            Host: new URL(origin).host,
            Origin: origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            file: "src/ui/Hud.tsx",
            line: 5,
            column: 5,
            overrides: { width: 100 },
          }),
        });
        expect(noAuth.status).toBe(403);
      } finally {
        await stop?.();
        await env.dispose();
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );
});
