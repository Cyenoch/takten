/**
 * The one way to write a document: sorted keys, two spaces, lists of numbers on one line, a trailing newline.
 * Undefined values are left out.
 */
export function canonicalJson(value: object): string {
  const write = (v: unknown, indent: string): string => {
    if (typeof v !== "object" || v === null) return JSON.stringify(v);
    const inner = `${indent}  `;
    if (Array.isArray(v)) {
      if (v.every((item) => typeof item === "number")) return `[${v.join(", ")}]`;
      return block(
        "[",
        "]",
        indent,
        v.map((item) => inner + write(item, inner)),
      );
    }
    const fields = Object.entries(v)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => `${inner}${JSON.stringify(key)}: ${write(item, inner)}`);
    return block("{", "}", indent, fields);
  };
  return `${write(value, "")}\n`;
}

const block = (open: string, close: string, indent: string, lines: readonly string[]): string =>
  lines.length === 0 ? open + close : `${open}\n${lines.join(",\n")}\n${indent}${close}`;
