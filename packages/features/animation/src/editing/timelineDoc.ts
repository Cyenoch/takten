import {
  DocumentError,
  animationWriteError,
  encodeScalarValue,
  isObject,
  jsonPointer,
  normalizeField,
  sortedKeys,
  stringifyCanonical,
  type ComponentRegistry,
  type DocumentIssue,
  type JsonValue,
  type ResolveAsset,
  type ScalarFieldType,
} from "@takten/scene";
import { easeNames } from "@takten/tween";
import { Result, Schema, SchemaIssue } from "effect";

import {
  TIMELINE_SUFFIX,
  TIMELINE_VERSION,
  compileTimeline,
  type CompiledTimeline,
  type TimelineCueDoc,
  type TimelineDoc,
  type TimelineEase,
  type TimelineJsonValue,
  type TimelineKeyHandle,
  type TimelineKeyframeDoc,
  type TimelineMarkerDoc,
  type TimelineScalar,
  type TimelineSubClipDoc,
  type TimelineTargetRef,
  type TimelineTrackDoc,
  type TimelineValueKind,
} from "../timeline";

export { TIMELINE_SUFFIX, TIMELINE_VERSION };

export const TIMELINE_EASES = [...easeNames, "step", "smooth", "bezier"] as const;
export const TIMELINE_LOOP_MODES = ["none", "loop"] as const;
export const TIMELINE_VALUE_KINDS = [
  "number",
  "integer",
  "color",
  "colorAlpha",
  "discrete",
] as const;

const HEX_COLOR_RE = /^#(?:[\da-f]{6}|[\da-f]{8})$/i;
const COMPONENT_FIELD_RE = /^([^:.]+)\.([^:.]+)$/;

const isNonEmptyString = (s: string): boolean => s.trim() !== "";

const isValidTimestampKey = (s: string): boolean => {
  if (s === "" || s.trim() !== s) return false;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0;
};

