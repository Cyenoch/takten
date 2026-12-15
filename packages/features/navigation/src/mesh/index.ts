import { defineRawResource } from "@takten/ecs";

import { NavigationInternals, type NavigationBackend } from "../contract";
import { checkFlowFields } from "../flowFields";
import { NavigationMesh, provideNavigationMesh } from "../layer";
import { MeshDevice } from "./device";
import { readGround, writeGround, type NavMeshFeed, type NavMeshSource } from "./source";

export { NavigationMesh };

export interface NavMeshCell {
  readonly area: number;
  /** Convex outline, x and y in turn. */
  readonly points: readonly number[];
}

export interface NavigationMeshApi {
  /**
   * Replaces the ground of `source`, for example when a level loads. The next query or step bakes it, where it differs
   * from before; on a large map, call `prepare` first.
   */
  bake(source: NavMeshSource): void;
  /**
   * Adds ground that follows the World, on top of that of `bake` and of earlier feeds. Feeds are part of the setup:
   * add the same ones in the same order on every machine, before the first step.
   */
  addFeed(feed: NavMeshFeed): void;
  /**
   * Bakes up to this many regions and computes what paths through them need for agents with these layers (default: 1),
   * so that a loading screen can do it bit by bit. Returns how many are left. Nothing depends on whether you call it.
   */
  prepare(regions: number, layers?: number): number;
  /**
   * Bakes ground before it is there, e.g. that of the next room while the player walks to the door. Give it all that
   * there will be, in this order: what `bake` gets, what feeds read, and as holes the outlines of carving obstacles in the
   * order of their entities, with `circleOutline` for round ones. Whatever turns out different is baked when it is there.
   * Returns a function that bakes up to this many regions and returns how many are left. Nothing depends on whether you
   * call it, so presentation code may.
   */
  bakeAhead(sources: readonly NavMeshSource[]): (regions: number) => number;
  /** The mesh as it is now, as a text for `loadBaked`: for a build that bakes rooms ahead. */
  saveBaked(): string;
  /**
   * Takes over what `saveBaked` wrote, so that ground that was the same there does not have to be baked. Other ground is
   * baked as usual: nothing depends on whether you call it. At most 4096 regions are kept, those used last.
   */
  loadBaked(text: string): void;
  /** The baked cells for a body radius, with obstacles cut out, for debug drawing. */
  cells(radius?: number): NavMeshCell[];
}

/** The file that the build plugin `@takten/build/navigation` writes for a scene; load it with `platform.fetchText`. */
export const bakedSceneFile = (scene: string): string => scene.replace(/\.scene$/, ".navmesh.json");

export interface MeshNavigationOptions {
  readonly source?: NavMeshSource;
  /** Body radii to bake; an agent uses the smallest one that fits it. Default: [0], for points. */
  readonly agentRadii?: readonly number[];
  /** Space for `source` and `bake` in the Arena: total points plus one per outline, 16 bytes each. Default: 1024. */
  readonly maxPoints?: number;
  /**
   * Paths choose where to cross between cells in steps of this many world units, or a twelfth of a long border.
   * Default: 16.
   */
  readonly portalSpacing?: number;
  /**
   * The mesh is baked in squares with sides of this many world units, about 8 tiles. An edit bakes the squares around
   * it again: smaller ones are faster to edit, larger ones faster to search. Default: 128.
   */
  readonly regionSize?: number;
  /**
   * Goals that agents in flow mode can share fields for at once; agents of the others use paths. It must be the same
   * on every machine. Default: 8.
   */
  readonly maxFlowFields?: number;
}

/** A map of polygons: exact walls at any angle, and large open spaces at no cost. */
export function meshNavigation(options: MeshNavigationOptions = {}): NavigationBackend {
  const maxPoints = options.maxPoints ?? 1024;
  // The number of shapes, then for each its area and point count, then its points.
  const Ground = defineRawResource("NavMeshGround", 8 * (1 + 2 * maxPoints));
  const radii = [...new Set(options.agentRadii ?? [0])].sort((a, b) => a - b);
  if (radii.length === 0 || !radii.every((r) => r >= 0 && r < Infinity)) {
    throw new Error(`[navigation] agentRadii must be numbers >= 0, got [${radii.join(", ")}]`);
  }
  const spacing = options.portalSpacing ?? 16;
  if (!(spacing > 0)) {
    throw new Error(`[navigation] portalSpacing must be above 0, got ${spacing}`);
  }
  const regionSize = options.regionSize ?? 128;
  if (!(regionSize > 0 && regionSize < Infinity)) {
    throw new Error(`[navigation] regionSize must be above 0, got ${regionSize}`);
  }
  const capabilities = { deterministic: true, rollback: true };
  return {
    name: "mesh",
    capabilities,
    register(b) {
      b.resource(Ground);
      provideNavigationMesh(b, capabilities, (app) => {
        const device = () => app.get(NavigationInternals).device as MeshDevice;
        return {
          bake(source) {
            const bytes = app.world.rawResource(Ground);
            writeGround(
              source,
              new Float64Array(bytes.buffer, bytes.byteOffset, 1 + 2 * maxPoints),
            );
            device().invalidate();
          },
          addFeed(feed) {
            device().addFeed(feed);
          },
          prepare(regions, layers = 1) {
            return device().prepare(regions, layers);
          },
          bakeAhead(sources) {
            return device().bakeAhead(sources);
          },
          saveBaked() {
            return device().saveBaked();
          },
          loadBaked(text) {
            device().loadBaked(text);
          },
          cells(radius = 0) {
            device().refresh();
            return device()
              .cellsFor(radius)
              .map((c) => ({
                area: c.area,
                points: [c.left0, c.y0, c.right0, c.y0, c.right1, c.y1, c.left1, c.y1],
              }));
          },
        };
      });
    },
    create({ world }, areas, surroundings) {
      const bytes = world.rawResource(Ground);
      const ground = new Float64Array(bytes.buffer, bytes.byteOffset, 1 + 2 * maxPoints);
      if (options.source) writeGround(options.source, ground);
      return new MeshDevice(() => readGround(ground), areas, surroundings, {
        radii,
        spacing,
        regionSize,
        maxFlowFields: checkFlowFields(options.maxFlowFields ?? 8),
      });
    },
  };
}
