import {
  fieldWriteError,
  sortedKeys,
  type ComponentRegistry,
  type ComponentType,
  type FieldCondition,
  type FieldLabel,
  type FieldType,
  type ScalarFieldType,
  type Title,
} from "@takten/scene";
import { Schema as EffectSchema } from "effect";

import type { Command } from "../command";
import type { ComponentText } from "./describe";
import { commandExamples, sampleFiles } from "./examples";

export interface DocsInput {
  readonly title: string;
  readonly projectGuide?: string;
  readonly registry: ComponentRegistry;
  /** The components of one package or of the project, under a heading of their own in the index. */
  readonly groups: readonly { readonly title: string; readonly components: readonly string[] }[];
  readonly commands: readonly Command[];
  readonly descriptions: ReadonlyMap<string, ComponentText>;
}

/** Beyond it lie the limits of 32-bit numbers, which say nothing about the field. */
const LARGE = 0x7fffffff;
const SAMPLE = "commands/sample-project.md";

const oneLine = (text: string): string => text.replaceAll(/\s+/g, " ").trim();
/** A period in "e.g. layer" does not end one. */
const firstSentence = (text: string): string =>
  /^.*?\.(?=\s+[^a-z\s]|$)/.exec(oneLine(text))?.[0] ?? oneLine(text);
const code = (value: unknown): string => `\`${JSON.stringify(value)}\``;
const oneOf = (values: readonly unknown[]): string => `one of ${values.map(code).join(", ")}`;
/** Lists of plain values stay on one line, as the formatter of the repository writes them. */
const json = (value: unknown): string => {
  const text = JSON.stringify(value, null, 2).replaceAll(
    /\[\s+([^[\]{}]*?)\s+\]/g,
    (_, items: string) => `[${items.replaceAll(/,\s+/g, ", ")}]`,
  );
  return `\`\`\`json\n${text}\n\`\`\``;
};
const page = (...parts: readonly string[]): string =>
  `${parts.filter((p) => p !== "").join("\n\n")}\n`;

function range({ min, max }: { readonly min: number; readonly max: number }): string {
  const low = min > -LARGE;
  const high = max < LARGE;
  if (low && high) return ` from ${min} to ${max}`;
  if (low) return ` of at least ${min}`;
  return high ? ` of at most ${max}` : "";
}

/** Only a title that says more than the key. */
function titleText(name: string, title: Title | undefined): string {
  const plain = (text: string) => text.replaceAll(/[ -]/g, "").toLowerCase();
  return title === undefined || plain(title.en) === plain(name) ? "" : ` (${title.en})`;
}

function valueText(type: ScalarFieldType, titles: FieldLabel["enumTitles"]): string {
  switch (type.kind) {
    case "boolean":
      return "true or false";
    case "enum":
      if (type.names !== undefined) return `name from the project's \`${type.names}\` list`;
      // An empty project catalog has only the clear selection in the engine reference.
      if (type.default === "" && Object.keys(type.values).length === 1) return "string";
      return `one of ${sortedKeys(type.values)
        .map((value) => code(value) + titleText(value, titles.get(value)))
        .join(", ")}`;
    case "flags":
      return `names from the project's \`${type.names}\` list, separated by spaces`;
    case "color":
      return `color as "${type.alpha ? "#rrggbbaa" : "#rrggbb"}"`;
    case "asset":
      return type.asset === "string" ? "text" : `path of a ${type.asset}, or "" for none`;
    case "entity":
      return "id of an entity, or null";
    default:
      return `${type.angle ? "angle in radians" : type.kind}${range(type)}`;
  }
}

/** The names of a list are the project's, and their order can change, so a default is the place in the list. */
function defaultText(type: FieldType): string {
  if (type.kind === "list") return "empty";
  if (type.kind === "enum" && type.names !== undefined) {
    return `the one with index ${type.values[type.default]}`;
  }
  if (type.kind === "flags") {
    const names = type.default === "" ? [] : type.default.split(" ");
    if (names.length === 0) return "none";
    if (names.length === Object.keys(type.values).length) return "all";
    return `index ${names.map((name) => type.values[name]).join(", ")}`;
  }
  return code(type.default);
}

function conditionText({ field, values }: FieldCondition): string {
  return `Only has an effect if \`${field}\` is ${values.map(code).join(" or ")}.`;
}

