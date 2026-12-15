import type { Command, DataKind } from "@takten/commands";
import type { ComponentRegistry } from "@takten/scene";

/** What a session needs of the project's `src/authoring.ts`, as `loadAuthoring` of `@takten/build` returns it. */
export interface ProjectAuthoring {
  readonly registry: ComponentRegistry;
  /** Formats of files that are edited besides scenes and prefabs, e.g. tile sets. */
  readonly dataKinds?: readonly DataKind[];
  /** The project's commands besides the built-in ones, as `projectCommands` returns them. */
  readonly commands?: readonly Command[];
}
