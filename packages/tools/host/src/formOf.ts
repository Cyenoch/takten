import { Predicate, Result, Schema, SchemaAST } from "effect";

export interface NumberRange {
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly exclusiveMin?: number | undefined;
  readonly exclusiveMax?: number | undefined;
  readonly integer?: boolean | undefined;
  readonly step?: number | undefined;
}

export interface LengthRange {
  readonly minLength?: number | undefined;
  readonly maxLength?: number | undefined;
  readonly pattern?: string | undefined;
}

export type EnumOption = string | number | boolean;

export type FormFieldType =
  | ({ readonly kind: "string" } & LengthRange)
  | ({ readonly kind: "number" } & NumberRange)
  | { readonly kind: "boolean" }
  | { readonly kind: "enum"; readonly options: readonly EnumOption[] }
  | ({ readonly kind: "array"; readonly item: FormFieldType } & LengthRange)
  | { readonly kind: "object"; readonly fields: readonly FormField[] }
  | { readonly kind: "record"; readonly value: FormFieldType }
  | { readonly kind: "unknown" };

export interface FormField {
  readonly name: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly required: boolean;
  readonly nullable?: boolean | undefined;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
  readonly type: FormFieldType;
}

export interface FormDescriptor {
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly fields: readonly FormField[];
}

interface RepresentationAnnotation {
  readonly id: string;
  readonly payload?: unknown;
}

function collectChecks(ast: SchemaAST.AST): readonly SchemaAST.Filter<unknown>[] {
  const out: SchemaAST.Filter<unknown>[] = [];
  const visit = (checks: readonly SchemaAST.Check<unknown>[] | undefined): void => {
    if (!checks) return;
    for (const check of checks) {
      if (check._tag === "FilterGroup") visit(check.checks);
      else out.push(check);
    }
  };
  visit(ast.checks);
  return out;
}

function readRepresentation(
  check: SchemaAST.Filter<unknown>,
): RepresentationAnnotation | undefined {
  const rep = check.annotations?.["representation"];
  if (!Predicate.isObject(rep) || !("id" in rep) || !Predicate.isString(rep.id)) return undefined;
  return { id: rep.id, payload: "payload" in rep ? rep.payload : undefined };
}

function tightenMin(current: number | undefined, next: number): number {
  return current === undefined ? next : Math.max(current, next);
}

function tightenMax(current: number | undefined, next: number): number {
  return current === undefined ? next : Math.min(current, next);
}

function extractNumberRange(ast: SchemaAST.AST): NumberRange {
  let min: number | undefined;
  let max: number | undefined;
  let exclusiveMin: number | undefined;
  let exclusiveMax: number | undefined;
  let integer: boolean | undefined;
  let step: number | undefined;

  for (const check of collectChecks(ast)) {
    const rep = readRepresentation(check);
    if (!rep) continue;
    const payload = Predicate.isObject(rep.payload)
      ? (rep.payload as Record<string, unknown>)
      : undefined;
    switch (rep.id) {
      case "effect/schema/isInt":
      case "effect/schema/isInt32":
        integer = true;
        break;
      case "effect/schema/isGreaterThanOrEqualTo":
        if (payload && Predicate.isNumber(payload["minimum"])) {
          min = tightenMin(min, payload["minimum"]);
        }
        break;
      case "effect/schema/isGreaterThan":
        if (payload && Predicate.isNumber(payload["exclusiveMinimum"])) {
          exclusiveMin = tightenMin(exclusiveMin, payload["exclusiveMinimum"]);
        }
        break;
      case "effect/schema/isLessThanOrEqualTo":
        if (payload && Predicate.isNumber(payload["maximum"])) {
          max = tightenMax(max, payload["maximum"]);
        }
        break;
      case "effect/schema/isLessThan":
        if (payload && Predicate.isNumber(payload["exclusiveMaximum"])) {
          exclusiveMax = tightenMax(exclusiveMax, payload["exclusiveMaximum"]);
        }
        break;
      case "effect/schema/isBetween":
        if (payload) {
          if (Predicate.isNumber(payload["minimum"])) {
            if (payload["exclusiveMinimum"] === true) {
              exclusiveMin = tightenMin(exclusiveMin, payload["minimum"]);
            } else {
              min = tightenMin(min, payload["minimum"]);
            }
          }
          if (Predicate.isNumber(payload["maximum"])) {
            if (payload["exclusiveMaximum"] === true) {
              exclusiveMax = tightenMax(exclusiveMax, payload["maximum"]);
            } else {
              max = tightenMax(max, payload["maximum"]);
            }
          }
        }
        break;
      case "effect/schema/isMultipleOf":
        if (payload && Predicate.isNumber(payload["divisor"])) {
          step = payload["divisor"];
        }
        break;
    }
  }

  return {
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(exclusiveMin !== undefined ? { exclusiveMin } : {}),
    ...(exclusiveMax !== undefined ? { exclusiveMax } : {}),
    ...(integer ? { integer: true } : {}),
    ...(step !== undefined ? { step } : {}),
  };
}

