import { kindInternal } from "./internal";
import type { SaveKind } from "./kind";
import type { Output, Schema } from "./parse";
import { readBody, unseal } from "./text";

export interface SampleReport<T> {
  /** What the samples became, by name. */
  readonly values: Readonly<Record<string, T>>;
  /** Samples that do not load without a repair, and old versions without a sample. Empty if all is well. */
  readonly problems: readonly string[];
}

/**
 * For tests: loads exported saves of released versions with today's code. Keep one text from `store.export()` per
 * version in the repository and expect no problems.
 */
export function checkSamples<S extends Schema>(
  kind: SaveKind<S>,
  samples: Readonly<Record<string, string>>,
): SampleReport<Output<S>> {
  const internal = kindInternal(kind);
  const values: Record<string, Output<S>> = {};
  const problems: string[] = [];
  const covered = new Set<number>();
  for (const [name, text] of Object.entries(samples)) {
    const sealed = unseal(text.trim());
    const body = readBody(sealed?.body);
    if (!sealed?.intact || body?.save !== kind.name) {
      problems.push(`${name}: not an intact "${kind.name}" save`);
      continue;
    }
    const read = internal.read(body.version, body, false);
    if (!read.ok) {
      problems.push(`${name}: ${read.message}`);
      continue;
    }
    covered.add(body.version);
    values[name] = read.value;
  }
  for (const { version } of internal.versions) {
    if (version < kind.version && !covered.has(version)) {
      problems.push(`version ${version} has no sample that loads`);
    }
  }
  return { values, problems };
}
