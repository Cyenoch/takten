import type { ProjectIdentity, SessionCatalog } from "@takten/session";
import { createVoxel } from "@takten/voxel";
import { Predicate, Schema } from "effect";
import { modelTools, type Args } from "./requests";
import { page, type Row } from "./report";

const example = {
  version: 1,
  size: [12, 10, 6],
  cellSize: 0.05,
  pivot: [6, 0, 3],
  palette: { shell: "#E0AE67", ink: "#182234" },
  order: ["head", "eye.left", "eye.right"],
  parts: {
    head: {
      ops: [
        {
          id: "solid",
          action: "add",
          color: "shell",
          shape: { kind: "box", min: [0, 0, 0], max: [12, 10, 6] },
        },
      ],
    },
    ...Object.fromEntries(
      [
        ["eye.left", [8, 4, 5]],
        ["eye.right", [2, 5, 5]],
      ].map(([part, offset]) => [
        part,
        {
          parent: "head",
          offset,
          ops: [
            {
              id: "pupil",
              action: "paint",
              target: "head",
              color: "ink",
              shape: { kind: "box", min: [0, 0, 0], max: [2, 2, 1] },
            },
          ],
        },
      ]),
    ),
  },
  delivery: { mode: "exact", maxTriangles: 800 },
};

export function modelCapabilities(
  catalog: SessionCatalog,
  registration: "session" | boolean,
  domain: "voxel" | "motion",
) {
  const command = domain + ".edit";
  const missing = [];
  const editable = catalog.commands.some((item) => item.name === command);
  // The running editor's catalog changes atomically with its plugin generation.
  const registered = registration === "session" ? editable : registration;
  if (!registered) missing.push("@takten/media/models");
  if (!editable) missing.push(command);
  return {
    available: {
      inspect: true,
      preview: missing.length === 0,
      ...(domain === "voxel" && { inlinePreview: true }),
      edit: missing.length === 0,
      export: missing.length === 0,
    },
    missing,
  };
}

// Read the action alternatives from this session's command schema, including plugin extensions.
function actionRows(schema: unknown, rows: Row[]) {
  if (!Predicate.isObject(schema)) return;
  if (Predicate.isObject(schema.properties)) {
    const props = schema.properties;
    if (Predicate.isObject(props.kind)) {
      const kinds = Array.isArray(props.kind.enum) ? props.kind.enum : [props.kind.const];
      for (const id of kinds) if (typeof id === "string") rows.push({ id, schema });
      return;
    }
    if (Predicate.isObject(props.changes)) actionRows(props.changes.items, rows);
    for (const id of ["create", "guards", "expectedDependencies", "expectedModelDigest"]) {
      if (props[id] && !rows.some((row) => row.id === id)) rows.push({ id, schema: props[id] });
    }
  }
  for (const key of ["anyOf", "oneOf", "allOf"])
    if (Array.isArray(schema[key])) for (const child of schema[key]) actionRows(child, rows);
}
export function describeModel(
  identity: ProjectIdentity,
  domain: "voxel" | "motion",
  catalog: SessionCatalog,
  registered: "session" | boolean,
  assets: string,
  query: Args<"voxel.inspect" | "motion.inspect">,
) {
  const rows: Row[] = [];
  const command = catalog.commands.find((c) => c.name === domain + ".edit");
  if (command) actionRows(command.input, rows);
  for (const tool of modelTools)
    if (tool.name.startsWith(domain + ".")) {
      const { schema, definitions } = Schema.toJsonSchemaDocument(tool.input, {
        onExcessProperty: "error",
      });
      rows.push({
        id: tool.name,
        description: tool.description,
        schema: { ...schema, $defs: definitions },
      });
    }
  const selected = query.action ? rows.filter((row) => row.id === query.action) : rows;
  if (query.action && !selected.length)
    throw new Error(
      "[INVALID_INPUT] Unknown action " +
        query.action +
        ". Choose " +
        rows.map((row) => row.id).join(", "),
    );
  const { size, cellSize, pivot, delivery } = createVoxel();
  const meta = {
    version: 1,
    ...modelCapabilities(catalog, registered, domain),
    units: {
      distance: "m",
      time: "s",
      rotation: "XYZW quaternion",
      axes: "right-handed, +Y up, +Z front, character left +X",
      bounds: "min inclusive, max exclusive",
    },
    limits: {
      defaultRows: 16,
      maxRows: 100,
      maxBytes: 65536,
      maxViews: 4,
      maxPixels: 1048576,
      maxPngBytes: 4194304,
      sourceBytes: 2097152,
    },
    ...(domain === "voxel"
      ? {
          example: {
            command: {
              name: "voxel.edit",
              input: { file: assets + "/models/head.voxel", create: example },
            },
          },
          defaults: { size, cellSize, pivot, delivery },
        }
      : { example: { model: "models/head.voxel", topic: "joints" } }),
    actions: rows.map((row) => row.id),
  };
  return page(identity, query, selected, meta);
}
