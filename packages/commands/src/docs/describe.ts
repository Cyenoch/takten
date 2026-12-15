import { API } from "typescript/async";

/** What the doc comments in the code say. */
export interface ComponentText {
  /** Where it is defined. */
  readonly file: string;
  readonly text: string;
  readonly fields: ReadonlyMap<string, string>;
}

const DEFINITION =
  /\bconst (\w+)(?:\s*:[^=;]+)?\s*=\s*define(?:Component|Tag|Relation)\(\s*"(\w+)"/g;

/**
 * The doc comments of every component and relation defined in `files`, by component name. `tsconfig` is a project that
 * includes the files. Fields spread in from a shared object have the comments of that object.
 */
export async function describeComponents(
  tsconfig: string,
  files: readonly string[],
): Promise<ReadonlyMap<string, ComponentText>> {
  const found = new Map<string, ComponentText>();
  const api = new API({});
  try {
    const snapshot = await api.createSnapshot({ openProjects: [tsconfig] });
    const checker = snapshot.getConfiguredProject(tsconfig)?.checker;
    if (!checker) throw new Error(`[docs] ${tsconfig} is not a TypeScript project`);
    for (const file of files) {
      for (const match of (await Bun.file(file).text()).matchAll(DEFINITION)) {
        const [whole, variable, name] = match as unknown as [string, string, string];
        const at = match.index + whole.indexOf(variable);
        const symbol = await checker.getSymbolAtPosition(file, at);
        const type = symbol && (await checker.getTypeOfSymbol(symbol));
        if (!type) throw new Error(`[docs] ${file}: ${tsconfig} does not include this file`);
        const schema = await checker.getPropertyOfType(type, "schema");
        const fields = new Map<string, string>();
        const schemaType = schema && (await checker.getTypeOfSymbol(schema));
        for (const field of schemaType ? await checker.getPropertiesOfType(schemaType) : []) {
          fields.set(field.name, await checker.getDocumentationCommentOfSymbol(field));
        }
        found.set(name, {
          file,
          text: await checker.getDocumentationCommentOfSymbol(symbol),
          fields,
        });
      }
    }
  } finally {
    await api.close();
  }
  return found;
}
