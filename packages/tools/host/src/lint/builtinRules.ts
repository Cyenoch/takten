import { posix } from "node:path";
import { Predicate } from "effect";

import { compareCodeUnit } from "../pathPolicy";
import { defineLintRule } from "./rule";
import type {
  AnyLintRule,
  LintContext,
  LintDocumentEntry,
  LintFinding,
  LintResolvedEntity,
  LintTableIssue,
} from "./types";

const REQUIRES_TRANSFORM2D: ReadonlySet<string> = new Set([
  "Sprite",
  "NineSlice",
  "TilingSprite",
  "Polygon2D",
  "Line2D",
  "Primitive2D",
  "Mesh2D",
  "SkinnedMesh2D",
  "Text2D",
  "ParticleEmitter",
  "SimParticles",
  "TileLayer",
  "Camera2D",
  "CameraTarget",
  "CameraZone",
  "VisibilityNotifier",
  "PointLight2D",
  "DirectionalLight2D",
  "LightOccluder2D",
  "AudioSource2D",
  "AudioListener2D",
  "Collider2D",
  "RigidBody2D",
  "RayCast2D",
  "ShapeCast2D",
  "NavAgent",
  "NavObstacle",
  "PathFollow",
]);

const COMPANION_REQUIREMENTS: readonly {
  readonly component: string;
  readonly requires: string;
  readonly reason: string;
}[] = [
  {
    component: "SpriteAnimation",
    requires: "Sprite",
    reason:
      "SpriteAnimation advances frame sequences by writing Sprite.texture on the same entity.",
  },
  {
    component: "NineSlice",
    requires: "Sprite",
    reason: "NineSlice slices and renders the texture provided by Sprite on the same entity.",
  },
  {
    component: "TilingSprite",
    requires: "Sprite",
    reason: "TilingSprite tiles the texture provided by Sprite on the same entity.",
  },
  {
    component: "Typewriter",
    requires: "Text2D",
    reason: "Typewriter reveals characters of Text2D on the same entity.",
  },
  {
    component: "TileNavigation",
    requires: "TileLayer",
    reason: "TileNavigation builds walkable navigation cells from TileLayer on the same entity.",
  },
];

const RENDERABLE_LAYER_COMPONENTS: ReadonlySet<string> = new Set([
  "Sprite",
  "Polygon2D",
  "Line2D",
  "Primitive2D",
  "Mesh2D",
  "SkinnedMesh2D",
  "Text2D",
  "ParticleEmitter",
  "SimParticles",
  "TileLayer",
]);

const KNOWN_NUMERIC_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  Transform2D: new Set(["x", "y", "rotation", "scaleX", "scaleY"]),
  Camera2D: new Set([
    "order",
    "zoom",
    "viewHeight",
    "pixelSize",
    "rotation",
    "viewportX",
    "viewportY",
    "viewportWidth",
    "viewportHeight",
    "smoothing",
    "deadZoneX",
    "deadZoneY",
    "lookahead",
    "lookaheadLimit",
    "offsetX",
    "offsetY",
    "zoomSmoothing",
    "minZoom",
    "minX",
    "minY",
    "maxX",
    "maxY",
  ]),
  Sprite: new Set(["anchorX", "anchorY", "alpha", "zIndex"]),
  Collider2D: new Set([
    "radius",
    "halfWidth",
    "halfHeight",
    "offsetX",
    "offsetY",
    "friction",
    "restitution",
    "density",
  ]),
  RigidBody2D: new Set(["mass", "linearDamping", "angularDamping", "gravityScale"]),
  Velocity2D: new Set(["vx", "vy", "angular"]),
  Primitive2D: new Set(["width", "height", "radius", "strokeWidth"]),
  NineSlice: new Set(["width", "height", "left", "top", "right", "bottom", "scale"]),
  TilingSprite: new Set(["width", "height", "offsetX", "offsetY"]),
};

