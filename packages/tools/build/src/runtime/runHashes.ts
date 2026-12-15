/** Identifies what a recording was made with. */
export interface RunHashes {
  readonly contentHash: string;
  readonly codeHash: string;
}

const ASKED = "@";

/** A scene that was asked for follows in plain text, so that a replay begins there even after the content changed. */
export const withAskedScene = (contentHash: string, scene: string | undefined): string =>
  scene === undefined ? contentHash : `${contentHash}${ASKED}${scene}`;

/** The scene that the run with this hash was asked to begin in. */
export function askedScene(contentHash: string): string | undefined {
  const at = contentHash.indexOf(ASKED);
  return at === -1 ? undefined : contentHash.slice(at + ASKED.length);
}
