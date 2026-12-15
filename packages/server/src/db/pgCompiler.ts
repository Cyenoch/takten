import { Statement } from "effect/sql";

const escapePg = Statement.defaultEscape('"');

export function makeCompilerPg(transform?: (str: string) => string): Statement.Compiler {
  return Statement.makeCompiler({
    dialect: "pg",
    placeholder(index) {
      return `$${index}`;
    },
    onIdentifier: transform
      ? (value, withoutTransform) =>
          withoutTransform ? escapePg(value) : escapePg(transform(value))
      : escapePg,
    onRecordUpdate(placeholders, valueAlias, valueColumns, values, returning) {
      return [
        `(values ${placeholders}) AS ${valueAlias}${valueColumns}${returning ? ` RETURNING ${returning[0]}` : ""}`,
        returning ? values.flat().concat(returning[1]) : values.flat(),
      ];
    },
    onCustom(type, placeholder) {
      switch (type.kind) {
        case "json": {
          return [`${placeholder(type.i0)}::jsonb`, [JSON.stringify(type.i0)]];
        }
        case "array": {
          return [placeholder(type.i0), [type.i0]];
        }
        default: {
          return [placeholder(type.i0), [type.i0]];
        }
      }
    },
  });
}