const KNOWN_FILE_ASSET_FIELDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  Sprite: { texture: "texture" },
  AudioSource2D: { sound: "sound" },
  AudioSource3D: { sound: "sound" },
  TileLayer: { map: "tilemap" },
  ParticleEmitter: { effect: "particle" },
  SimParticles: { effect: "particle" },
  Text2D: { font: "font" },
  PointLight2D: { texture: "texture" },
  DirectionalLight2D: { texture: "texture" },
  SpriteNormal: { texture: "texture" },
  Polygon2D: { texture: "texture", outline: "shape" },
  Line2D: { texture: "texture", outline: "shape", widthCurve: "curve", gradient: "gradient" },
  Primitive2D: { texture: "texture" },
  Mesh2D: { texture: "texture", mesh: "mesh" },
  Material: { shader: "shader", map: "texture" },
  PostShader: { shader: "shader", map: "texture" },
  ColorAdjust: { lut: "texture" },
  PathFollow: { path: "path" },
  AiAgent: { tree: "behaviorTree" },
  AnimationPlayer: { clip: "animation" },
  AnimationStateMachine: { machine: "stateMachine" },
  SkinSet: { set: "skinSet", shown: "skinSet" },
  SkinnedMesh2D: { texture: "texture" },
};

const NON_FINITE_STRING_RE = /^[+-]?(?:nan|infinity)$/i;

function buildChildrenMap(
  entities: ReadonlyMap<string, LintResolvedEntity>,
): ReadonlyMap<string, readonly string[]> {
  const children = new Map<string, string[]>();
  for (const entity of entities.values()) {
    if (entity.parent === null) continue;
    const list = children.get(entity.parent);
    if (list) list.push(entity.id);
    else children.set(entity.parent, [entity.id]);
  }
  return children;
}

function hasColliderInSubtree(
  rootId: string,
  entities: ReadonlyMap<string, LintResolvedEntity>,
  childrenByParent: ReadonlyMap<string, readonly string[]>,
): boolean {
  const stack = [rootId];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const ent = entities.get(id);
    if (ent && Object.hasOwn(ent.components, "Collider2D")) {
      return true;
    }
    for (const childId of childrenByParent.get(id) ?? []) {
      stack.push(childId);
    }
  }
  return false;
}

function checkRequiredComponents(docs: ReadonlyMap<string, LintDocumentEntry>): LintFinding[] {
  const findings: LintFinding[] = [];

  for (const doc of docs.values()) {
    const childrenByParent = buildChildrenMap(doc.entities);
    for (const entity of doc.entities.values()) {
      const compNames = Object.keys(entity.components).sort(compareCodeUnit);
      const hasTransform = Object.hasOwn(entity.components, "Transform2D");

      if (!hasTransform) {
        const spatialComp = compNames.find((name) => REQUIRES_TRANSFORM2D.has(name));
        if (spatialComp !== undefined) {
          findings.push({
            code: "MISSING_TRANSFORM2D",
            severity: "error",
            message: `entity "${entity.id}" has ${spatialComp} without Transform2D`,
            location: {
              file: doc.file,
              entity: entity.id,
              component: spatialComp,
            },
            contract: `${spatialComp} requires Transform2D on the same entity to establish position, rotation, and scale.`,
            remediation: `Add a "Transform2D" component to entity "${entity.id}" in ${doc.file}.`,
            fix: {
              description: `Add Transform2D component to "${entity.id}"`,
              command: "component.add",
              payload: { file: doc.file, entity: entity.id, component: "Transform2D" },
            },
          });
        }
      }

      if (Object.hasOwn(entity.components, "RigidBody2D")) {
        if (!Object.hasOwn(entity.components, "Velocity2D")) {
          findings.push({
            code: "MISSING_VELOCITY2D",
            severity: "error",
            message: `entity "${entity.id}" has RigidBody2D without Velocity2D`,
            location: {
              file: doc.file,
              entity: entity.id,
              component: "RigidBody2D",
            },
            contract: "Physics2D requires every entity with RigidBody2D to also carry Velocity2D.",
            remediation: `Add a "Velocity2D" component to entity "${entity.id}" in ${doc.file}.`,
            fix: {
              description: `Add Velocity2D component to "${entity.id}"`,
              command: "component.add",
              payload: { file: doc.file, entity: entity.id, component: "Velocity2D" },
            },
          });
        }

        if (!hasColliderInSubtree(entity.id, doc.entities, childrenByParent)) {
          findings.push({
            code: "MISSING_COLLIDER2D",
            severity: "error",
            message: `entity "${entity.id}" has RigidBody2D but no Collider2D on itself or any child entity`,
            location: {
              file: doc.file,
              entity: entity.id,
              component: "RigidBody2D",
            },
            contract:
              "A RigidBody2D needs at least one Collider2D on the entity or a ChildOf descendant to participate in collisions and mass calculation.",
            remediation: `Add a "Collider2D" component to entity "${entity.id}" (or a child entity) in ${doc.file}.`,
            fix: {
              description: `Add Collider2D component to "${entity.id}"`,
              command: "component.add",
              payload: { file: doc.file, entity: entity.id, component: "Collider2D" },
            },
          });
        }
      }

      for (const req of COMPANION_REQUIREMENTS) {
        if (
          Object.hasOwn(entity.components, req.component) &&
          !Object.hasOwn(entity.components, req.requires)
        ) {
          findings.push({
            code: "MISSING_COMPANION_COMPONENT",
            severity: "error",
            message: `entity "${entity.id}" has ${req.component} without ${req.requires}`,
            location: {
              file: doc.file,
              entity: entity.id,
              component: req.component,
            },
            contract: req.reason,
            remediation: `Add "${req.requires}" to entity "${entity.id}" in ${doc.file}, or remove "${req.component}".`,
            fix: {
              description: `Add ${req.requires} component to "${entity.id}"`,
              command: "component.add",
              payload: { file: doc.file, entity: entity.id, component: req.requires },
            },
          });
        }
      }
    }
  }

  return findings;
}