function isJsonValue(value: unknown): value is JsonValue {
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (isObject(value)) return Object.values(value).every(isJsonValue);
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

const NonEmptyStringSchema = Schema.String.check(
  Schema.makeFilter(isNonEmptyString, { message: "expected a non-empty string" }),
);
const NonNegativeFiniteSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveFiniteSchema = Schema.Finite.check(Schema.isGreaterThan(0));
const JsonValueSchema = Schema.Unknown.check(
  Schema.makeFilter(isJsonValue, { message: "expected valid JSON value without NaN/Infinity" }),
);

export const TimelineEaseSchema = Schema.Literals(TIMELINE_EASES);
export const TimelineLoopModeSchema = Schema.Literals(TIMELINE_LOOP_MODES);
export const TimelineValueKindSchema = Schema.Literals(TIMELINE_VALUE_KINDS);

export const TimelineTargetRefSchema = Schema.Struct({
  kind: NonEmptyStringSchema,
  id: NonEmptyStringSchema,
  property: NonEmptyStringSchema,
});

export const TimelineKeyHandleInSchema = Schema.Struct({
  time: Schema.Finite.check(Schema.isLessThanOrEqualTo(0)),
  value: Schema.Finite,
});

export const TimelineKeyHandleOutSchema = Schema.Struct({
  time: NonNegativeFiniteSchema,
  value: Schema.Finite,
});

export const TimelineScalarSchema = Schema.Union([Schema.Finite, Schema.Boolean, Schema.String]);

export const TimelineKeyframeObjectSchema = Schema.Struct({
  value: TimelineScalarSchema,
  ease: Schema.optionalKey(TimelineEaseSchema),
  in: Schema.optionalKey(TimelineKeyHandleInSchema),
  out: Schema.optionalKey(TimelineKeyHandleOutSchema),
});

function timestampRecord<V extends Schema.Top>(valueSchema: V) {
  return Schema.Record(Schema.String, valueSchema).check(
    Schema.makeFilter((record) => {
      const keys = sortedKeys(record);
      if (keys.length === 0) {
        return [{ path: [], issue: "track must have at least one keyframe" }];
      }
      const seen = new Map<number, string>();
      const issues: Schema.FilterIssue[] = [];
      for (const ts of keys) {
        if (!isValidTimestampKey(ts)) {
          issues.push({
            path: [ts],
            issue: `expected a non-negative finite timestamp key, got ${JSON.stringify(ts)}`,
          });
          continue;
        }
        const time = Number(ts);
        const existing = seen.get(time);
        if (existing !== undefined) {
          issues.push({
            path: [ts],
            issue: `duplicate timestamp ${time} (already written as "${existing}")`,
          });
        } else {
          seen.set(time, ts);
        }
      }
      return issues;
    }),
  );
}

function validateDiscreteFields(
  track: {
    readonly ease?: TimelineEase;
    readonly shortest?: true;
    readonly keys: Readonly<Record<string, TimelineScalar | TimelineKeyframeDoc>>;
  },
  issues: Schema.FilterIssue[],
): void {
  if (track.ease !== undefined && track.ease !== "step") {
    issues.push({ path: ["ease"], issue: `discrete track cannot use "${track.ease}" ease` });
  }
  if (track.shortest !== undefined) {
    issues.push({ path: ["shortest"], issue: "discrete track cannot use shortest" });
  }
  for (const ts of sortedKeys(track.keys)) {
    const kf = track.keys[ts];
    if (!isObject(kf)) continue;
    const kfEase = kf["ease"];
    if (kfEase !== undefined && kfEase !== "step") {
      issues.push({
        path: ["keys", ts, "ease"],
        issue: `discrete track cannot use "${String(kfEase)}" ease`,
      });
    }
    if (Object.hasOwn(kf, "in")) {
      issues.push({ path: ["keys", ts, "in"], issue: "discrete track cannot use bezier handles" });
    }
    if (Object.hasOwn(kf, "out")) {
      issues.push({ path: ["keys", ts, "out"], issue: "discrete track cannot use bezier handles" });
    }
  }
}

function analyzeTrackKeys(keys: Readonly<Record<string, TimelineScalar | TimelineKeyframeDoc>>): {
  readonly firstKind: "number" | "boolean" | "string" | undefined;
  readonly allHexStrings: boolean;
  readonly anyAlphaHex: boolean;
  readonly mismatches: readonly { readonly path: readonly string[]; readonly issue: string }[];
} {
  let firstKind: "number" | "boolean" | "string" | undefined;
  let allHexStrings = true;
  let anyAlphaHex = false;
  const mismatches: { readonly path: readonly string[]; readonly issue: string }[] = [];

  for (const ts of sortedKeys(keys)) {
    const raw = keys[ts];
    const isObj = isObject(raw);
    const val = isObj ? raw["value"] : raw;
    const kind = typeof val as "number" | "boolean" | "string";
    if (firstKind === undefined) {
      firstKind = kind;
    } else if (kind !== firstKind) {
      mismatches.push({
        path: isObj ? ["keys", ts, "value"] : ["keys", ts],
        issue: `expected ${firstKind} keyframe value to match track, got ${kind}`,
      });
    }
    if (kind !== "string" || !HEX_COLOR_RE.test(val as string)) {
      allHexStrings = false;
    } else if ((val as string).length === 9) {
      anyAlphaHex = true;
    }
  }

  return { firstKind, allHexStrings, anyAlphaHex, mismatches };
}

function inferTrackValueKind(track: {
  readonly valueType?: TimelineValueKind;
  readonly keys: Readonly<Record<string, TimelineScalar | TimelineKeyframeDoc>>;
}): TimelineValueKind {
  if (track.valueType) return track.valueType;
  const { firstKind, allHexStrings, anyAlphaHex } = analyzeTrackKeys(track.keys);
  if (firstKind === "number") return "number";
  if (allHexStrings && firstKind === "string") return anyAlphaHex ? "colorAlpha" : "color";
  return "discrete";
}

function validateTrackValues(track: {
  readonly target: TimelineTargetRef;
  readonly valueType?: TimelineValueKind;
  readonly ease?: TimelineEase;
  readonly shortest?: true;
  readonly keys: Readonly<Record<string, TimelineScalar | TimelineKeyframeDoc>>;
}): Schema.FilterIssue[] {
  const issues: Schema.FilterIssue[] = [];
  const declared = track.valueType;

  if (declared === "discrete") {
    validateDiscreteFields(track, issues);
    return issues;
  }

  if (declared === "number" || declared === "integer") {
    for (const ts of sortedKeys(track.keys)) {
      const raw = track.keys[ts];
      const isObj = isObject(raw);
      const val = isObj ? raw["value"] : raw;
      if (typeof val !== "number") {
        issues.push({
          path: isObj ? ["keys", ts, "value"] : ["keys", ts],
          issue: `expected a finite number, got ${typeof val}`,
        });
      }
    }
    return issues;
  }

  if (declared === "color" || declared === "colorAlpha") {
    if (track.shortest !== undefined) {
      issues.push({ path: ["shortest"], issue: "color track cannot use shortest" });
    }
    const allowAlpha = declared === "colorAlpha";
    for (const ts of sortedKeys(track.keys)) {
      const raw = track.keys[ts];
      const isObj = isObject(raw);
      const val = isObj ? raw["value"] : raw;
      const path = isObj ? ["keys", ts, "value"] : ["keys", ts];
      if (typeof val !== "string" || !HEX_COLOR_RE.test(val)) {
        issues.push({
          path,
          issue: 'expected a hex color string "#rrggbb" or "#rrggbbaa"',
        });
        continue;
      }
      if (!allowAlpha && val.length === 9) {
        issues.push({
          path,
          issue: 'expected "#rrggbb" without alpha (or set valueType: "colorAlpha")',
        });
      }
    }
    return issues;
  }

  const analysis = analyzeTrackKeys(track.keys);
  for (const mismatch of analysis.mismatches) {
    issues.push(mismatch);
  }
  const inferred = inferTrackValueKind(track);
  if (inferred === "color" || inferred === "colorAlpha") {
    if (track.shortest !== undefined) {
      issues.push({ path: ["shortest"], issue: "color track cannot use shortest" });
    }
  } else if (inferred === "discrete") {
    validateDiscreteFields(track, issues);
  }
  return issues;
}

const KeyframeUnionSchema = Schema.Union([TimelineScalarSchema, TimelineKeyframeObjectSchema]);

export const TimelineTrackSchema = Schema.Struct({
  target: TimelineTargetRefSchema,
  valueType: Schema.optionalKey(TimelineValueKindSchema),
  ease: Schema.optionalKey(TimelineEaseSchema),
  shortest: Schema.optionalKey(Schema.Literal(true)),
  keys: timestampRecord(KeyframeUnionSchema),
}).check(Schema.makeFilter(validateTrackValues));

export const TimelineMarkerSchema = Schema.Struct({
  time: NonNegativeFiniteSchema,
  name: NonEmptyStringSchema,
  payload: Schema.optionalKey(JsonValueSchema),
});

export const TimelineCueSchema = Schema.Struct({
  time: NonNegativeFiniteSchema,
  target: TimelineTargetRefSchema,
  payload: Schema.optionalKey(JsonValueSchema),
});

export const TimelineSubClipSchema = Schema.Struct({
  id: Schema.optionalKey(NonEmptyStringSchema),
  target: TimelineTargetRefSchema,
  clip: NonEmptyStringSchema,
  start: NonNegativeFiniteSchema,
  duration: Schema.optionalKey(NonNegativeFiniteSchema),
  clipIn: Schema.optionalKey(NonNegativeFiniteSchema),
  speed: Schema.optionalKey(PositiveFiniteSchema),
  loop: Schema.optionalKey(TimelineLoopModeSchema),
});

export const TimelineDocSchema: Schema.Codec<TimelineDoc> = Schema.Struct({
  formatVersion: Schema.optionalKey(Schema.Literal(TIMELINE_VERSION)),
  duration: Schema.optionalKey(NonNegativeFiniteSchema),
  loop: Schema.optionalKey(TimelineLoopModeSchema),
  tracks: Schema.optionalKey(Schema.Array(TimelineTrackSchema)),
  markers: Schema.optionalKey(Schema.Array(TimelineMarkerSchema)),
  cues: Schema.optionalKey(Schema.Array(TimelineCueSchema)),
  subclips: Schema.optionalKey(Schema.Array(TimelineSubClipSchema)),
}) as unknown as Schema.Codec<TimelineDoc>;

function schemaIssuesToDocumentIssues(file: string, issue: SchemaIssue.Issue): DocumentIssue[] {
  const { issues } = SchemaIssue.makeFormatterStandardSchemaV1()(issue);
  return issues.map((item) => {
    const segments = (item.path ?? []).map((seg) =>
      String(typeof seg === "object" && seg !== null && "key" in seg ? seg.key : seg),
    );
    return {
      file,
      path: jsonPointer(segments),
      message: item.message,
    };
  });
}

function canonicalKeyTime(time: number): string {
  return String(Object.is(time, -0) ? 0 : time);
}

function normalizeTrackKeys(
  rawKeys: Readonly<Record<string, TimelineScalar | TimelineKeyframeDoc>>,
  trackEase: TimelineEase,
  discrete: boolean,
): Record<string, TimelineScalar | TimelineKeyframeDoc> {
  const sorted = sortedKeys(rawKeys)
    .map((ts) => ({ ts, time: Number(ts), raw: rawKeys[ts]! }))
    .sort((a, b) => a.time - b.time);

  const out: Record<string, TimelineScalar | TimelineKeyframeDoc> = {};
  for (const { time, raw } of sorted) {
    const isObj = isObject(raw);
    const val = (isObj ? (raw as TimelineKeyframeDoc).value : raw) as TimelineScalar;
    const normalizedVal = typeof val === "number" && Object.is(val, -0) ? 0 : val;
    if (!isObj || discrete) {
      out[canonicalKeyTime(time)] = normalizedVal;
      continue;
    }
    const keyEase = raw["ease"] as TimelineEase | undefined;
    const handleIn = raw["in"] as TimelineKeyHandle | undefined;
    const handleOut = raw["out"] as TimelineKeyHandle | undefined;
    const hasOverrides =
      (keyEase !== undefined && keyEase !== trackEase) ||
      handleIn !== undefined ||
      handleOut !== undefined;
    out[canonicalKeyTime(time)] = !hasOverrides
      ? normalizedVal
      : {
          value: normalizedVal,
          ...(keyEase !== undefined && keyEase !== trackEase && { ease: keyEase }),
          ...(handleIn !== undefined && { in: handleIn }),
          ...(handleOut !== undefined && { out: handleOut }),
        };
  }
  return out;
}

function normalizeValidatedTimeline(doc: TimelineDoc): TimelineDoc {
  const tracksOut: TimelineTrackDoc[] | undefined = doc.tracks?.map((track) => {
    const discrete = inferTrackValueKind(track) === "discrete";
    const trackEase: TimelineEase = track.ease ?? (discrete ? "step" : "linear");
    const keys = normalizeTrackKeys(track.keys, trackEase, discrete);
    return {
      target: track.target,
      ...(track.valueType !== undefined && { valueType: track.valueType }),
      ...(!discrete && trackEase !== "linear" && { ease: trackEase }),
      ...(track.shortest && { shortest: true }),
      keys,
    };
  });

  const markersOut: TimelineMarkerDoc[] | undefined = doc.markers
    ?.map((m, index) => ({
      index,
      marker: {
        time: Object.is(m.time, -0) ? 0 : m.time,
        name: m.name,
        ...(m.payload !== undefined && { payload: m.payload as TimelineJsonValue }),
      },
    }))
    .sort((a, b) => a.marker.time - b.marker.time || a.index - b.index)
    .map((entry) => entry.marker);

  const cuesOut: TimelineCueDoc[] | undefined = doc.cues
    ?.map((c, index) => ({
      index,
      cue: {
        time: Object.is(c.time, -0) ? 0 : c.time,
        target: c.target,
        ...(c.payload !== undefined && { payload: c.payload as TimelineJsonValue }),
      },
    }))
    .sort((a, b) => a.cue.time - b.cue.time || a.index - b.index)
    .map((entry) => entry.cue);

  const subclipsOut: TimelineSubClipDoc[] | undefined = doc.subclips?.map((sc) => ({
    ...(sc.id !== undefined && { id: sc.id }),
    target: sc.target,
    clip: sc.clip,
    start: Object.is(sc.start, -0) ? 0 : sc.start,
    ...(sc.duration !== undefined && {
      duration: Object.is(sc.duration, -0) ? 0 : sc.duration,
    }),
    ...(sc.clipIn !== undefined &&
      sc.clipIn !== 0 && {
        clipIn: Object.is(sc.clipIn, -0) ? 0 : sc.clipIn,
      }),
    ...(sc.speed !== undefined && sc.speed !== 1 && { speed: sc.speed }),
    ...(sc.loop !== undefined && { loop: sc.loop }),
  }));

  return {
    ...(doc.formatVersion !== undefined && { formatVersion: doc.formatVersion }),
    ...(doc.duration !== undefined && {
      duration: Object.is(doc.duration, -0) ? 0 : doc.duration,
    }),
    ...(doc.loop !== undefined && { loop: doc.loop }),
    ...(tracksOut !== undefined && { tracks: tracksOut }),
    ...(markersOut !== undefined && { markers: markersOut }),
    ...(cuesOut !== undefined && { cues: cuesOut }),
    ...(subclipsOut !== undefined && { subclips: subclipsOut }),
  };
}

function collectDuplicateTrackIssues(input: unknown, file: string, issues: DocumentIssue[]): void {
  if (!isObject(input) || !Array.isArray(input["tracks"])) return;
  const seen = new Set<string>();
  const rawTracks = input["tracks"] as readonly unknown[];
  for (let i = 0; i < rawTracks.length; i++) {
    const item = rawTracks[i];
    if (!isObject(item) || !isObject(item["target"])) continue;
    const target = item["target"];
    const kind = target["kind"];
    const id = target["id"];
    const property = target["property"];
    if (typeof kind !== "string" || typeof id !== "string" || typeof property !== "string")
      continue;
    const key = `${kind}\0${id}\0${property}`;
    if (seen.has(key)) {
      issues.push({
        file,
        path: jsonPointer(["tracks", String(i), "target"]),
        message: `duplicate track for ${kind}:${id}.${property}`,
      });
    } else {
      seen.add(key);
    }
  }
}

/** Validates an unknown payload against `TimelineDocSchema`. Throws `DocumentError` with JSON pointer paths. */
export function validateTimeline(input: unknown, file = "<timeline.json>"): TimelineDoc {
  const decoded = Schema.decodeUnknownResult(TimelineDocSchema)(input, {
    errors: "all",
    onExcessProperty: "error",
  });
  const issues: DocumentIssue[] = Result.isFailure(decoded)
    ? schemaIssuesToDocumentIssues(file, decoded.failure.issue)
    : [];
  collectDuplicateTrackIssues(input, file, issues);
  if (issues.length > 0 || Result.isFailure(decoded)) {
    throw new DocumentError({ issues });
  }
  return normalizeValidatedTimeline(decoded.success);
}

/** Parses and validates a `.timeline.json` text document. Throws `DocumentError` with JSON pointer paths. */
export function parseTimeline(text: string, file = "<timeline.json>"): TimelineDoc {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new DocumentError({
      issues: [{ file, path: "", message: `not valid JSON: ${message}` }],
    });
  }
  return validateTimeline(raw, file);
}

