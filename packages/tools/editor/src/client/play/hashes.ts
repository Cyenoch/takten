import type { AnimationData } from "@takten/animation";
import { runContentHash, type RunContent } from "@takten/build/content";
import type { DocumentSet, SceneTarget } from "@takten/scene";

import type { RunDataSnapshot } from "../contentSnapshot";
import type { EditorService } from "../editor";

interface CapturedRun {
  readonly simulation?: RunContent["simulation"];
  readonly navigation3D?: import("@takten/build/runtime").GameStart["navigation3D"];
  readonly registry: EditorService["registry"];
  readonly project: Pick<EditorService["project"], "startScene" | "startTarget" | "codeHash">;
  readonly documents: DocumentSet;
  readonly animations: Readonly<Record<string, string>>;
}

/** What `takten replay` compares. It has the same once the edits are saved. */
export function runHashes(
  { registry, project, documents, simulation, navigation3D, animations: payloads }: CapturedRun,
  scene: SceneTarget | undefined,
  snapshot?: RunDataSnapshot,
) {
  const { startScene, codeHash } = project;
  const animations = Object.fromEntries(
    Object.entries(payloads).map(([path, payload]) => [path, JSON.parse(payload) as AnimationData]),
  );
  return {
    contentHash: runContentHash({
      documents,
      registry,
      animations,
      simulation,
      ...(navigation3D && { navigation3D }),
      ...(snapshot !== undefined
        ? { tables: snapshot.runtimeTables, messages: snapshot.runtimeMessages }
        : {}),
      startScene: project.startTarget ?? startScene,
      scene,
    }),
    codeHash,
  };
}