function fieldText(
  component: ComponentType,
  name: string,
  type: FieldType,
  label: FieldLabel,
  description: string,
): string {
  const value =
    type.kind === "list"
      ? `object with up to ${type.capacity} items in the order of their keys, each: ${valueText(type.item, label.enumTitles)}`
      : valueText(type, label.enumTitles);
  const { title, unit, role, hidden, countOf, onlyFor } = label;
  const stepOnly = role === "state" && fieldWriteError(component, name, "step") === null;
  const detail = label.description ?? description;
  return [
    `- \`${name}\`${titleText(name, title)}: ${value}${unit === null ? "" : ` in ${unit.en}`}.`,
    `Default: ${defaultText(type)}.`,
    ...(countOf
      ? [
          `Derived from \`${countOf.field}\`, one per ${countOf.size} items. Edit the list to change it.`,
        ]
      : []),
    ...(role === "derived" && !countOf ? ["Derived value. Read only."] : []),
    ...(hidden ? ["Hidden in the ordinary Inspector."] : []),
    ...(onlyFor ? [conditionText(onlyFor)] : []),
    ...(role === "state"
      ? [
          stepOnly
            ? "System state. Only a debug step override is allowed."
            : "System state. Read only.",
        ]
      : []),
    ...(role === "authored" && fieldWriteError(component, name, "step")
      ? ["Edit in the source document."]
      : []),
    ...(detail ? [oneLine(detail)] : []),
  ].join(" ");
}

/** A preset shows how the component is used; the registry has checked its values. */
function componentExample(registry: ComponentRegistry, name: string): string {
  for (const { id, title, components, children } of registry.presets()) {
    const used = [components, ...Object.values(children)].find((c) => Object.hasOwn(c, name));
    if (used) return `From the preset ${title.en} (\`${id}\`):\n\n${json(used)}`;
  }
  const type = registry.get(name);
  if (type?.relation) return json({ [name]: { target: "door" } });
  const needed = (type?.needs ?? []).map((need, index) => [
    need,
    { target: index === 0 ? "door" : `body${index + 1}` },
  ]);
  return `With the defaults:\n\n${json({ [name]: {}, ...Object.fromEntries(needed) })}`;
}

function needsText({ relation, needs }: ComponentType): string {
  if (relation) return relation.optional ? "The target may be left out." : "It needs a target.";
  if (needs.length === 0) return "";
  const links = needs.map((name) => `[${name}](${name}.md)`).join(" and ");
  return `An entity with it also needs ${links}.`;
}

/** Fields without a group first, then the groups in the order of their first field. */
function fieldList(type: ComponentType, input: DocsInput): string {
  const text = input.descriptions.get(type.name);
  const groups = new Map<string | null, string[]>([[null, []]]);
  for (const [name, field] of type.fields) {
    const label = type.labels.get(name) as FieldLabel;
    const { group } = label;
    const lines = groups.get(group) ?? [];
    groups.set(group, lines);
    lines.push(fieldText(type, name, field, label, text?.fields.get(name) ?? ""));
  }
  return [...groups]
    .filter(([, lines]) => lines.length > 0)
    .map(([group, lines]) => {
      const list = lines.join("\n");
      return group === null ? list : `### ${input.registry.groupTitle(group).en}\n\n${list}`;
    })
    .join("\n\n");
}

/** Of a component, or the relation that stands like one in documents. */
function componentPage(type: ComponentType, input: DocsInput, group: string): string {
  const text = input.descriptions.get(type.name);
  return page(
    `# ${type.name}`,
    `${type.relation ? "Relation" : "Component"} of ${group}.`,
    text?.text ?? "",
    needsText(type),
    "## Fields",
    type.fields.size > 0 ? fieldList(type, input) : "None.",
    "## Example",
    componentExample(input.registry, type.name),
  );
}

interface Schema {
  readonly $ref?: string;
  readonly type?: string;
  readonly description?: string;
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly default?: unknown;
  readonly examples?: readonly unknown[];
  readonly anyOf?: readonly Schema[];
  readonly oneOf?: readonly Schema[];
  readonly items?: Schema;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: Schema | boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
}

function schemaText(
  schema: Schema,
  defs: Readonly<Record<string, Schema>>,
  seen: ReadonlySet<string> = new Set(),
): string {
  if (schema.$ref?.startsWith("#/$defs/")) {
    const key = schema.$ref.slice("#/$defs/".length);
    const target = defs[key];
    if (!target || seen.has(key)) return "any JSON value";
    return schemaText(target, defs, new Set([...seen, key]));
  }
  if (schema.const !== undefined) return code(schema.const);
  if (schema.enum) return schema.enum.length === 1 ? code(schema.enum[0]) : oneOf(schema.enum);
  if (schema.anyOf) return schema.anyOf.map((s) => schemaText(s, defs, seen)).join(" or ");
  if (schema.oneOf) return schema.oneOf.map((s) => schemaText(s, defs, seen)).join(" or ");
  if (schema.type === "array") {
    const { items = {}, minItems = 0, maxItems = Infinity } = schema;
    const least = minItems > 0 ? `, at least ${minItems}` : "";
    const most = maxItems < Infinity ? `, at most ${maxItems}` : "";
    return `list of ${schemaText(items, defs, seen)}${least}${most}`;
  }
  if (schema.type === "object") {
    const { properties, required = [], additionalProperties: values } = schema;
    if (!properties) {
      if (values === false) return "object";
      return typeof values === "object"
        ? `object of ${schemaText(values, defs, seen)}`
        : "object of any JSON value";
    }
    const inner = Object.entries(properties).map(
      ([name, value]) =>
        `${name}${required.includes(name) ? "" : "?"}: ${schemaText(value, defs, seen)}`,
    );
    return `{ ${inner.join(", ")} }`;
  }
  if (schema.type === "number" || schema.type === "integer") {
    const { minimum: min = -Infinity, maximum: max = Infinity } = schema;
    return schema.type + range({ min, max });
  }
  return schema.type ?? "any JSON value";
}