/** Validates and serializes a `TimelineDoc` into canonical deterministic JSON text. */
export function serializeTimeline(doc: TimelineDoc, file = "<timeline.json>"): string {
  const validated = validateTimeline(doc, file);
  return `${stringifyCanonical(validated as unknown as JsonValue)}\n`;
}

export interface CompileTimelineDocOptions {
  readonly registry?: ComponentRegistry;
  readonly resolveAsset?: ResolveAsset;
}

function encodeEntityTracks(
  doc: TimelineDoc,
  file: string,
  registry: ComponentRegistry,
  resolveAsset: ResolveAsset,
): TimelineDoc {
  if (!doc.tracks) return doc;
  const issues: DocumentIssue[] = [];
  const tracks: TimelineTrackDoc[] = [];

  for (let i = 0; i < doc.tracks.length; i++) {
    const track = doc.tracks[i]!;
    if (track.target.kind !== "entity") {
      tracks.push(track);
      continue;
    }

    const basePath = ["tracks", String(i)];
    const match = COMPONENT_FIELD_RE.exec(track.target.property);
    if (!match) {
      issues.push({
        file,
        path: jsonPointer([...basePath, "target", "property"]),
        message: 'expected "<Component>.<field>" for entity track property',
      });
      continue;
    }
    const componentName = match[1]!;
    const fieldName = match[2]!;
    const compType = registry.get(componentName);
    if (!compType) {
      issues.push({
        file,
        path: jsonPointer([...basePath, "target", "property"]),
        message: `unknown component "${componentName}"`,
      });
      continue;
    }
    if (compType.relation) {
      issues.push({
        file,
        path: jsonPointer([...basePath, "target", "property"]),
        message: `"${componentName}" is a relation and cannot be keyframed`,
      });
      continue;
    }
    const fieldType = compType.fields.get(fieldName);
    if (!fieldType) {
      issues.push({
        file,
        path: jsonPointer([...basePath, "target", "property"]),
        message: `${componentName} has no field "${fieldName}"`,
      });
      continue;
    }
    const denied = animationWriteError(compType.labels.get(fieldName));
    if (denied || fieldType.kind === "entity" || fieldType.kind === "list") {
      issues.push({
        file,
        path: jsonPointer([...basePath, "target", "property"]),
        message: `${componentName}.${fieldName} (${fieldType.kind}) ${denied ?? "cannot be animated"}`,
      });
      continue;
    }
    if (track.shortest && (fieldType.kind !== "number" || !fieldType.angle)) {
      issues.push({
        file,
        path: jsonPointer([...basePath, "shortest"]),
        message: `${componentName}.${fieldName} is not an angle field`,
      });
    }

    const scalarType = fieldType as ScalarFieldType;
    const isContinuous =
      scalarType.kind === "number" || scalarType.kind === "integer" || scalarType.kind === "color";
    if (!isContinuous && track.ease !== undefined && track.ease !== "step") {
      issues.push({
        file,
        path: jsonPointer([...basePath, "ease"]),
        message: `${componentName}.${fieldName} switches discretely and cannot use "${track.ease}"`,
      });
    }
    const encodedKeys: Record<string, TimelineScalar | TimelineKeyframeDoc> = {};
    for (const ts of sortedKeys(track.keys)) {
      const raw = track.keys[ts]!;
      const isObj = isObject(raw);
      const rawVal = (isObj ? (raw as TimelineKeyframeDoc).value : raw) as JsonValue;
      const valPath = isObj ? [...basePath, "keys", ts, "value"] : [...basePath, "keys", ts];
      let hasNormError = false;
      const normalized = normalizeField(scalarType, rawVal, "full", (msg) => {
        hasNormError = true;
        issues.push({
          file,
          path: jsonPointer(valPath),
          message: msg,
        });
      });
      if (hasNormError) continue;
      try {
        const value =
          scalarType.kind === "color"
            ? (normalized as string)
            : (encodeScalarValue(
                scalarType,
                normalized as JsonValue,
                resolveAsset,
              ) as TimelineScalar);
        encodedKeys[ts] = isObj ? { ...(raw as TimelineKeyframeDoc), value } : value;
      } catch (err) {
        issues.push({
          file,
          path: jsonPointer(valPath),
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const inferredValueType: TimelineValueKind =
      scalarType.kind === "color"
        ? scalarType.alpha
          ? "colorAlpha"
          : "color"
        : scalarType.kind === "integer"
          ? "integer"
          : scalarType.kind === "number"
            ? "number"
            : "discrete";

    if (track.valueType !== undefined) {
      const compatible =
        track.valueType === inferredValueType ||
        (inferredValueType === "integer" && track.valueType === "number");
      if (!compatible) {
        issues.push({
          file,
          path: jsonPointer([...basePath, "valueType"]),
          message: `${componentName}.${fieldName} requires valueType "${inferredValueType}", got "${track.valueType}"`,
        });
      }
    }

    tracks.push({
      ...track,
      valueType: inferredValueType,
      keys: encodedKeys,
    });
  }

  if (issues.length > 0) {
    throw new DocumentError({ issues });
  }
  return { ...doc, tracks };
}

/**
 * Parses/validates a `TimelineDoc` (or JSON string) against `TimelineDocSchema`, optionally
 * validating & encoding `entity` tracks against a `@takten/scene` `ComponentRegistry`, and
 * compiles it into a `CompiledTimeline` ready for `UnifiedTimelinePlayer`.
 */
export function compileTimelineDoc(
  input: TimelineDoc | string,
  file = "<timeline.json>",
  options: CompileTimelineDocOptions = {},
): CompiledTimeline {
  const doc =
    typeof input === "string" ? parseTimeline(input, file) : validateTimeline(input, file);
  const prepared = options.registry
    ? encodeEntityTracks(doc, file, options.registry, options.resolveAsset ?? (() => 0))
    : doc;
  return compileTimeline(prepared, file);
}
