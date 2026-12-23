import { Effect, Layer } from "effect";
import { lazy, Suspense } from "react";
import { definePlugin, EditorServiceKey, t } from "../../client/api";
import { voxelRequest } from "./request";

const Create = lazy(() => import("./create"));
const Workspace = lazy(() => import("./workspace"));

export const voxelPlugin = definePlugin({
  name: "editor-voxel",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        yield* editor.fileKind(
          {
            files: ".voxel",
            title: t.voxel.title,
            icon: "mesh",
            create: {
              path: editor.assetFileOf("models/model"),
              form: ({ close }) => (
                <Suspense fallback={t.voxel.loading}>
                  <Create close={close} />
                </Suspense>
              ),
            },
            view: ({ file }) => (
              <Suspense fallback={t.voxel.loading}>
                <Workspace file={file} />
              </Suspense>
            ),
            ...(editor.hasCommand("voxel.edit") && {
              asset: "model3d",
              async validatePlacement(file: string, expectedRevision: string) {
                await voxelRequest(editor, "inspect", {
                  file,
                  expectedRevision,
                  topic: "cost",
                  limit: 1,
                });
              },
              place: (source: string) => [
                { preset: "graphics3d/model", components: { Model3D: { source } } },
              ],
            }),
          },
          "editor-voxel",
        );
      }),
    ),
});
