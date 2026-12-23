import { dataEqual, serializeDataJson, type DataKind, type EditSession } from "@takten/commands";
import { geometryCatalog3D, type GeometryShape3D } from "@takten/physics3d";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import {
  documentKind,
  DocumentError,
  entitiesOf,
  isObject,
  jsonEqual,
  jsonPointer,
  own,
  type ComponentRegistry,
  type JsonObject,
  type SourceDocument,
} from "@takten/scene";
import { Schema as S, Result } from "effect";

const positive = S.Int.check(S.isGreaterThan(0));
const nonnegative = S.Int.check(S.isGreaterThanOrEqualTo(0));
const id = S.NonEmptyString.check(S.isPattern(/^[A-Za-z0-9_-]+$/));
const optional = S.optionalKey;
const mesh = { name: id, vertices: S.Array(S.Finite) };
const acceptedShape = S.Union([
  S.Struct({ ...mesh, kind: S.Literal("hull") }),
  S.Struct({ ...mesh, kind: S.Literal("trimesh"), indices: S.Array(nonnegative) }),
]);
export type CollisionShape = typeof acceptedShape.Type;
export const collisionLimits = {
  sourceBytes: 64 * 1024 * 1024,
  cells: 4194304,
  perimeter: 32768,
  corners: 2048,
  inputVertices: 500000,
  inputTriangles: 500000,
  parts: 128,
  vertices: 250000,
  triangles: 250000,
  bytes: 8388608,
};
const basic = {
  name: id,
  source: S.NonEmptyString,
  limits: optional(
    S.Struct({
      sourceBytes: optional(positive),
      cells: optional(positive),
      perimeter: optional(positive),
      corners: optional(positive),
      inputVertices: optional(positive),
      inputTriangles: optional(positive),
      parts: optional(positive),
      vertices: optional(positive),
      triangles: optional(positive),
      bytes: optional(positive),
    }),
  ),
  placement: optional(
    S.Struct({
      file: S.NonEmptyString,
      body: S.NonEmptyString,
      fingerprint: S.NonEmptyString,
      children: S.Array(
        S.Struct({
          id,
          key: S.NonEmptyString,
          fields: S.JsonObject,
          geometry: optional(acceptedShape),
        }),
      ),
    }),
  ),
};
const spatial = {
  ...basic,
  scene: optional(S.NonEmptyString),
  nodes: optional(S.NonEmptyArray(S.NonEmptyString)),
  /** Row-major affine 3 x 4 from the source asset into body space. */
  transform: optional(S.Array(S.Finite).check(S.isMinLength(12), S.isMaxLength(12))),
};
export const collisionRecipe = S.Union([
  S.Struct({ ...spatial, kind: S.Literals(["trimesh", "hull"]) }),
  S.Struct({
    ...spatial,
    kind: S.Literal("decompose"),
    requestedParts: positive.check(S.isLessThanOrEqualTo(128)),
  }),
  S.Struct({
    ...basic,
    kind: S.Literal("mask"),
    frame: optional(
      S.Struct({
        x: nonnegative,
        y: nonnegative,
        width: positive,
        height: positive,
        trimX: optional(nonnegative),
        trimY: optional(nonnegative),
        sourceWidth: optional(positive),
        sourceHeight: optional(positive),
      }),
    ),
    threshold: nonnegative.check(S.isLessThanOrEqualTo(255)),
    pivot: S.Tuple([S.Finite, S.Finite]),
    unitsPerPixel: S.Finite.check(S.isGreaterThan(0)),
  }),
]);
export type CollisionRecipe = typeof collisionRecipe.Type;
export const collisionPartName = (output: string, key: string) => output + "-" + key.slice(0, 16);

type Placement = NonNullable<CollisionRecipe["placement"]>;

export function placementChild(
  document: SourceDocument | undefined,
  placement: Placement,
  component: string,
  child: Placement["children"][number],
) {
  const entity = document && own(entitiesOf(document), child.id);
  const collider = entity?.[component];
  if (
    !entity ||
    entity.parent !== placement.body ||
    !isObject(collider) ||
    Object.keys(child.fields).some(
      (key) => !jsonEqual(collider[key], (child.fields as JsonObject)[key]),
    )
  )
    return {
      issue: {
        file: placement.file,
        path: jsonPointer(["entities", child.id]),
        message: `${child.id} is missing or changed its parent or managed ${component} fields`,
      },
    };
  return { entity, collider };
}

// The editable source can already be newer than the last accepted placement.
export function placementGeometry(recipe: CollisionRecipe) {
  if (recipe.kind === "mask" || !recipe.placement) return [];
  return recipe.placement.children.map(({ fields, key, geometry }) => {
    const name = recipe.kind === "decompose" ? collisionPartName(recipe.name, key) : recipe.name;
    const kind = recipe.kind === "trimesh" ? "trimesh" : "hull";
    if (
      geometry?.name !== name ||
      geometry.kind !== kind ||
      fields.geometry !== name ||
      fields.shape !== kind ||
      (recipe.kind !== "decompose" && key !== name)
    )
      throw new Error(
        `Keep the accepted output name and geometry together for ${name}. Remove the placement and its colliders before renaming the output.`,
      );
    return { ...geometry, recipe: recipe.name };
  });
}

function recipeOwner(shape: GeometryShape3D) {
  return shape.kind === "heightfield" ? undefined : shape.recipe;
}