function isNumericField(component: string, field: string, context: LintContext): boolean {
  if (context.componentMeta.get(component)?.numberFields.has(field)) return true;
  return KNOWN_NUMERIC_FIELDS[component]?.has(field) ?? false;
}

function checkNonFiniteValue(
  file: string,
  entityId: string,
  component: string,
  field: string,
  value: unknown,
  context: LintContext,
  seenKeys: Set<string>,
  findings: LintFinding[],
): void {
  const pushFinding = (badToken: string) => {
    const key = `${file}|${entityId}|${component}|${field}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    findings.push({
      code: "NON_FINITE_NUMBER",
      severity: "error",
      message: `${component}.${field} on entity "${entityId}" has non-finite value (${badToken})`,
      location: {
        file,
        entity: entityId,
        component,
        field,
      },
      contract:
        "All numeric coordinates, rotations, scales, and component parameters must be finite numbers for deterministic simulation and rendering.",
      remediation: `Replace "${component}.${field}" on entity "${entityId}" with a finite number (e.g. 0 for coordinates/rotation, 1 for scale).`,
    });
  };

  if (typeof value === "number" && !Number.isFinite(value)) {
    pushFinding(String(value));
    return;
  }
  if (
    typeof value === "string" &&
    NON_FINITE_STRING_RE.test(value.trim()) &&
    isNumericField(component, field, context)
  ) {
    pushFinding(JSON.stringify(value));
    return;
  }
  if (Predicate.isObject(value) && !Array.isArray(value)) {
    for (const item of Object.values(value)) {
      if (typeof item === "number" && !Number.isFinite(item)) {
        pushFinding(String(item));
        return;
      }
      if (
        typeof item === "string" &&
        NON_FINITE_STRING_RE.test(item.trim()) &&
        isNumericField(component, field, context)
      ) {
        pushFinding(JSON.stringify(item));
        return;
      }
    }
  }
}

function checkFiniteNumbers(
  docs: ReadonlyMap<string, LintDocumentEntry>,
  context: LintContext,
): LintFinding[] {
  const findings: LintFinding[] = [];
  const seenKeys = new Set<string>();

  for (const doc of docs.values()) {
    for (const nf of doc.nonFiniteFields) {
      const entity = nf.entity ?? "<document>";
      const component = nf.component ?? "<unknown>";
      const field = nf.field ?? "<unknown>";
      const key = `${doc.file}|${entity}|${component}|${field}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      findings.push({
        code: "NON_FINITE_NUMBER",
        severity: "error",
        message: `${component}.${field} on entity "${entity}" has non-finite value (${nf.token})`,
        location: {
          file: doc.file,
          ...(nf.entity !== undefined ? { entity: nf.entity } : {}),
          ...(nf.component !== undefined ? { component: nf.component } : {}),
          ...(nf.field !== undefined ? { field: nf.field } : {}),
          path: nf.path,
        },
        contract:
          "All numeric coordinates, rotations, scales, and component parameters must be finite numbers for deterministic simulation and rendering.",
        remediation: `Replace non-finite token ${nf.token} at ${nf.path} in ${doc.file} with a finite number.`,
      });
    }

    for (const entity of doc.entities.values()) {
      for (const [compName, fields] of Object.entries(entity.components)) {
        for (const [fieldName, value] of Object.entries(fields)) {
          checkNonFiniteValue(
            doc.file,
            entity.id,
            compName,
            fieldName,
            value,
            context,
            seenKeys,
            findings,
          );
        }
      }
    }

    // Also inspect `@takten/scene` DocumentError issues for finite-number rejections on unexpanded docs.
    for (const issue of doc.sceneIssues) {
      if (!issue.message.includes("expected a finite number")) continue;
      const parts = issue.path.split("/").filter((seg) => seg.length > 0);
      const entity = parts[0] === "entities" ? parts[1] : undefined;
      const component =
        parts[0] === "entities" && parts[2] === "overrides"
          ? parts[4]
          : parts[0] === "entities" && parts[2] === "added"
            ? parts[4]
            : parts[0] === "entities"
              ? parts[2]
              : undefined;
      const field =
        parts[0] === "entities" && (parts[2] === "overrides" || parts[2] === "added")
          ? parts[5]
          : parts[0] === "entities"
            ? parts[3]
            : undefined;
      const key = `${doc.file}|${entity ?? "<document>"}|${component ?? "<unknown>"}|${field ?? "<unknown>"}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      findings.push({
        code: "NON_FINITE_NUMBER",
        severity: "error",
        message: `${component ?? "field"}${field ? `.${field}` : ""} has non-finite value (${issue.message})`,
        location: {
          file: doc.file,
          ...(entity !== undefined ? { entity } : {}),
          ...(component !== undefined ? { component } : {}),
          ...(field !== undefined ? { field } : {}),
          ...(issue.path.length > 0 ? { path: issue.path } : {}),
        },
        contract:
          "All numeric coordinates, rotations, scales, and component parameters must be finite numbers for deterministic simulation and rendering.",
        remediation: `Replace the non-finite value at ${issue.path || doc.file} with a finite number.`,
      });
    }
  }

  return findings;
}

function checkCameraLayerVisibility(context: LintContext): LintFinding[] {
  const findings: LintFinding[] = [];
  const layerNames = context.nameLists["layer"];
  const layerIndices = context.nameIndices["layer"];
  const nameByBit = new Map<number, string>();
  if (layerIndices !== undefined) {
    for (const [name, bitIdx] of Object.entries(layerIndices)) {
      nameByBit.set(bitIdx, name);
    }
  } else if (layerNames !== undefined) {
    for (let i = 0; i < layerNames.length; i++) {
      nameByBit.set(i, layerNames[i]!);
    }
  }
  const defaultLayerName = nameByBit.get(0);

  for (const doc of context.scenes.values()) {
    const cameras: Readonly<Record<string, unknown>>[] = [];
    for (const entity of doc.entities.values()) {
      const cam = entity.components["Camera2D"];
      if (cam !== undefined) cameras.push(cam);
    }
    if (cameras.length === 0) continue;

    const activeCameras = cameras.filter((cam) => cam["active"] !== false);
    let seesAllLayers = false;
    const visibleLayers = new Set<string>();
    const visibleBits = new Set<number>();
    let hasUnknownBitmask = false;

    for (const cam of activeCameras) {
      const mask = cam["layerMask"];
      if (mask === undefined) {
        seesAllLayers = true;
        break;
      }
      if (typeof mask === "string") {
        for (const name of mask.split(" ")) {
          if (name.length > 0) visibleLayers.add(name);
        }
      } else if (typeof mask === "number" && Number.isFinite(mask)) {
        const maskU32 = mask >>> 0;
        if (mask === -1 || maskU32 === 0xffffffff) {
          seesAllLayers = true;
          break;
        }
        if (layerIndices !== undefined) {
          for (const [name, bitIdx] of Object.entries(layerIndices)) {
            if (bitIdx >= 0 && bitIdx < 32 && ((maskU32 >>> bitIdx) & 1) === 1) {
              visibleLayers.add(name);
              visibleBits.add(bitIdx);
            }
          }
        } else {
          if (maskU32 !== 0) {
            hasUnknownBitmask = true;
          }
          for (let bit = 0; bit < 32; bit++) {
            if (((maskU32 >>> bit) & 1) === 1) {
              visibleBits.add(bit);
            }
          }
        }
      }
    }

    if (seesAllLayers) continue;

    for (const entity of doc.entities.values()) {
      for (const [compName, fields] of Object.entries(entity.components)) {
        if (!RENDERABLE_LAYER_COMPONENTS.has(compName)) continue;
        if (fields["visible"] === false) continue;

        const rawLayer = fields["layer"];
        let isVisible = false;
        let resolvedLayer: string | undefined;

        if (typeof rawLayer === "string" && rawLayer.length > 0) {
          resolvedLayer = rawLayer;
          if (visibleLayers.has(rawLayer)) {
            isVisible = true;
          } else if (layerIndices === undefined && activeCameras.length > 0 && hasUnknownBitmask) {
            // Without authoring.ts, string layer names cannot be mapped to numeric bitmask positions.
            isVisible = true;
          }
        } else if (typeof rawLayer === "number") {
          resolvedLayer = nameByBit.get(rawLayer) ?? `layer#${rawLayer}`;
          isVisible =
            visibleBits.has(rawLayer) ||
            (nameByBit.has(rawLayer) && visibleLayers.has(nameByBit.get(rawLayer)!));
        } else {
          resolvedLayer = defaultLayerName;
          if (defaultLayerName !== undefined) {
            isVisible = visibleLayers.has(defaultLayerName) || visibleBits.has(0);
          } else if (activeCameras.length > 0) {
            // Without authoring.ts, default layer 0 is excluded only when cameras allow zero layers.
            isVisible = hasUnknownBitmask || visibleBits.size > 0 || visibleLayers.size > 0;
          }
        }

        if (resolvedLayer === undefined && activeCameras.length > 0 && isVisible) continue;
        if (isVisible) continue;

        const layerLabel = resolvedLayer ?? "(default layer 0)";
        findings.push({
          code: "LAYER_NOT_VISIBLE",
          severity: "warning",
          message:
            activeCameras.length === 0
              ? `${compName} on entity "${entity.id}" renders on layer "${layerLabel}", but no active Camera2D is enabled in the scene`
              : `${compName} on entity "${entity.id}" renders on layer "${layerLabel}", which is excluded from every active Camera2D.layerMask`,
          location: {
            file: doc.file,
            entity: entity.id,
            component: compName,
            field: "layer",
          },
          contract:
            "Every visible renderable entity must belong to a layer included in at least one active Camera2D.layerMask so it is drawn at runtime.",
          remediation:
            activeCameras.length === 0
              ? `Enable an active Camera2D (set active: true) in ${doc.file} or verify a persistent camera covers this scene.`
              : `Add "${layerLabel}" to an active Camera2D.layerMask or move ${compName}.layer to a visible layer (${[...visibleLayers].sort(compareCodeUnit).join(", ") || "none"}).`,
        });
      }
    }
  }

  return findings;
}

