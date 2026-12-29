import { affine3D, type Affine3D } from "@takten/math";
import { supportHeight3D, type SupportPlane3D } from "./support";
import {
  containsFootprint3D,
  crossesFootprint3D,
  footprint3D,
  type BuildingPart3D,
  type BuildingSlab3D,
  type Footprint3D,
} from "./buildingGeometry";
import type { InteriorPlacement3D, OpeningPlacement3D } from "./buildingOpenings";

export interface BuildingRoom3D extends BuildingPart3D, InteriorPlacement3D {
  /** Include an unroofed landing in section selection without classifying it as indoors. */
  readonly outdoor?: boolean;
  /** A walkable footprint can extend beyond an interior's optical boundary. */
  readonly bounds?: Footprint3D;
}

export interface BuildingPassage3D {
  readonly id: string;
  /** An omitted endpoint denotes the outdoors. */
  readonly from?: string;
  readonly to?: string;
  readonly passable: boolean;
  /** Scalar sound gain, in the closed interval [0, 1]. */
  readonly transmission: number;
}

export interface BuildingOpening3D extends OpeningPlacement3D {
  readonly kind: "door" | "window" | "opening";
  readonly open: boolean;
  readonly passable: boolean;
  readonly transmission: number;
}

export interface BuildingLanding3D {
  readonly x: number;
  readonly z: number;
  readonly floor: number;
}

export interface BuildingStair3D extends BuildingPassage3D {
  readonly building: string;
  readonly bottom: BuildingLanding3D;
  readonly top: BuildingLanding3D;
}

export interface BuildingSection3D extends BuildingLanding3D {
  /** A single occupied building, or a set of buildings in a floor plan. */
  readonly building: string | ReadonlySet<string>;
}

export function inSection3D(section: BuildingSection3D, building: string) {
  return typeof section.building === "string"
    ? section.building === building
    : section.building.has(building);
}

export type PartSection3D = "full" | "cut" | "hidden";

/** Only the selected storey uses caps. Lower detail survives for holes in the selected floor. */
export function sectionPart3D(
  section: BuildingSection3D | undefined,
  part: Pick<BuildingPart3D, "building" | "floor">,
  foreground = false,
): PartSection3D {
  if (!section || !inSection3D(section, part.building) || part.floor < section.floor) return "full";
  if (part.floor > section.floor) return "hidden";
  return foreground ? "cut" : "full";
}

export interface BuildingLayout3D {
  readonly rooms?: readonly BuildingRoom3D[];
  readonly slabs?: readonly BuildingSlab3D[];
  readonly supports?: readonly SupportPlane3D[];
  readonly openings?: readonly BuildingOpening3D[];
  readonly stairs?: readonly BuildingStair3D[];
  /** Physical connections without a rendered frame, e.g. a shaft or an open room boundary. */
  readonly passages?: readonly BuildingPassage3D[];
}

export interface BuildingHit3D extends BuildingPart3D {
  readonly kind: BuildingSlab3D["kind"];
  readonly y: number;
}

function compareId(a: { id: string }, b: { id: string }) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function order<T extends { readonly id: string }>(parts: readonly T[] = []): readonly T[] {
  const sorted = [...parts].sort(compareId);
  for (let i = 0; i < sorted.length; i++) {
    const id = sorted[i]!.id;
    if (!id || sorted[i - 1]?.id === id)
      throw new Error("[graphics3D] invalid or repeated building part id: " + id);
  }
  return sorted;
}

function checkPart(part: BuildingPart3D) {
  if (!part.building || !Number.isSafeInteger(part.floor))
    throw new Error("[graphics3D] " + part.id + ": expected a building and an integer floor");
}

function inverse(part: BuildingRoom3D | BuildingSlab3D) {
  checkPart(part);
  const local = affine3D.tryInvert(affine3D.identity(), part.basis);
  if (!local || !Number.isFinite(supportHeight3D(local, 0, 0, 0)))
    throw new Error("[graphics3D] " + part.id + ": invalid horizontal basis");
  return local;
}

