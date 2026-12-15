/** What a reference in a scene or data file says: a file, and after `#` what to make of it, e.g. a region or options. */
export interface AssetReference {
  readonly file: string;
  /** Without the `#`. */
  readonly fragment?: string;
}

/** Every reader and writer of references splits them here, so a file is the same one to all of them. */
export function splitReference(written: string): AssetReference {
  const hash = written.indexOf("#");
  if (hash < 0) return { file: written };
  return { file: written.slice(0, hash), fragment: written.slice(hash + 1) };
}

const ADDRESS = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/** Whether it is a full URL, which is loaded as it is, and no path in the assets folder. */
export const isAddress = (path: string): boolean => ADDRESS.test(path);

const isName = (part: string): boolean => splitReference(part).file === part;

/**
 * Whether a file in the assets folder that has the path `from` may get the path `to`: a reference can say what is new in
 * `to`. The folders that the file stays in and the names that it keeps, its own and those of folders that move with it, are as
 * they were, also if they came from outside with a name that no reference can hold. `from` is null for a file that
 * comes into the folder.
 */
export function canBeRenamed(from: string | null, to: string): boolean {
  const [was, is] = [from?.split("/") ?? [], to.split("/")];
  const most = Math.min(was.length, is.length);
  let stays = 0;
  while (stays < most && was[stays] === is[stays]) stays++;
  let kept = 0;
  while (kept < most - stays && was.at(-1 - kept) === is.at(-1 - kept)) kept++;
  const chosen = is.slice(stays, is.length - kept);
  // It begins like a full URL only if it did.
  return chosen.every(isName) && (stays > 0 || !isAddress(to));
}

/** Whether a reference can name the file at `path` in the assets folder: one that says `path` leads to that file. */
export const canBeNamed = (path: string): boolean => canBeRenamed(null, path);