function assetFieldsFor(
  component: string,
  context: LintContext,
): ReadonlyMap<string, string> | undefined {
  const fromRegistry = context.componentMeta.get(component)?.assetFields;
  const fallback = KNOWN_FILE_ASSET_FIELDS[component];
  if (!fromRegistry && !fallback) return undefined;
  if (!fromRegistry) return new Map(Object.entries(fallback!));
  if (!fallback) return fromRegistry;
  const merged = new Map<string, string>(Object.entries(fallback));
  for (const [k, v] of fromRegistry) merged.set(k, v);
  return merged;
}

function normalizeAssetRef(rawPath: string): string | null {
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath) || rawPath.includes("\\")) {
    return null;
  }
  const norm = posix.normalize(rawPath).replace(/^\.\//, "");
  if (norm === "" || norm === "." || norm === ".." || norm.startsWith("../")) {
    return null;
  }
  return norm;
}

function checkDocumentReferences(
  docs: ReadonlyMap<string, LintDocumentEntry>,
  context: LintContext,
): LintFinding[] {
  const findings: LintFinding[] = [];

  for (const doc of docs.values()) {
    if (doc.parseError !== undefined) {
      findings.push({
        code: "SCENE_PARSE_ERROR",
        severity: "error",
        message: `${doc.kind} file could not be parsed as JSON: ${doc.parseError}`,
        location: { file: doc.file },
        contract: "Scene and prefab documents must be valid UTF-8 JSON.",
        remediation: `Fix the JSON syntax error in ${doc.file}.`,
      });
      continue;
    }

    const reportedMissingPrefabs = new Set<string>();
    for (const prefabRef of doc.prefabRefs) {
      const targetFile = `${prefabRef.ref}.prefab`;
      if (!context.prefabs.has(targetFile)) {
        reportedMissingPrefabs.add(prefabRef.path);
        findings.push({
          code: "MISSING_PREFAB_REF",
          severity: "error",
          message: `referenced prefab "${prefabRef.ref}" (${targetFile}) does not exist`,
          location: {
            file: doc.file,
            ...(prefabRef.entity !== undefined ? { entity: prefabRef.entity } : {}),
            field: prefabRef.path === "/base" ? "base" : "prefab",
            path: prefabRef.path,
          },
          contract:
            "Every prefab or base reference in a scene or prefab must resolve to an existing .prefab file.",
          remediation: `Create "${targetFile}" or update the reference at ${prefabRef.path} in ${doc.file}.`,
        });
      }
    }

    for (const issue of doc.sceneIssues) {
      if (issue.message.includes("expected a finite number")) continue;
      if (issue.code === "missing-prefab") {
        if (reportedMissingPrefabs.has(issue.path)) continue;
        findings.push({
          code: "MISSING_PREFAB_REF",
          severity: "error",
          message: issue.message,
          location: {
            file: doc.file,
            ...(issue.path.length > 0 ? { path: issue.path } : {}),
          },
          contract:
            "Every prefab or base reference in a scene or prefab must resolve to an existing .prefab file.",
          remediation: `Ensure the referenced prefab exists or update ${issue.path || doc.file}.`,
        });
        continue;
      }

      const code =
        issue.code === "dangling-reference" ||
        issue.code === "dangling-parent" ||
        issue.code === "missing-relation"
          ? "SCENE_DANGLING_REFERENCE"
          : issue.code === "unknown-name"
            ? "SCENE_UNKNOWN_NAME"
            : "SCENE_DOCUMENT_ISSUE";

      findings.push({
        code,
        severity: issue.severity,
        message: issue.message,
        location: {
          file: doc.file,
          ...(issue.path.length > 0 ? { path: issue.path } : {}),
        },
        contract:
          "Scene and prefab documents must satisfy @takten/scene schema, parent, relation, and name-list contracts.",
        remediation: `Inspect ${issue.path || doc.file} and repair the document structure or reference.`,
      });
    }

    for (const entity of doc.entities.values()) {
      for (const [compName, fields] of Object.entries(entity.components)) {
        if (compName === "RenderTarget2D") continue;
        const assetFields = assetFieldsFor(compName, context);
        if (!assetFields || assetFields.size === 0) continue;

        for (const [fieldName, assetKind] of assetFields) {
          const val = fields[fieldName];
          const entries: string[] = [];
          if (typeof val === "string") {
            entries.push(val);
          } else if (Array.isArray(val)) {
            for (const item of val) {
              if (typeof item === "string") entries.push(item);
            }
          } else if (Predicate.isObject(val)) {
            for (const item of Object.values(val)) {
              if (typeof item === "string") entries.push(item);
            }
          }

          for (const rawAsset of entries) {
            if (rawAsset === "") continue;
            const norm = normalizeAssetRef(rawAsset);
            if (norm === null || !context.assets.has(norm)) {
              findings.push({
                code: "MISSING_ASSET_REF",
                severity: "error",
                message: `${compName}.${fieldName} on entity "${entity.id}" references missing ${assetKind} asset "${rawAsset}"`,
                location: {
                  file: doc.file,
                  entity: entity.id,
                  component: compName,
                  field: fieldName,
                },
                contract: `Every non-empty ${assetKind} asset reference must exist inside the project's assets directory.`,
                remediation: `Place "${rawAsset}" inside the project's assets folder or update ${compName}.${fieldName} on "${entity.id}" in ${doc.file}.`,
              });
            }
          }
        }
      }
    }
  }

  return findings;
}

