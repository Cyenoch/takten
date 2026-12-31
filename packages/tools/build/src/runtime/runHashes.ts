import { sceneRequest, type SceneLaunch, type SceneTarget } from "@takten/scene/runtime";
import type { TaktenRepro } from "@takten/report";
import { Schema } from "effect";

/** Identifies what a recording was made with. */
export interface RunHashes {
  readonly revision?: string;
  readonly spriteGenerations?: Readonly<Record<string, string>>;
  readonly contentHash: string;
  readonly codeHash: string;
}

const ASKED = "@";

/** A scene that was asked for follows in plain text, so that a replay begins there even after the content changed. */
export const withAskedScene = (contentHash: string, scene: string | undefined): string =>
  scene === undefined ? contentHash : `${contentHash}${ASKED}${scene}`;

/** The scene that the run with this hash was asked to begin in. */
export function askedScene(contentHash: string): string | undefined {
  if (contentHash.startsWith("!", 16)) return undefined;
  const at = contentHash.indexOf(ASKED);
  return at === -1 ? undefined : contentHash.slice(at + ASKED.length);
}

/** Existing path hashes stay byte-compatible. Definitions carry their own identity and canonical parameters. */
export function withLaunch(hashes: RunHashes, launch: SceneLaunch): RunHashes {
  if (launch.kind === "layout") return hashes;
  const { intent, id, layout, paramsJson, inputJson, embedded } = launch;
  return {
    ...hashes,
    contentHash:
      hashes.contentHash +
      "!" +
      JSON.stringify({ intent, id, layout, paramsJson, inputJson, embedded }),
  };
}

const recordedDefinition = Schema.Struct({
  intent: Schema.Literals(["project", "direct"]),
  id: Schema.NonEmptyString,
  paramsJson: Schema.optionalKey(Schema.String),
  inputJson: Schema.optionalKey(Schema.String),
});

/** Reconstruct an explicit request. A project start must still reach configure with no direct request. */
export function askedTarget(contentHash: string): SceneTarget | undefined {
  if (!contentHash.startsWith("!", 16)) return askedScene(contentHash);
  const recorded = Schema.decodeUnknownSync(recordedDefinition)(JSON.parse(contentHash.slice(17)));
  return sceneRequest({ kind: "definition", ...recorded });
}

export function launchKey(contentHash: string): string | undefined {
  return contentHash.startsWith("!", 16) ? contentHash.slice(16) : askedScene(contentHash);
}

/** In v1 sceneFile was display context. Only the content hash carried an explicit request. */
export function reproScene(bundle: TaktenRepro): SceneTarget | undefined {
  return bundle.formatVersion === 1 ? askedTarget(bundle.contentHash) : sceneRequest(bundle.launch);
}
