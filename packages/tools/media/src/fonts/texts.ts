import { compileProjectI18n, type CompiledProjectI18n } from "@takten/build";
import { messageTextsFromEffective, type MessageText } from "@takten/i18n/compiler";
import type { SceneData } from "@takten/scene";
import type { Project, Target } from "@takten/tools-host";

/** The messages of the project's `takten.json` `i18n` config, resolved for `target` (reusing `precompiled` when given). */
export async function readMessages(
  project: Project,
  target: Target | "dev" = "dev",
  precompiled?: CompiledProjectI18n,
): Promise<MessageText[]> {
  if (!project.config.i18n) return [];
  const compiled = precompiled ?? (await compileProjectI18n(project, target));
  if (!compiled) return [];
  return messageTextsFromEffective(compiled.effective, {
    sourceFile: compiled.sourceFile,
    localeFiles: compiled.localeFiles,
  });
}

export interface SceneText {
  readonly text: string;
  readonly where: string;
  /** The font next to it, with its options; undefined for the default font. */
  readonly font?: string;
}

/** The strings in scenes and prefabs. Keys of messages are not among them. */
export function sceneTexts(scenes: Readonly<Record<string, SceneData>>): SceneText[] {
  const texts: SceneText[] = [];
  for (const [file, { entities }] of Object.entries(scenes)) {
    for (const { id, components } of entities) {
      for (const [component, fields] of Object.entries(components)) {
        const assets = Object.entries(fields).flatMap(([field, value]) =>
          typeof value === "object" && value !== null && "asset" in value
            ? [{ field, ...value }]
            : [],
        );
        const font = assets.find(({ asset }) => asset === "font")?.path;
        for (const { field, asset, path } of assets) {
          if (asset !== "string" || (field === "text" && fields.message === true)) continue;
          const where = `${file}, entity "${id}", ${component}.${field}`;
          texts.push({ text: path, where, ...(font && { font }) });
        }
      }
    }
  }
  return texts;
}

/** Whether a font path means this file: `body.ttf#bold=bold.ttf` uses both. */
export function usesFont(fontPath: string, file: string): boolean {
  const [main = "", options = ""] = fontPath.split("#", 2);
  if (main === file) return true;
  return options
    .split("&")
    .some((option) => decodeURIComponent(option.slice(option.indexOf("=") + 1)) === file);
}
