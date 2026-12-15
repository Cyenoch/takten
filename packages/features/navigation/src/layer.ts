import type { EntityId } from "@takten/ecs";
import { CurrentApp, type App, type AppBuilder, type Capabilities } from "@takten/core";
import { Context, Effect, Layer } from "effect";

import type { NavAreas } from "./areas";
import type { NavigationApi, NavigationDevice, NavMover, SearchReason } from "./contract";
import type { NavigationGridApi } from "./grid/index";
import type { NavigationMeshApi } from "./mesh/index";
import type { NavigationStats } from "./steering";
import type { NavSurroundings } from "./surroundings";

export interface NavigationInternalsValue {
  readonly device: NavigationDevice;
  readonly surroundings: NavSurroundings;
  readonly areas: NavAreas;
  stats: NavigationStats;
  mover: NavMover | null;
  /** Told why agents search, while a debug view is on. */
  onSearch: ((agent: EntityId, why: SearchReason) => void) | null;
}

export class Navigation extends Context.Service<Navigation, NavigationApi>()(
  "@takten/navigation/Navigation",
) {}

/** What steering and the backends' own services work with. @internal */
export class NavigationInternals extends Context.Service<
  NavigationInternals,
  NavigationInternalsValue
>()("@takten/navigation/NavigationInternals") {}

export class NavigationGrid extends Context.Service<NavigationGrid, NavigationGridApi>()(
  "@takten/navigation/NavigationGrid",
) {}

export class NavigationMesh extends Context.Service<NavigationMesh, NavigationMeshApi>()(
  "@takten/navigation/NavigationMesh",
) {}

export function provideNavigation(
  b: AppBuilder<any, any>,
  name: string,
  capabilities: Capabilities,
  makeInternals: (app: App) => NavigationInternalsValue,
  makeApi: (internals: NavigationInternalsValue) => NavigationApi,
): void {
  b.provide(NavigationInternals, {
    backend: name,
    capabilities,
    layer: Layer.effect(NavigationInternals, Effect.map(CurrentApp, makeInternals)),
  });
  b.provide(Navigation, {
    backend: name,
    capabilities,
    layer: Layer.effect(Navigation, Effect.map(NavigationInternals, makeApi)),
  });
}

export function provideNavigationGrid(
  b: AppBuilder<any, any>,
  capabilities: Capabilities,
  make: (app: App) => NavigationGridApi,
): void {
  b.provide(NavigationGrid, {
    backend: "grid",
    capabilities,
    layer: Layer.effect(NavigationGrid, Effect.map(CurrentApp, make)),
  });
}

export function provideNavigationMesh(
  b: AppBuilder<any, any>,
  capabilities: Capabilities,
  make: (app: App) => NavigationMeshApi,
): void {
  b.provide(NavigationMesh, {
    backend: "mesh",
    capabilities,
    layer: Layer.effect(NavigationMesh, Effect.map(CurrentApp, make)),
  });
}
