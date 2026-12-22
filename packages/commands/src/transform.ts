import { affine3D, decomposeTRS, mat2d, type Affine3D, type Mat2d, type Trs } from "@takten/math";
import { own, type ComponentRegistry, type ResolvedDocument } from "@takten/scene";
import { Inherit2D, Transform2D, Transform3D, inheritedMatrix } from "@takten/transform";

import { CommandError } from "./errors";
import { notAllowed } from "./locate";

const FIELDS = ["x", "y", "rotation", "scaleX", "scaleY"] as const;

/** A rotated child of an unevenly scaled parent is skewed, which `Transform2D` cannot hold. */
const MAX_SHEAR = 1e-6;

const withinOf = ({ entities }: ResolvedDocument, id: string): string | null => {
  const inherit = own(entities.get(id)?.components ?? {}, Inherit2D.name);
  return ((inherit && own(inherit, "within")) ?? null) as string | null;
};

const isAbove = ({ entities }: ResolvedDocument, above: string, id: string): boolean => {
  let at = entities.get(id)?.parent ?? null;
  while (at !== null && at !== above) at = entities.get(at)?.parent ?? null;
  return at === above;
};

function checkWithin(resolved: ResolvedDocument, id: string): void {
  const within = withinOf(resolved, id);
  if (within === null || isAbove(resolved, within, id)) return;
  throw new CommandError({
    code: "NOT_ALLOWED",
    message: `"${id}" follows "${within}" by Inherit2D.within, which is not above it; change that first`,
  });
}

/** Throws `NOT_ALLOWED` if `Inherit2D` of `id` or something below it names an entity that is not above. */
export function checkInheritance(resolved: ResolvedDocument, id: string): void {
  for (const other of resolved.entities.keys()) {
    if (other === id || isAbove(resolved, id, other)) checkWithin(resolved, other);
  }
}

/**
 * The matrix of `parent` as `id` sees it, by its `Inherit2D`, at the local position that `placeIn` gives: it gets the matrix
 * that this position is in.
 */
function seenBy(
  resolved: ResolvedDocument,
  registry: ComponentRegistry,
  id: string,
  parent: Mat2d | null,
  placeIn: (space: Mat2d | null) => { readonly x: number; readonly y: number },
): Mat2d | null {
  const entity = resolved.entities.get(id);
  const inherit = entity && own(entity.components, Inherit2D.name);
  if (!parent || !inherit) return parent;
  checkWithin(resolved, id);
  const isOn = (field: "position" | "rotation" | "scale") => own(inherit, field) !== false;
  const flags = { position: isOn("position"), rotation: isOn("rotation"), scale: isOn("scale") };
  const within = worldMatrix(resolved, registry, withinOf(resolved, id));
  const { x, y } = placeIn(flags.position ? parent : within);
  return inheritedMatrix(mat2d.identity(), parent, within, flags, x, y);
}

/** The world matrix of an entity as `transform.propagate` computes it; null without a `Transform2D`. */
function worldMatrix(
  resolved: ResolvedDocument,
  registry: ComponentRegistry,
  id: string | null,
): Mat2d | null {
  const entity = id === null ? undefined : resolved.entities.get(id);
  const local = entity && own(entity.components, Transform2D.name);
  if (!entity || !local) return null;
  const fields = registry.get(Transform2D.name)?.fields;
  const [x, y, rotation, scaleX, scaleY] = FIELDS.map(
    (f) => (own(local, f) ?? fields?.get(f)?.default) as number,
  ) as [number, number, number, number, number];
  const m = mat2d.fromTRS(mat2d.identity(), x, y, rotation, scaleX, scaleY);
  const above = worldMatrix(resolved, registry, entity.parent);
  const parent = seenBy(resolved, registry, entity.id, above, () => ({ x, y }));
  return parent ? mat2d.multiply(m, parent, m) : m;
}

function spatialMatrix({ entities }: ResolvedDocument, id: string | null): Affine3D {
  const chain = [];
  for (let at = id; at !== null;) {
    const entity = entities.get(at);
    if (!entity) break;
    const pose = entity.components.Transform3D;
    if (pose) chain.push(pose);
    at = entity.parent;
  }
  const world = affine3D.identity();
  for (const fields of chain.reverse()) {
    const pose = affine3D.normalizeRotation({
      x: 0,
      y: 0,
      z: 0,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      scaleX: 1,
      scaleY: 1,
      scaleZ: 1,
      ...fields,
    });
    affine3D.multiply(world, world, affine3D.fromTRS(affine3D.identity(), pose));
  }
  return world;
}

/** Compute the complete local pose before changing the parent or any overrides. */
export function localUnder(
  resolved: ResolvedDocument,
  registry: ComponentRegistry,
  id: string,
  parent: string | null,
  path: readonly string[],
): { component: string; fields: Record<string, number> } | null {
  if (resolved.entities.get(id)?.components.Transform3D) {
    try {
      const inverse = affine3D.invert(affine3D.identity(), spatialMatrix(resolved, parent));
      const local = affine3D.multiply(inverse, inverse, spatialMatrix(resolved, id));
      return { component: Transform3D.name, fields: { ...affine3D.decompose(local) } };
    } catch (cause) {
      const message = `Cannot keep "${id}" under "${parent}" in ${resolved.file}: ${String(cause)}`;
      throw notAllowed(resolved.file, [...path, "parent"], message);
    }
  }
  const world = worldMatrix(resolved, registry, id);
  if (!world) {
    for (const child of resolved.entities.values()) {
      if (child.components.Transform3D && isAbove(resolved, id, child.id)) {
        throw notAllowed(
          resolved.file,
          path,
          `Keeping the world pose of "${id}" requires Transform3D on the moved root`,
        );
      }
    }
    return null;
  }
  const inverseOf = (m: Mat2d) => {
    if (m.a * m.d - m.b * m.c === 0) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `"${parent}" has a scale of 0, so nothing can keep its place under it`,
      });
    }
    return mat2d.invert(mat2d.identity(), m);
  };
  const place = { x: world.tx, y: world.ty };
  const above = worldMatrix(resolved, registry, parent);
  const outer = seenBy(resolved, registry, id, above, (space) =>
    space ? mat2d.transformPoint(place, inverseOf(space), place.x, place.y) : place,
  );
  const local = outer ? mat2d.multiply(mat2d.identity(), inverseOf(outer), world) : world;
  const trs: Trs = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, shear: 0 };
  decomposeTRS(trs, local);
  if (Math.abs(trs.shear) > MAX_SHEAR) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `"${id}" would be skewed under "${parent}", whose scale is uneven; keep its local transform instead`,
    });
  }
  return {
    component: Transform2D.name,
    fields: Object.fromEntries(FIELDS.map((f) => [f, trs[f]])),
  };
}
