import {
  defineBinaryResource,
  defineRuntimeResource,
  fixedArray,
  u16,
  u32,
  type Cursor,
  type World,
} from "@takten/ecs";
import { getNodeRefIndex, type NavMesh } from "navcat";
import type { Agent3D } from "./agent";

// One-based slots. The baked mesh is immutable and its digest is part of the snapshot layout.
export function defineSuffixes(capacity: number) {
  return defineBinaryResource("NavigationSuffixes3D", {
    used: u16(),
    free: u16(),
    next: fixedArray(u16(), capacity),
    nodes: fixedArray(u32(), capacity),
  });
}

type Pool = Cursor<ReturnType<typeof defineSuffixes>["schema"]>;
export const Suffixes = defineRuntimeResource<"NavigationSuffixPool3D", Pool>(
  "NavigationSuffixPool3D",
);

export function retainSuffix(world: World, a: Agent3D, refs: number[], start: number) {
  const pool = world.getResource(Suffixes);
  // Once the free list drains, every slot below used is occupied.
  for (let i = refs.length - 1; i >= start; i--) {
    const slot = pool.free || pool.used + 1;
    pool.free = pool.next.get(slot - 1);
    pool.nodes.set(slot - 1, getNodeRefIndex(refs[i]!));
    pool.next.set(slot - 1, a.suffixHead);
    a.suffixHead = slot;
    pool.used++;
  }
  a.suffixCount = refs.length - start;
}

export function releaseSuffix(world: World, head: number, count: number) {
  if (!count) return head;
  const pool = world.getResource(Suffixes);
  for (let i = 0; i < count; i++) {
    const next = pool.next.get(head - 1);
    pool.next.set(head - 1, pool.free);
    pool.free = head;
    head = next;
  }
  pool.used -= count;
  return head;
}

export function* suffixRefs(world: World, mesh: NavMesh, head: number) {
  const pool = world.getResource(Suffixes);
  for (let slot = head; slot; slot = pool.next.get(slot - 1))
    yield mesh.nodes[pool.nodes.get(slot - 1)]!.ref;
}