function commandPage({ name, description, input }: Command): string {
  const doc = EffectSchema.toJsonSchemaDocument(input, { onExcessProperty: "error" });
  const defs = doc.definitions as Readonly<Record<string, Schema>>;
  const root = doc.schema as Schema;
  const schema = root.$ref?.startsWith("#/$defs/")
    ? (defs[root.$ref.slice("#/$defs/".length)] ?? root)
    : root;
  const example = commandExamples[name] ?? schema.examples?.[0];
  const fields = Object.entries(schema.properties ?? {}).map(([field, value]) => {
    const optional = schema.required?.includes(field) ? "" : " (optional)";
    const preset = value.default === undefined ? "" : ` Default: ${code(value.default)}.`;
    const text = value.description ? ` ${oneLine(value.description)}.` : "";
    const alternatives = value.items?.anyOf;
    if (
      alternatives?.length &&
      alternatives.every((item) => item.properties?.kind?.enum?.length === 1)
    ) {
      const list = schemaText({ ...value, items: { type: "operations" } }, defs);
      return [
        `- \`${field}\`${optional}: ${list}.${preset}${text}`,
        ...alternatives.map((item) => "  - " + schemaText(item, defs)),
      ].join("\n");
    }
    return `- \`${field}\`${optional}: ${schemaText(value, defs)}.${preset}${text}`;
  });
  return page(
    `# ${name}`,
    description,
    "## Input",
    schema.properties ? fields.join("\n") : schemaText(schema, defs),
    ...(example === undefined
      ? []
      : [
          "## Example",
          ...(commandExamples[name] ? ["On the [sample project](sample-project.md):"] : []),
          json({ name, input: example }),
        ]),
  );
}

/** Every page by path, and `llms.txt`, which lists them. The same input always gives the same text. */
export function renderDocs(input: DocsInput): ReadonlyMap<string, string> {
  const { title, registry, groups, commands, descriptions } = input;
  const pages = new Map<string, string>();
  const link = (name: string, path: string, text: string) =>
    `- [${name}](${path})${text && `: ${firstSentence(text)}`}`;

  const commandLinks = [link("Sample project", SAMPLE, "The files the examples work on.")];
  pages.set(
    SAMPLE,
    page(
      "# Sample project",
      "The files the examples work on.",
      ...Object.entries(sampleFiles).flatMap(([file, raw]) => [`\`${file}\`:`, json(raw)]),
    ),
  );
  for (const command of commands) {
    const path = `commands/${command.name}.md`;
    pages.set(path, commandPage(command));
    commandLinks.push(link(command.name, path, command.description));
  }
  const sections = groups
    .filter(({ components }) => components.length > 0)
    .map((group) => {
      const links = group.components.map((name) => {
        const type = registry.get(name);
        if (!type) throw new Error(`[docs] ${group.title}: "${name}" is not registered`);
        const path = `components/${name}.md`;
        pages.set(path, componentPage(type, input, group.title));
        return link(name, path, descriptions.get(name)?.text ?? "");
      });
      return `## Components of ${group.title}\n\n${links.join("\n")}`;
    });
  pages.set(
    "llms.txt",
    page(
      `# ${title}`,
      "> Components are what scenes and prefabs consist of. Commands are the only way to change those files. Do not read generated `.takten/scene.schema.json` or `.takten/documents.ts` directly (they are large files for editor completion and TypeScript checking); use this `llms.txt` index and the MCP tools (`components`, `list`, `read`, `edit`) instead.",
      input.projectGuide ??
        "For project-specific sources, commands and launch targets, run `takten docs` in the game project and open `.takten/docs/llms.txt`. For HUDs, menus and touch controls, use Takten TSX on the canvas. See `.takten/docs/game-ui.md` or call MCP `ui.guide`.",
      `## Commands\n\n${commandLinks.join("\n")}`,
      ...sections,
    ),
  );
  return pages;
}