function classifyTableIssue(issue: LintTableIssue): {
  readonly code: string;
  readonly contract: string;
  readonly remediation: string;
} {
  const lower = issue.message.toLowerCase();
  if (lower.includes("foreign key")) {
    return {
      code: "MISSING_TABLE_FOREIGN_KEY",
      contract:
        "Every col.ref foreign key in a CSV table must match an existing primary key in the referenced table.",
      remediation: `Add the referenced row key to the target table or fix column "${issue.column ?? "ref"}" in ${issue.file}.`,
    };
  }
  if (lower.includes("constant")) {
    return {
      code: "MISSING_TABLE_CONSTANT",
      contract:
        "Constants tables must define all declared constant entries with matching key names and units.",
      remediation: `Add or correct the constant entry in ${issue.file} to match defineConstantsTable in your tables schema.`,
    };
  }
  if (lower.includes("asset")) {
    return {
      code: "MISSING_TABLE_ASSET",
      contract:
        "Every col.asset reference in a CSV table must exist under the project's assets folder.",
      remediation: `Add the missing asset file or update column "${issue.column ?? "asset"}" in ${issue.file}.`,
    };
  }
  if (lower.includes("message")) {
    return {
      code: "MISSING_TABLE_MESSAGE",
      contract:
        "Every col.message key and parameter signature in a CSV table must exist in the source i18n catalog.",
      remediation: `Define or update the message key in the source .messages catalog or fix ${issue.file}.`,
    };
  }
  if (issue.message.includes("does not exist")) {
    return {
      code: "MISSING_TABLE_FILE",
      contract:
        "Every table declared in defineDatabase must have a corresponding <tableName>.csv file on disk.",
      remediation: `Create ${issue.file} with the declared header columns.`,
    };
  }
  return {
    code: "TABLE_VALIDATION_ERROR",
    contract:
      "All CSV tables must satisfy their @takten/tables/schema column types, uniqueness, and validation invariants.",
    remediation: `Fix the reported cell or table invariant in ${issue.file}${issue.path ? ` (${issue.path})` : ""}.`,
  };
}

