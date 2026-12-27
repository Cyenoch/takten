import { ScopedRegistry } from "@takten/tools-host";
import type { Scope } from "effect";

/** Project refresh replaces the Project object. Its private directory lasts for the entire scope. */
export const snapshotBakes = new ScopedRegistry<
  string,
  { readonly root: string; readonly scope: Scope.Scope }
>("snapshot bake owner");