function projectGeometry(
  base: ComponentRegistry,
  accepted: readonly (CollisionShape & { recipe: string })[],
  retain: (owner: string) => boolean,
) {
  const catalog = base.geometry3D;
  const shapes = catalog?.shapes;
  if (!shapes) return base;
  const retained = shapes.filter((shape) => {
    const owner = recipeOwner(shape);
    return !owner || retain(owner);
  });
  if (!accepted.length && retained.length === shapes.length) return base;
  const current = geometryCatalog3D([...retained, ...accepted]);
  // A different recipe can take ownership of physically identical geometry.
  if (
    current.fingerprint === catalog.fingerprint &&
    current.shapes.every((shape, i) => recipeOwner(shape) === recipeOwner(shapes[i]!))
  )
    return base;
  return base.withGeometry3D(physics3dAuthoring(current));
}

export const capturedGeometry = S.Struct({
  fingerprint: S.String,
  baked: S.Array(S.Struct({ recipe: id, geometry: acceptedShape })),
});

// Accepted placements already carry their vertices in the document. Recipes used
// directly by game scenes have no placement and need the selected build's bake.
export function captureGeometry(
  { registry, data }: Pick<EditSession, "registry" | "data">,
  loaded?: string,
) {
  const catalog = registry.geometry3D;
  if (!catalog || loaded === catalog.fingerprint) return;
  const unplaced = new Set<string>();
  for (const [file, value] of data) {
    if (!file.endsWith(collisionKind.suffix)) continue;
    const recipe = value as CollisionRecipe;
    if (!recipe.placement) unplaced.add(recipe.name);
  }
  const baked: { recipe: string; geometry: CollisionShape }[] = [];
  for (const shape of catalog.shapes ?? []) {
    if (shape.kind === "heightfield" || !shape.recipe || !unplaced.has(shape.recipe)) continue;
    const mesh = { name: shape.name, vertices: Array.from(shape.vertices) };
    baked.push({
      recipe: shape.recipe,
      geometry:
        shape.kind === "hull"
          ? { ...mesh, kind: shape.kind }
          : { ...mesh, kind: shape.kind, indices: Array.from(shape.indices) },
    });
  }
  return { fingerprint: catalog.fingerprint, baked };
}

/** Keep hand-authored terrain. The selected documents supply every placed recipe. */
export function restoreGeometry(base: ComponentRegistry, captured: typeof capturedGeometry.Type) {
  return projectGeometry(
    base,
    captured.baked.map(({ recipe, geometry }) => ({ ...geometry, recipe })),
    () => false,
  );
}

/** Preview one replacement against the complete catalog of the current revision. */
export function collisionRegistry(base: ComponentRegistry, recipe: CollisionRecipe) {
  if (recipe.kind === "mask" || !recipe.placement) return base;
  return projectGeometry(base, placementGeometry(recipe), (owner) => owner !== recipe.name);
}

export function registerCollisionOutput(outputs: Map<string, string>, name: string, file: string) {
  const previous = outputs.get(name);
  if (previous)
    throw new DocumentError({
      issues: [
        { file, path: "/name", message: `duplicate collision output ${name} in ${previous}` },
      ],
    });
  outputs.set(name, file);
}

export const collisionKind: DataKind = {
  documentSaveIssue(data, previous, before, after) {
    const { kind, placement } = data as CollisionRecipe;
    if (!placement) return;
    const document = after.get(placement.file);
    const original = before.get(placement.file);
    if (data === previous && document === original) return;
    const component = kind === "mask" ? "Collider2D" : "Collider3D";
    const prior = previous as CollisionRecipe | undefined;
    let refreshed: boolean | undefined;
    for (const child of placement.children) {
      const { issue } = placementChild(document, placement, component, child);
      if (!issue) continue;
      // An unchanged placement can be repaired one child at a time.
      refreshed ??= kind !== prior?.kind || !dataEqual(placement, prior.placement);
      if (refreshed || !placementChild(original, placement, component, child).issue) return issue;
    }
    return undefined;
  },
  assets(data) {
    const { source, placement } = data as CollisionRecipe;
    const input = { path: ["source"], asset: source, projectFile: "source" } as const;
    if (!placement) return [input];
    return [
      input,
      {
        path: ["placement", "file"],
        asset: placement.file,
        projectFile: documentKind(placement.file)!,
      },
    ];
  },
  editingRegistry(base, files) {
    const outputs = new Map<string, string>();
    const recipes: CollisionRecipe[] = [];
    const unplaced = new Set<string>();
    for (const [file, data] of files) {
      const recipe = data as CollisionRecipe;
      registerCollisionOutput(outputs, recipe.name, file);
      if (recipe.kind === "mask") continue;
      if (recipe.placement) recipes.push(recipe);
      else unplaced.add(recipe.name);
    }
    return projectGeometry(base, recipes.flatMap(placementGeometry), (owner) =>
      unplaced.has(owner),
    );
  },
  suffix: ".collision.json",
  normalize(raw, file) {
    const decoded = S.decodeUnknownResult(collisionRecipe)(raw, { onExcessProperty: "error" });
    if (Result.isFailure(decoded))
      throw new DocumentError({ issues: [{ file, path: "", message: decoded.failure.message }] });
    const recipe = decoded.success;
    if (recipe.placement && !documentKind(recipe.placement.file)) {
      throw new DocumentError({
        issues: [{ file, path: "/placement/file", message: "Expected a scene or prefab path" }],
      });
    }
    if (recipe.placement && recipe.kind !== "mask") {
      try {
        const catalog = geometryCatalog3D(placementGeometry(recipe));
        if (catalog.fingerprint !== recipe.placement.fingerprint)
          throw new Error("Accepted geometry does not match the placement fingerprint");
      } catch (cause) {
        throw new DocumentError({ issues: [{ file, path: "/placement", message: String(cause) }] });
      }
    }
    return recipe;
  },
  serialize: serializeDataJson,
};