export const sceneRequiredComponentsRule = defineLintRule({
  id: "takten/scene-required-components",
  scope: "scene",
  check: (context) => checkRequiredComponents(context.scenes),
});

export const prefabRequiredComponentsRule = defineLintRule({
  id: "takten/prefab-required-components",
  scope: "prefab",
  check: (context) => checkRequiredComponents(context.prefabs),
});

export const sceneFiniteNumbersRule = defineLintRule({
  id: "takten/scene-finite-numbers",
  scope: "scene",
  check: (context) => checkFiniteNumbers(context.scenes, context),
});

export const prefabFiniteNumbersRule = defineLintRule({
  id: "takten/prefab-finite-numbers",
  scope: "prefab",
  check: (context) => checkFiniteNumbers(context.prefabs, context),
});

export const sceneCameraVisibilityRule = defineLintRule({
  id: "takten/scene-camera-visibility",
  scope: "scene",
  check: (context) => checkCameraLayerVisibility(context),
});

export const sceneReferencesRule = defineLintRule({
  id: "takten/scene-references",
  scope: "scene",
  check: (context) => checkDocumentReferences(context.scenes, context),
});

export const prefabReferencesRule = defineLintRule({
  id: "takten/prefab-references",
  scope: "prefab",
  check: (context) => checkDocumentReferences(context.prefabs, context),
});

