import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComponentRegistry } from "@takten/scene";
import { contentCatalog } from "./client";
import { ProjectDocuments } from "./documents";

test("the session maps code, placement, tuning, derived output and live values to their owners", async () => {
  const root = await mkdtemp(join(tmpdir(), "takten-content-"));
  try {
    await Bun.write(join(root, "src/Hud.tsx"), "export const Hud = () => null;");
    await Bun.write(join(root, "tables/items.csv"), "{}");
    await Bun.write(join(root, "a.prefab"), '{"root":"part","entities":{"part":{}}}');
    await Bun.write(join(root, "main.scene"), '{"entities":{"item":{"prefab":"a"}}}');
    const project = await ProjectDocuments.open(
      { root, assetsDir: join(root, "assets") },
      {
        registry: new ComponentRegistry(),
        dataKinds: [
          { suffix: ".csv", rowOrdered: true, normalize: () => ({}), serialize: JSON.stringify },
        ],
      },
      () => undefined,
    );
    const content = contentCatalog({
      catalog: project.catalog,
      documents: project.session.documents,
    });
    expect(content["src/Hud.tsx"]).toMatchObject({
      kind: "tsx",
      owner: "src/Hud.tsx",
      edit: "source",
    });
    expect(content["tables/items.csv"]).toMatchObject({
      kind: "table",
      commands: expect.arrayContaining(["table.patch"]),
    });
    expect(content["main.scene"]).toMatchObject({
      owner: "main.scene",
      occurrences: { item: "a.prefab" },
      commands: expect.arrayContaining(["component.set"]),
    });
    expect(content[".takten/documents.ts"]).toMatchObject({
      inputs: ["a.prefab", "main.scene"],
      regenerate: "takten types",
    });
    expect(content["World"]).toMatchObject({ kind: "live", edit: "explicit promotion" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