function extractLengthRange(ast: SchemaAST.AST): LengthRange {
  let minLength: number | undefined;
  let maxLength: number | undefined;
  let pattern: string | undefined;

  for (const check of collectChecks(ast)) {
    const rep = readRepresentation(check);
    if (!rep) continue;
    const payload = Predicate.isObject(rep.payload)
      ? (rep.payload as Record<string, unknown>)
      : undefined;
    switch (rep.id) {
      case "effect/schema/isMinLength":
        if (payload && Predicate.isNumber(payload["minLength"])) {
          minLength = tightenMin(minLength, payload["minLength"]);
        }
        break;
      case "effect/schema/isMaxLength":
        if (payload && Predicate.isNumber(payload["maxLength"])) {
          maxLength = tightenMax(maxLength, payload["maxLength"]);
        }
        break;
      case "effect/schema/isBetweenLength":
        if (payload) {
          if (Predicate.isNumber(payload["minimum"])) {
            minLength = tightenMin(minLength, payload["minimum"]);
          }
          if (Predicate.isNumber(payload["maximum"])) {
            maxLength = tightenMax(maxLength, payload["maximum"]);
          }
        }
        break;
      case "effect/schema/isPattern":
        if (payload && Predicate.isString(payload["source"])) {
          pattern = payload["source"];
        }
        break;
    }
  }

  return {
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(pattern !== undefined ? { pattern } : {}),
  };
}

function isEnumOption(value: unknown): value is EnumOption {
  return Predicate.isString(value) || Predicate.isNumber(value) || Predicate.isBoolean(value);
}