export const tablesIntegrityRule = defineLintRule({
  id: "takten/tables-integrity",
  scope: "tables",
  check: (context) => {
    const tables = context.tables;
    if (!tables) return [];
    const findings: LintFinding[] = [];
    if (tables.schemaError !== undefined) {
      findings.push({
        code: "TABLES_SCHEMA_ERROR",
        severity: "error",
        message: tables.schemaError,
        location: { file: tables.schemaFile },
        contract:
          "When takten.json configures tables, tables.schema must export exactly one valid defineDatabase(...).",
        remediation: `Ensure "${tables.schemaFile}" exists and exports a single defineDatabase(...) definition.`,
      });
    }
    for (const issue of tables.issues) {
      const info = classifyTableIssue(issue);
      findings.push({
        code: info.code,
        severity: "error",
        message: issue.message,
        location: {
          file: issue.file,
          table: issue.table,
          ...(issue.path.length > 0 ? { path: issue.path } : {}),
          ...(issue.line !== undefined ? { line: issue.line } : {}),
          ...(issue.columnOffset !== undefined ? { column: issue.columnOffset } : {}),
          ...(issue.row !== undefined ? { row: issue.row } : {}),
          ...(issue.rowId !== undefined ? { rowId: issue.rowId, entity: issue.rowId } : {}),
          ...(issue.column !== undefined ? { columnName: issue.column } : {}),
        },
        contract: info.contract,
        remediation: info.remediation,
      });
    }
    return findings;
  },
});

