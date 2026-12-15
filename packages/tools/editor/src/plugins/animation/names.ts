import type { KeyRef, TrackRef } from "@takten/animation/documents";
import { parseTrackPath } from "@takten/animation/editing";
import type { CommandCall } from "@takten/commands";
import type { ComponentRegistry } from "@takten/scene";

import { t, type DataValueName } from "../../client/api";

const words = t.animation;

/** Seconds and steps as people read them: no more digits than a thousandth of a second, or a tenth of a step. */
export const shortNumber = (value: number, digits: number): string =>
  String(Number(value.toFixed(digits)));

export function fieldTitle(registry: ComponentRegistry, component: string, field: string): string {
  return registry.get(component)?.labels.get(field)?.title.en ?? field;
}

export function trackTitle(registry: ComponentRegistry, { section, id }: TrackRef): string {
  const path = section === "tracks" ? parseTrackPath(id) : undefined;
  if (!path) return `${words.sections[section]} ${id}`;
  const title = fieldTitle(registry, path.component, path.field);
  return path.part === "" ? title : `${path.part} ${title}`;
}

/** What the interface calls a place in a clip, for problems and the history. */
export function clipValueName(registry: ComponentRegistry, path: readonly string[]): DataValueName {
  const [section, id, keys, time] = path;
  if (section !== undefined && section in words.sections && id !== undefined) {
    const track = trackTitle(registry, { section: section as TrackRef["section"], id });
    const at =
      keys === "keys" && time !== undefined && Number.isFinite(Number(time))
        ? ` ${words.seconds(shortNumber(Number(time), 3))}`
        : "";
    return { title: track + at };
  }
  return { title: path.join(" · ") };
}

/** What commands did to a clip, for the history. */
export function describeClip(
  registry: ComponentRegistry,
  commands: readonly CommandCall[],
): string | null {
  const clips = commands.filter(({ name, input }) => {
    const { file } = input as { readonly file?: unknown };
    return /^(?:clip\.|data\.set$)/.test(name) && String(file).endsWith(".clip.json");
  });
  const [first] = clips;
  if (!first) return null;
  const { file } = first.input as unknown as { readonly file: string };
  const clip = file.slice(file.lastIndexOf("/") + 1, -".clip.json".length);
  const parts = clips.flatMap(({ name, input }): readonly string[] => {
    const of = input as unknown as {
      readonly keys?: readonly KeyRef[];
      readonly key?: KeyRef;
      readonly time?: number;
      readonly values?: object;
      readonly path?: readonly string[];
    };
    if (of.keys && of.keys.length > 1) return [words.keys(of.keys.length)];
    const key = of.key ?? of.keys?.[0];
    const at = key?.time ?? of.time;
    const time = at === undefined ? "" : ` ${words.seconds(shortNumber(at, 3))}`;
    if (key) return [trackTitle(registry, key) + time];
    if (of.values) {
      const titles = Object.keys(of.values).map((id) =>
        trackTitle(registry, { section: "tracks", id }),
      );
      return [titles.join(t.history.and) + time];
    }
    const [section, id] = of.path ?? [];
    return name === "data.set" && section !== undefined && section in words.sections && id
      ? [trackTitle(registry, { section: section as TrackRef["section"], id })]
      : [];
  });
  return [clip, parts.slice(0, 3).join(t.history.and)].join(" ").trim();
}
