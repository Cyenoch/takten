import { Schema } from "effect";
import { Flag } from "effect/cli";

const params = Schema.optionalKey(Schema.Json);
const selection = Schema.Union([
  Schema.NonEmptyString,
  Schema.Struct({ id: Schema.NonEmptyString, params }),
  Schema.Struct({ modeFor: Schema.NonEmptyString, params }),
]).annotate({
  description:
    "A layout path, { id, params? } for a definition, or { modeFor, params? } for the unique mode of a layout. Omit for project startup.",
});

export const sceneInput = Schema.optionalKey(selection);
export const sceneHelp =
  'Layout path or JSON such as {"id":"battle","params":{"difficulty":2}} or {"modeFor":"rooms/hall.scene"}';
export const parseScene = (value: string) =>
  Schema.decodeUnknownSync(selection)(
    value.trimStart().startsWith("{") ? JSON.parse(value) : value,
    {
      onExcessProperty: "error",
    },
  );
export const invalidScene = (error: unknown) => `Invalid scene selection: ${String(error)}`;
export const sceneFlag = Flag.String("scene").pipe(
  Flag.withDescription(sceneHelp),
  Flag.mapTryCatch(parseScene, invalidScene),
  Flag.optional,
);