function resolveMetadata(ast: SchemaAST.AST): {
  readonly title?: string | undefined;
  readonly description?: string | undefined;
} {
  const keyAnnotations = ast.context?.annotations;
  let title =
    (Predicate.isString(keyAnnotations?.["title"]) ? keyAnnotations["title"] : undefined) ??
    SchemaAST.resolveTitle(ast);
  let description =
    (Predicate.isString(keyAnnotations?.["description"])
      ? keyAnnotations["description"]
      : undefined) ?? SchemaAST.resolveDescription(ast);

  // If the field is wrapped in a decoding transformation (e.g. `withDecodingDefaultKey`),
  // also check the underlying AST nodes for title/description annotations.
  if ((title === undefined || description === undefined) && ast.encoding) {
    for (const link of ast.encoding) {
      title ??= SchemaAST.resolveTitle(link.to);
      description ??= SchemaAST.resolveDescription(link.to);
    }
  }
  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

function unwrapNullableAndOptional(ast: SchemaAST.AST): {
  readonly inner: SchemaAST.AST;
  readonly nullable: boolean;
  readonly optionalValue: boolean;
} {
  let current = ast;
  let nullable = false;
  let optionalValue = false;

  if (SchemaAST.isSuspend(current)) {
    current = current.thunk();
  }

  if (SchemaAST.isUnion(current)) {
    const remaining: SchemaAST.AST[] = [];
    for (const member of current.types) {
      if (SchemaAST.isNull(member)) {
        nullable = true;
      } else if (SchemaAST.isUndefined(member)) {
        optionalValue = true;
      } else {
        remaining.push(member);
      }
    }
    if (remaining.length === 1 && remaining[0] !== undefined) {
      current = remaining[0];
    }
  }

  return { inner: current, nullable, optionalValue };
}

function probeFieldDefault(prop: SchemaAST.PropertySignature): {
  readonly required: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
} {
  const single = Schema.make(new SchemaAST.Objects([prop], [])) as Schema.Decoder<
    Record<PropertyKey, unknown>,
    never
  >;
  const decoded = Schema.decodeUnknownResult(single)({});
  if (Result.isFailure(decoded)) {
    return { required: true, hasDefault: false };
  }
  const record = decoded.success;
  if (Object.hasOwn(record, prop.name)) {
    return { required: false, hasDefault: true, defaultValue: record[prop.name] };
  }
  return { required: false, hasDefault: false };
}

function describeType(ast: SchemaAST.AST, seen: Set<SchemaAST.AST>): FormFieldType {
  if (seen.has(ast)) return { kind: "unknown" };
  seen.add(ast);
  try {
    const { inner } = unwrapNullableAndOptional(ast);
    switch (inner._tag) {
      case "String":
        return { kind: "string", ...extractLengthRange(inner) };
      case "Number":
        return { kind: "number", ...extractNumberRange(inner) };
      case "Boolean":
        return { kind: "boolean" };
      case "Literal":
        return isEnumOption(inner.literal)
          ? { kind: "enum", options: [inner.literal] }
          : { kind: "unknown" };
      case "Enum":
        return {
          kind: "enum",
          options: inner.enums.map(([, value]) => value).filter(isEnumOption),
        };
      case "Union": {
        const options: EnumOption[] = [];
        for (const member of inner.types) {
          if (SchemaAST.isNull(member) || SchemaAST.isUndefined(member)) continue;
          if (SchemaAST.isLiteral(member) && isEnumOption(member.literal)) {
            options.push(member.literal);
          } else {
            return { kind: "unknown" };
          }
        }
        return options.length > 0 ? { kind: "enum", options } : { kind: "unknown" };
      }
      case "Arrays": {
        const itemAst = inner.rest[0] ?? inner.elements[0];
        const item: FormFieldType =
          itemAst !== undefined ? describeType(itemAst, seen) : { kind: "unknown" };
        return { kind: "array", item, ...extractLengthRange(inner) };
      }
      case "Objects": {
        if (inner.propertySignatures.length > 0) {
          return {
            kind: "object",
            fields: inner.propertySignatures.map((prop) => describeProperty(prop, seen)),
          };
        }
        const indexSig = inner.indexSignatures[0];
        if (indexSig !== undefined) {
          return { kind: "record", value: describeType(indexSig.type, seen) };
        }
        return { kind: "object", fields: [] };
      }
      case "Suspend":
        return describeType(inner.thunk(), seen);
      default:
        return { kind: "unknown" };
    }
  } finally {
    seen.delete(ast);
  }
}

function describeProperty(prop: SchemaAST.PropertySignature, seen: Set<SchemaAST.AST>): FormField {
  const { inner, nullable } = unwrapNullableAndOptional(prop.type);
  const meta = resolveMetadata(prop.type);
  const innerMeta = inner !== prop.type ? resolveMetadata(inner) : {};
  const title = meta.title ?? innerMeta.title;
  const description = meta.description ?? innerMeta.description;
  const { required, hasDefault, defaultValue } = probeFieldDefault(prop);

  return {
    name: String(prop.name),
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    required,
    ...(nullable ? { nullable: true } : {}),
    hasDefault,
    ...(hasDefault ? { defaultValue } : {}),
    type: describeType(inner, seen),
  };
}

/**
 * Extracts a structured form descriptor (titles, descriptions, numeric/length ranges,
 * literal-union dropdown options, defaults, and required flags) from an Effect Schema AST.
 * Shared between editor config forms and CLI help output.
 */
export function formOf(schema: Schema.Top): FormDescriptor {
  const ast = SchemaAST.isSuspend(schema.ast) ? schema.ast.thunk() : schema.ast;
  const meta = resolveMetadata(ast);
  if (!SchemaAST.isObjects(ast)) {
    return {
      ...meta,
      fields: [],
    };
  }
  const seen = new Set<SchemaAST.AST>();
  return {
    ...meta,
    fields: ast.propertySignatures.map((prop) => describeProperty(prop, seen)),
  };
}