function floorBounds(room: BuildingRoom3D) {
  const m = room.basis;
  return footprint3D({ ...m, m03: m.m03 - m.m01 / 2, m23: m.m23 - m.m21 / 2 }, room.id);
}

function graph(
  byId: ReadonlyMap<string, BuildingRoom3D>,
  connections: readonly BuildingPassage3D[],
) {
  const edges = new Map<string | undefined, BuildingPassage3D[]>();
  for (const link of connections) {
    if (link.from === link.to || !(link.transmission >= 0 && link.transmission <= 1))
      throw new Error("[graphics3D] " + link.id + ": invalid passage endpoints or transmission");
    for (const end of [link.from, link.to]) {
      if (end !== undefined && !byId.has(end))
        throw new Error("[graphics3D] " + link.id + ": missing room " + end);
      const adjacent = edges.get(end);
      if (adjacent) adjacent.push(link);
      else edges.set(end, [link]);
    }
  }
  // All edge gains are at most one. A settled room cannot be improved by a later path.
  function gain(from: string | undefined, to: string | undefined, walking: boolean): number {
    if ((from !== undefined && !byId.has(from)) || (to !== undefined && !byId.has(to))) return 0;
    if (from === to) return 1;
    const best = new Map<string | undefined, number>([[from, 1]]);
    const pending = new Set([from]);
    while (pending.size) {
      let current: string | undefined,
        value = 0;
      for (const id of pending) {
        const candidate = best.get(id)!;
        if (candidate > value) {
          value = candidate;
          current = id;
        }
      }
      if (current === to) return value;
      pending.delete(current);
      for (const link of edges.get(current) ?? []) {
        const other = link.from === current ? link.to : link.from;
        const next = value * (walking ? Number(link.passable) : link.transmission);
        if (next <= (best.get(other) ?? 0)) continue;
        best.set(other, next);
        pending.add(other);
      }
    }
    return 0;
  }
  return gain;
}

