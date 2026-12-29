import { expect, test } from "bun:test";
import { join } from "node:path";
import { readModelDescriptor3D } from "@takten/assets";
import { loadAuthoring } from "@takten/build";
import { modelError } from "@takten/media/model-tools";
import { serveSession } from "@takten/session";
import { Effect } from "effect";

import { testProjects } from "../../media/tests/project";
import { grove } from "../../media/tests/levelFixture";
import { modelGeneration } from "./modelGeneration";
import { recipeDocument } from "./plugins/voxel/model";

const project = testProjects();

test("only registered models preview when an unrelated dependency prevents a full snapshot", async () => {
  const model = "ramp.glb";
  const bytes = await Bun.file(
    new URL("../../media/tests/fixtures/gangway.glb", import.meta.url),
  ).bytes();
  const {
    root,
    project: opened,
    host,
    assets,
  } = await project(
    "preview",
    { use: "@takten/media/models" },
    {
      "assets/ramp.glb": bytes,
      "assets/.hidden.glb": bytes,
      "assets/plants.glb": await grove(),
      "assets/bank.lod": JSON.stringify({ source: "plants.glb", scene: "Bank", error: 0.01 }),
    },
  );
  const authoring = await loadAuthoring(opened);
  const session = await Effect.runPromise(serveSession(host, { port: 0, authoring }));
  const preview = (path: string, signal = new AbortController().signal) =>
    modelGeneration(session, assets, path, signal);
  try {
    const drag = session.documents.session.begin("user:a", "drag");
    try {
      const reason = preview(model).catch((error: unknown) => modelError(error).problems[0]!.code);
      await expect(reason).resolves.toBe("TRANSACTION_OPEN");
    } finally {
      drag.bail();
    }
    await Bun.write(join(root, "node_modules/unrelated/package.json"), "{");
    await expect(session.documents.snapshot()).rejects.toThrow(/invalid dependency manifest/);
    await expect(preview(".hidden.glb")).rejects.toThrow("Unknown editable model");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const replace = session.documents.replace(
      async () => {
        entered.resolve();
        await release.promise;
        throw new Error("replacement refused");
      },
      async () => {},
    );
    await entered.promise;
    const controller = new AbortController();
    const queued = preview("removed.voxel", controller.signal);
    controller.abort(new Error("superseded"));
    release.resolve();
    await Promise.all([
      expect(replace).rejects.toThrow("replacement refused"),
      expect(queued).rejects.toThrow("superseded"),
    ]);
    const result = await preview(model);
    const descriptor = readModelDescriptor3D(model, JSON.parse(result.descriptor));
    expect(descriptor.scenes).toEqual(["Harbor"]);
    expect(result.parts[descriptor.resources[0]!.path]).toMatch(/^data:.*;base64,/);
    const bank = await preview("bank.lod");
    const level = readModelDescriptor3D("bank.lod", JSON.parse(bank.descriptor));
    expect(level.nodeNames).toEqual(["Rushes"]);
    expect(bank.parts[level.resources[0]!.path]).toMatch(/^data:.*;base64,/);

    const create = recipeDocument("solid", [2, 1, 1], [0, 0, 0], 0.1);
    await session.documents.run("voxel.edit", { file: "assets/box.voxel", create }, "user:a");
    const box = await preview("box.voxel");
    expect(readModelDescriptor3D("box.voxel", JSON.parse(box.descriptor)).scenes).toEqual([
      "Model",
    ]);
    await session.documents.undo("user:a");
    await expect(preview("box.voxel")).rejects.toThrow("Unknown editable model");

    const scene = "scenes/main.scene";
    await session.documents.run(
      "entity.create",
      { file: scene, entity: "local", components: {} },
      "user:a",
    );
    await Bun.write(join(root, scene), "{");
    const conflict = await preview(model).catch((error: unknown) => modelError(error).problems[0]);
    expect(conflict).toMatchObject({
      code: "CONFLICT",
      file: scene,
      message: expect.stringContaining(scene),
    });
  } finally {
    await Effect.runPromise(session.stop());
  }
});