export const projectIntegrityRule = defineLintRule({
  id: "takten/project-integrity",
  scope: "project",
  check: (context) => {
    const findings: LintFinding[] = [];
    for (const issue of context.projectIssues ?? []) {
      findings.push({
        code: "PROJECT_IO_ERROR",
        severity: "error",
        message: issue.message,
        location: { file: issue.file },
        contract:
          "All project directories, documents, assets, and catalogs must stay within the project root and remain readable.",
        remediation: `Inspect permissions, symbolic links, and file types at "${issue.file}".`,
      });
    }
    if (context.authoringError !== undefined) {
      findings.push({
        code: "PROJECT_AUTHORING_ERROR",
        severity: "error",
        message: context.authoringError,
        location: { file: "src/authoring.ts" },
        contract:
          "When src/authoring.ts exists, it must bundle cleanly and export a ComponentRegistry named `registry`.",
        remediation: "Fix the export or syntax error in src/authoring.ts.",
      });
    }
    if (
      context.rawConfig !== undefined &&
      Object.hasOwn(context.rawConfig, "startScene") &&
      typeof context.project.config.startScene === "string" &&
      !context.scenes.has(context.project.config.startScene)
    ) {
      findings.push({
        code: "MISSING_START_SCENE",
        severity: "error",
        message: `startScene "${context.project.config.startScene}" does not exist`,
        location: {
          file: "takten.json",
          field: "startScene",
          path: "/startScene",
        },
        contract:
          "takten.json startScene must point to an existing .scene file inside the project.",
        remediation: `Create "${context.project.config.startScene}" or update "startScene" in takten.json.`,
      });
    }
    for (const [subName, sub] of Object.entries(context.project.config.subpackages)) {
      for (const [i, scenePath] of sub.scenes.entries()) {
        if (!context.scenes.has(scenePath)) {
          findings.push({
            code: "MISSING_SUBPACKAGE_SCENE",
            severity: "error",
            message: `subpackage "${subName}" references missing scene "${scenePath}"`,
            location: {
              file: "takten.json",
              field: "subpackages",
              path: `/subpackages/${subName}/scenes/${i}`,
            },
            contract: "Every scene listed in takten.json subpackages must exist in the project.",
            remediation: `Create "${scenePath}" or remove it from subpackages.${subName}.scenes in takten.json.`,
          });
        }
      }
    }
    return findings;
  },
});

/** Default built-in AX/DX health rules registered into `LintServiceKey`. */
export const BUILTIN_LINT_RULES: readonly AnyLintRule[] = [
  sceneRequiredComponentsRule,
  prefabRequiredComponentsRule,
  sceneFiniteNumbersRule,
  prefabFiniteNumbersRule,
  sceneCameraVisibilityRule,
  sceneReferencesRule,
  prefabReferencesRule,
  tablesIntegrityRule,
  projectIntegrityRule,
];