/** Compile committed placements once per edit or restore. Queries never inspect a camera's draw list. */
export function buildingSpaces3D(layout: BuildingLayout3D) {
  const rooms = order(layout.rooms);
  const slabs = order(layout.slabs);
  const supports = order(layout.supports);
  const openings = order(layout.openings);
  const stairs = order(layout.stairs);
  const passages = order(layout.passages);
  const byId = new Map(rooms.map((room) => [room.id, room]));
  const gain = graph(byId, order([...openings, ...stairs, ...passages]));
  for (const opening of openings) {
    if (
      !affine3D.isInvertible(opening.basis) ||
      ![opening.basis.m03, opening.basis.m13, opening.basis.m23].every(Number.isFinite)
    )
      throw new Error("[graphics3D] " + opening.id + ": invalid opening basis");
  }
  const floors = new Map<number, { room: BuildingRoom3D; bounds: Footprint3D }[]>();
  for (const room of rooms) {
    inverse(room);
    const bounds = room.bounds ?? floorBounds(room);
    const storey = floors.get(room.floor);
    if (storey) storey.push({ room, bounds });
    else floors.set(room.floor, [{ room, bounds }]);
  }
  for (const stair of stairs) {
    const { bottom, top } = stair;
    if (
      !stair.building ||
      !Number.isSafeInteger(bottom.floor) ||
      !Number.isSafeInteger(top.floor) ||
      (stair.from !== undefined && byId.get(stair.from)!.floor !== bottom.floor) ||
      (stair.to !== undefined && byId.get(stair.to)!.floor !== top.floor) ||
      top.floor <= bottom.floor ||
      ![bottom.x, bottom.z, top.x, top.z].every(Number.isFinite)
    )
      throw new Error("[graphics3D] " + stair.id + ": invalid stair landings");
  }
  // Bin the X projection once. A weather frame can sample thousands of short
  // segments through an otherwise static stack. Large roofs span several bins.
  let west = Infinity,
    east = -Infinity;
  const panels = slabs.map((slab) => {
    const local = inverse(slab);
    const bounds = footprint3D(slab.basis, slab.id);
    const left = bounds.x - bounds.w / 2,
      right = bounds.x + bounds.w / 2;
    west = Math.min(west, left);
    east = Math.max(east, right);
    return { slab, local, bounds, left, right };
  });
  const count = Math.ceil(Math.sqrt(panels.length));
  const scale = east > west ? count / (east - west) : 0;
  const bins = Array.from({ length: count }, () => [] as typeof panels);
  function bin(x: number) {
    return Math.max(0, Math.min(count - 1, Math.floor((x - west) * scale)));
  }
  for (const panel of panels) {
    const end = bin(panel.right + 1e-10);
    for (let i = bin(panel.left - 1e-10); i <= end; i++) bins[i]!.push(panel);
  }

  function roomAt(x: number, z: number, floor: number) {
    const storey = floors.get(floor);
    if (!storey) return;
    for (const entry of storey)
      if (containsFootprint3D(entry.bounds, x, z, 1e-10)) return entry.room;
    return undefined;
  }

  function hit(x: number, z: number, above?: number): BuildingHit3D | undefined {
    if (!(x >= west - 1e-10 && x <= east + 1e-10)) return;
    let match: BuildingSlab3D | undefined;
    let y = above === undefined ? -Infinity : Infinity;
    for (const { bounds, local, slab } of bins[bin(x)]!) {
      if (!containsFootprint3D(bounds, x, z, 1e-10)) continue;
      const height = supportHeight3D(local, 0, x, z)!;
      if (above === undefined ? height <= y : height <= above || height >= y) continue;
      match = slab;
      y = height;
    }
    if (!match) return;
    return { id: match.id, building: match.building, kind: match.kind, floor: match.floor, y };
  }

  function openAbove(x: number, z: number, floor: number, through = Infinity) {
    if (!(x >= west - 1e-10 && x <= east + 1e-10)) return true;
    for (const { bounds, slab } of bins[bin(x)]!) {
      if (slab.floor > floor && slab.floor <= through && containsFootprint3D(bounds, x, z, 1e-10))
        return false;
    }
    return true;
  }

  /** Keep precipitation outside physical cover and outside the projected hole left by a section. */
  function clips(
    section: BuildingSection3D | undefined,
    x: number,
    y: number,
    z: number,
    pad: number,
    /** Backward view direction at the sample, from the particle toward the camera. */
    camera: Pick<Readonly<Affine3D>, "m02" | "m12" | "m22">,
    floorY: number,
  ) {
    const run = section && camera.m12 > 0 ? Math.max(0, y + pad - floorY) / camera.m12 : 0;
    const endX = x - camera.m02 * run,
      endZ = z - camera.m22 * run;
    const left = Math.min(x, endX) - pad - 1e-10;
    const right = Math.max(x, endX) + pad + 1e-10;
    if (right < west || left > east) return false;
    const first = bin(left),
      last = bin(right);
    for (let index = first; index <= last; index++) {
      for (const { bounds, local, slab, left: panelStart } of bins[index]!) {
        if (index > first && bin(panelStart - 1e-10) < index) continue;
        if (section && section.floor < slab.floor && inSection3D(section, slab.building)) {
          if (crossesFootprint3D(bounds, x, z, endX, endZ, pad)) return true;
        } else if (
          containsFootprint3D(bounds, x, z, pad + 1e-10) &&
          y < supportHeight3D(local, 0, x, z)!
        )
          return true;
      }
    }
    return false;
  }

  return {
    rooms,
    slabs,
    supports,
    openings,
    stairs,
    passages,
    roomAt,
    openAbove,
    clips,
    cover: (x: number, y: number, z: number) => hit(x, z, y),
    rooftop: (x: number, z: number) => hit(x, z),
    passable: (from: string | undefined, to: string | undefined) => gain(from, to, true) > 0,
    transmission: (from: string | undefined, to: string | undefined) => gain(from, to, false),
  };
}

export type BuildingSpaces3D = ReturnType<typeof buildingSpaces3D>;
