import type { ActionTrial2D, AnimationEventDef } from "@takten/animation";
import type { CodeSubpackageLoaders, GameModule } from "@takten/build/runtime";
import type { DataKind } from "@takten/commands";
import type { ParticleEffectsInput } from "@takten/particles";
import {
  sceneCatalog,
  type SceneCatalogEntry,
  type ComponentRegistry,
  type SceneTarget,
} from "@takten/scene";

/** What the generated entry of the page hands over. */
export interface ProjectModules {
  readonly name: string;
  /** Relative to the project, with a slash at the end. */
  readonly assetsFolder: string;
  /** Exports of `src/authoring.ts`. */
  readonly authoring: Readonly<Record<string, unknown>>;
  /** Names of the commands that the session runs: the built-in ones and the project's. */
  readonly commands: readonly string[];
  /** Exports of the project's entry module. */
  readonly game: Readonly<Record<string, unknown>> & {
    readonly loadActionTrials?: () => Promise<readonly ActionTrial2D[]>;
  };
  /** Of `takten.json`. */
  readonly startScene: SceneTarget;
  /** Of `@takten/build`, for recordings. */
  readonly codeHash: string;
  /** Logical pixels of the canvas that the frame of a camera is drawn for. */
  readonly viewSize: { readonly width: number; readonly height: number };
  /** Declared local Docker service names from `takten.json` (empty/omitted when unconfigured). */
  readonly services?: readonly string[];
  /** Subpackage names declared in `takten.json` (asset, scene, table, i18n, or code subpackages). */
  readonly subpackages?: readonly string[];
  /** Lazy code subpackage loaders (`@takten/build/subpackages`), wired only in `PlayRun`. */
  readonly codeLoaders?: CodeSubpackageLoaders;
  /** Optional project-relative path to the editor plugin entry (e.g. `plugins/editor.tsx`). */
  readonly editorPluginPath?: string;
  /** Optional exports from the project's editor plugin entry module. */
  readonly editorPlugins?: Readonly<Record<string, unknown>> | readonly unknown[];
  /** Optional compile/bundle diagnostic when the project's editor plugin entry failed to build. */
  readonly editorPluginError?: string;
}

export interface EditableProject extends Pick<
  ProjectModules,
  "name" | "codeHash" | "assetsFolder" | "viewSize"
> {
  /** Authored file to open, if the project entry has one. */
  readonly startScene: string;
  readonly startTarget?: SceneTarget;
  readonly modes?: readonly SceneCatalogEntry[];
  /** What build plugins and packages with WASM add to the assets, by the names the game uses. */
  readonly generatedFiles: readonly string[];
  readonly registry: ComponentRegistry;
  readonly dataKinds: readonly DataKind[];
  readonly commands: ReadonlySet<string>;
  readonly navigation3D?: readonly import("@takten/navigation/spatial").MapRecipe3D[];
  readonly actionTrials?: readonly ActionTrial2D[];
  readonly animationEvents: readonly AnimationEventDef[];
  readonly particleEffects?: ParticleEffectsInput;
  readonly vfxSubjects?: Readonly<Record<string, import("@takten/animation/vfx").VfxSubject>>;
  readonly game: GameModule;
  readonly services?: readonly string[];
  readonly subpackages?: readonly string[];
  readonly codeLoaders?: CodeSubpackageLoaders;
}

/** Throws with the names of what is missing. */
export function editableProject(
  modules: ProjectModules,
  generatedFiles: readonly string[],
  actionTrials?: readonly ActionTrial2D[],
): EditableProject {
  const { registry, dataKinds = [], animationEvents = [] } = modules.authoring;
  const { inputs, configure } = modules.game;
  const missing = [
    registry === undefined && "src/authoring.ts does not export registry",
    inputs === undefined && "the entry module does not export inputs",
    configure === undefined && "the entry module does not export configure",
  ].filter((problem) => problem !== false);
  if (missing.length > 0) throw new Error(`[editor] ${missing.join("; ")}`);
  const { name, startScene, codeHash, assetsFolder, viewSize, game, codeLoaders } = modules;
  const commands = new Set(modules.commands);
  const modes = sceneCatalog((game as unknown as GameModule).scenes ?? [], []);
  const entry =
    typeof startScene === "string" ? undefined : modes.find((def) => def.id === startScene.id);
  const project = {
    name,
    modes,
    startTarget: startScene,
    startScene:
      typeof startScene === "string" ? startScene : entry?.embedded ? "" : (entry?.layout ?? ""),
    codeHash,
    assetsFolder,
    generatedFiles,
    viewSize,
    registry,
    dataKinds,
    commands,
    animationEvents,
    actionTrials,
    navigation3D: modules.authoring.navigation3D,
    particleEffects: modules.authoring.particleEffects,
    vfxSubjects: modules.authoring.vfxSubjects,
    game,
    services: modules.services ?? [],
    subpackages: modules.subpackages ?? [],
    ...(codeLoaders ? { codeLoaders } : {}),
  };
  return project as unknown as EditableProject;
}
