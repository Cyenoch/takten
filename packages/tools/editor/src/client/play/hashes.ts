import type { AnimationData } from "@takten/animation";
import { compileAnimations } from "@takten/animation/documents";
import { runContentHash } from "@takten/build/content";
import { DocumentError } from "@takten/scene";

import type { RunDataSnapshot } from "../contentSnapshot";
import type { EditorService } from "../editor";
import { assetUrl } from "../platform";

type Edited = Pick<EditorService, "registry" | "assetFileOf"> & {
  readonly project: Pick<EditorService["project"], "startScene" | "codeHash" | "animationEvents">;
  readonly connection: {
    readonly state: Pick<EditorService["connection"]["state"], "documents" | "data" | "assets">;
  };
};

/** Clips, state machines and skins as they are being edited. */
async function animationsOf(editor: Edited): Promise<Readonly<Record<string, AnimationData>>> {
  const { data, assets } = editor.connection.state;
  const readText = async (path: string) => {
    const edited = data.get(editor.assetFileOf(path));
    // Not in the `dataKinds` of the project, so nobody edits it here.
    return edited ? JSON.stringify(edited) : (await fetch(assetUrl(path))).text();
  };
  try {
    const schema = { registry: editor.registry, events: editor.project.animationEvents };
    return await compileAnimations(schema, readText, assets);
  } catch (error) {
    // The game can be played with a broken clip here, but no build of it can, so nothing will ever have this hash.
    if (error instanceof DocumentError) return {};
    throw error;
  }
}

/** What `takten replay` compares. It has the same once the edits are saved. */
export async function runHashes(
  editor: Edited,
  scene: string | undefined,
  snapshot?: RunDataSnapshot,
): Promise<{ readonly contentHash: string; readonly codeHash: string }> {
  const { registry, project, connection } = editor;
  const { startScene, codeHash } = project;
  const { documents } = connection.state;
  const animations = await animationsOf(editor);
  return {
    contentHash: runContentHash({
      documents,
      registry,
      animations,
      ...(snapshot !== undefined
        ? { tables: snapshot.runtimeTables, messages: snapshot.runtimeMessages }
        : {}),
      startScene,
      scene,
    }),
    codeHash,
  };
}
