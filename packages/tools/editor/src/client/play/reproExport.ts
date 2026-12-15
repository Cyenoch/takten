import type { App } from "@takten/core";
import {
  base64ToBytes,
  bytesToBase64,
  layoutHash,
  recordingFromBytes,
  recordingFromJson,
  recordingToBytes,
  type Recording,
} from "@takten/replay";
import { Schema } from "effect";

import { formatEntityRef, resolveEntityRefOf } from "./entityRef";
import type { EditorRunEnvState, NetworkCallRecord } from "./liveDevGuard";
import type { StepFault, Timeline, Write } from "./timeline";

export const TAKTEN_REPRO_VERSION = 1 as const;
export const DEFAULT_MAX_REPRO_BYTES = 1024 * 1024;
const MAX_REPRO_LOGS = 200;
const MAX_REPRO_NETWORK_CALLS = 200;
const MAX_REPRO_STRING_CHARS = 4000;
const MAX_REPRO_DEPTH = 6;
const MAX_REPRO_ITEMS = 128;

const REDACTED = "[redacted]";
const LOCAL_PATH_MASK = "<local-path>";

const SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
  /^(?:proxy-)?authorization$/i,
  /^(?:set-)?cookie$/i,
  /^sec-websocket-protocol$/i,
  /^(?:x-)?api[_-]?key$/i,
  /^(?:x-)?auth[_-]?(?:token|key|header|secret)?$/i,
  /token/i,
  /secret/i,
  /passw(?:or)?d/i,
  /credential/i,
  /private[_-]?key/i,
  /session[_-]?(?:id|key)/i,
  /signature/i,
  /ticket/i,
  /bearer/i,
  /jwt/i,
  /^sig$/i,
];

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function defineSafeProperty(
  target: Record<string, Schema.Json>,
  key: string,
  value: Schema.Json,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

const ReproInputDescriptorSchema = Schema.Struct({
  name: Schema.String,
  byteLength: Schema.Int,
});

const ReproStepInputSchema = Schema.Struct({
  step: Schema.Int,
  inputHex: Schema.optionalKey(Schema.String),
  hash: Schema.Number,
});

const ReproFieldPatchSchema = Schema.Struct({
  entity: Schema.String,
  component: Schema.String,
  field: Schema.String,
  value: Schema.Json,
});

const ReproStepOverrideSchema = Schema.Struct({
  step: Schema.Int,
  entity: Schema.String,
  component: Schema.String,
  field: Schema.String,
  value: Schema.Json,
});

const ReproInitialEntityOpSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("create"),
    file: Schema.String,
    entity: Schema.String,
    parent: Schema.optionalKey(Schema.NullOr(Schema.String)),
    preset: Schema.optionalKey(Schema.String),
    components: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json)),
  }),
  Schema.Struct({
    kind: Schema.Literal("delete"),
    file: Schema.String,
    entity: Schema.String,
  }),
]);

const ReproRunEnvSchema = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("sandbox"),
    rpcBackend: Schema.Literals(["schema-mock", "inproc-fullstack"]),
  }),
  Schema.Struct({
    mode: Schema.Literal("live-dev"),
    sync: Schema.Literal("live-attached"),
  }),
  Schema.Struct({
    mode: Schema.Literal("live-dev"),
    sync: Schema.Literal("diverged-dry-run"),
    divergedAtStep: Schema.Int,
  }),
]);

const ReproFaultSchema = Schema.Struct({
  step: Schema.Int,
  restoredStep: Schema.Int,
  message: Schema.String,
  stack: Schema.optionalKey(Schema.String),
});

const ReproLogEntrySchema = Schema.Struct({
  level: Schema.String,
  step: Schema.optionalKey(Schema.Int),
  category: Schema.String,
  message: Schema.String,
});

const ReproNetworkCallSchema = Schema.Struct({
  seq: Schema.Int,
  stepIndex: Schema.Int,
  timelineEpoch: Schema.Int,
  channel: Schema.Literals(["Unary", "Stream", "HttpApi", "RoomPacket"]),
  tag: Schema.String,
  method: Schema.optionalKey(Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"])),
  ok: Schema.Boolean,
  dryRun: Schema.Boolean,
  durationMs: Schema.Number,
  payload: Schema.optionalKey(Schema.Json),
  response: Schema.optionalKey(Schema.Json),
  errorTag: Schema.optionalKey(Schema.String),
  errorMessage: Schema.optionalKey(Schema.String),
});

export const TaktenReproSchema = Schema.Struct({
  formatVersion: Schema.Literal(TAKTEN_REPRO_VERSION),
  kind: Schema.Literal("takten-repro"),
  seed: Schema.Int,
  stepRate: Schema.Number,
  contentHash: Schema.String,
  codeHash: Schema.String,
  layoutHash: Schema.String,
  sceneFile: Schema.String,
  firstStep: Schema.Int,
  currentStep: Schema.Int,
  endStep: Schema.Int,
  masterInputs: Schema.Struct({
    inputs: Schema.Array(ReproInputDescriptorSchema),
    initialHash: Schema.Number,
    stepCount: Schema.optionalKey(Schema.Int),
    dataBase64: Schema.optionalKey(Schema.String),
    steps: Schema.optionalKey(Schema.Array(ReproStepInputSchema)),
    truncated: Schema.Boolean,
  }),
  initialScenePatch: Schema.Struct({
    fieldEdits: Schema.Array(ReproFieldPatchSchema),
    entityOps: Schema.Array(ReproInitialEntityOpSchema),
  }),
  stepOverrides: Schema.Array(ReproStepOverrideSchema),
  environment: Schema.Struct({
    runEnv: ReproRunEnvSchema,
    multiplayerMode: Schema.Literals(["solo", "2p-rollback", "remote-room-replay"]),
    platformTarget: Schema.String,
    engineVersion: Schema.String,
  }),
  diagnostics: Schema.Struct({
    fault: Schema.NullOr(ReproFaultSchema),
    recentLogs: Schema.Array(ReproLogEntrySchema),
    recentNetworkCalls: Schema.Array(ReproNetworkCallSchema),
    truncated: Schema.Boolean,
  }),
});

export type TaktenRepro = Schema.Schema.Type<typeof TaktenReproSchema>;

export interface ReproLogInput {
  readonly level: string;
  readonly step?: number;
  readonly category: string;
  readonly message: string;
}

export interface BuildTaktenReproOptions {
  readonly app: App;
  readonly timeline: Timeline;
  readonly sceneFile: string;
  readonly runEnv: EditorRunEnvState;
  readonly multiplayerMode?: "solo" | "2p-rollback" | "remote-room-replay";
  readonly platformTarget?: string;
  readonly engineVersion?: string;
  readonly fault?: StepFault | null;
  readonly logs?: readonly ReproLogInput[];
  readonly networkCalls?: readonly NetworkCallRecord[];
  readonly maxBytes?: number;
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/** Strips Bearer/Basic tokens, WS auth/ticket subprotocols, URL credentials, JSON secrets, auth query params, cookies, keys, and local host paths. */
export function redactReproString(input: string): string {
  let out = input;
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
    REDACTED,
  );
  out = out.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi,
    `$1${REDACTED}:${REDACTED}@`,
  );
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`);
  out = out.replace(
    /\b(takten\.auth|token|ticket|bearer)\.([A-Za-z0-9._~+/=-]+)/gi,
    `$1.${REDACTED}`,
  );
  out = out.replace(
    /\b(Authorization|Proxy-Authorization|Cookie|Set-Cookie|Sec-WebSocket-Protocol|X-Api-Key|X-Auth-Token)\s*:\s*[^\r\n]+/gi,
    `$1: ${REDACTED}`,
  );
  out = out.replace(
    /((?:\\)?["'])([A-Za-z0-9_.-]{1,64})\1\s*:\s*((?:\\)?["'])((?:\\.|(?!\3)[^\\])*)\3/g,
    (full, q1: string, key: string, q2: string) =>
      isSensitiveKey(key) ? `${q1}${key}${q1}:${q2}${REDACTED}${q2}` : full,
  );
  out = out.replace(
    /([?&;,\s]|^)(authToken|access_token|refresh_token|id_token|token|ticket|secret|password|passwd|apiKey|api_key|api-key|key|sessionKey|session_id|cookie|sig|signature|jwt)=([^&\s;"']+)/gi,
    `$1$2=${REDACTED}`,
  );
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED);
  out = out.replace(
    /file:\/\/\/(?:[A-Za-z]:[/\\](?:Users|Documents and Settings|home|tmp)|Users|home|private\/tmp|tmp|var\/folders|root)[/\\][^\s"'`<>)\]]+/gi,
    LOCAL_PATH_MASK,
  );
  out = out.replace(
    /(?:\/Users|\/home|\/private\/tmp|\/private\/var|\/tmp|\/var\/folders|\/root)\/[^\s"'`<>)\]:]+/g,
    LOCAL_PATH_MASK,
  );
  out = out.replace(
    /[A-Za-z]:[/\\](?:Users|Documents and Settings)[/\\][^\s"'`<>)\]:]+/gi,
    LOCAL_PATH_MASK,
  );

  if (out.length > MAX_REPRO_STRING_CHARS) {
    return `${out.slice(0, MAX_REPRO_STRING_CHARS)}…`;
  }
  return out;
}

/** Deeply sanitizes arbitrary values into bounded, redacted `Schema.Json` trees. */
export function redactReproValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): Schema.Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "string") return redactReproString(value);
  if (typeof value !== "object") return redactReproString(String(value));

  if (seen.has(value)) return "[circular]";
  if (depth >= MAX_REPRO_DEPTH) return "[…]";
  seen.add(value);
  try {
    if (value instanceof Error) {
      return {
        name: redactReproString(value.name),
        message: redactReproString(value.message),
        ...(value.stack ? { stack: redactReproString(value.stack) } : {}),
      };
    }

    if (Array.isArray(value)) {
      const out: Schema.Json[] = [];
      for (let i = 0; i < value.length && i < MAX_REPRO_ITEMS; i++) {
        out.push(redactReproValue(value[i], depth + 1, seen));
      }
      return out;
    }

    const out: Record<string, Schema.Json> = {};
    let count = 0;
    for (const k of Object.keys(value)) {
      if (UNSAFE_OBJECT_KEYS.has(k)) continue;
      if (count++ >= MAX_REPRO_ITEMS) break;
      let raw: unknown;
      try {
        raw = (value as Record<string, unknown>)[k];
      } catch {
        defineSafeProperty(out, k, "[unreadable]");
        continue;
      }
      if (raw === undefined) continue;
      defineSafeProperty(
        out,
        k,
        isSensitiveKey(k) ? REDACTED : redactReproValue(raw, depth + 1, seen),
      );
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeEntityComponents(
  components: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): Record<string, Record<string, Schema.Json>> {
  const sanitizedComponents: Record<string, Record<string, Schema.Json>> = {};
  for (const compName of Object.keys(components)) {
    if (UNSAFE_OBJECT_KEYS.has(compName)) continue;
    const rawFields = components[compName];
    const sanitizedFields: Record<string, Schema.Json> = {};
    if (rawFields && typeof rawFields === "object" && !Array.isArray(rawFields)) {
      const redactAllFields = isSensitiveKey(compName);
      for (const fieldName of Object.keys(rawFields)) {
        if (UNSAFE_OBJECT_KEYS.has(fieldName)) continue;
        const fieldVal = (rawFields as Record<string, unknown>)[fieldName];
        if (fieldVal === undefined) continue;
        defineSafeProperty(
          sanitizedFields,
          fieldName,
          redactAllFields || isSensitiveKey(fieldName) ? REDACTED : redactReproValue(fieldVal),
        );
      }
    }
    Object.defineProperty(sanitizedComponents, compName, {
      value: sanitizedFields,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return sanitizedComponents;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function writeEntityKey(app: App, write: Write): string {
  const ref = write.entityRef ?? resolveEntityRefOf(app.world, write.entity);
  return ref ? formatEntityRef(ref) : `#${write.entity}`;
}

function redactErrorDetails(error: unknown): { readonly message: string; readonly stack?: string } {
  if (error instanceof Error) {
    return {
      message: redactReproString(error.message),
      ...(error.stack ? { stack: redactReproString(error.stack) } : {}),
    };
  }
  return { message: redactReproString(String(error)) };
}

function findNextTruncationCheckpoint(
  timeline: Timeline,
  firstStep: number,
  targetStart: number,
  endStep: number,
  currentStep: number,
): ReturnType<Timeline["snapshotAtOrBefore"]> {
  if (endStep <= firstStep + 1) return null;
  const maxAnchor = endStep - 1;
  const preferAnchor = currentStep > firstStep ? Math.min(maxAnchor, currentStep) : maxAnchor;

  const atTarget = timeline.snapshotAtOrBefore(Math.min(targetStart, preferAnchor));
  if (atTarget && atTarget.step > firstStep && atTarget.step < endStep) {
    return atTarget;
  }

  // `snapshotAtOrBefore(targetStart)` aligned back to <= firstStep; bisect upward to find the
  // earliest later checkpoint in (targetStart, preferAnchor] or (preferAnchor, maxAnchor].
  const searchRange = (low: number, high: number): ReturnType<Timeline["snapshotAtOrBefore"]> => {
    if (low > high) return null;
    const atHigh = timeline.snapshotAtOrBefore(high);
    if (!atHigh || atHigh.step <= firstStep || atHigh.step >= endStep) return null;
    let lo = low;
    let hi = high;
    let best = atHigh;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const probe = timeline.snapshotAtOrBefore(mid);
      if (probe && probe.step > firstStep && probe.step < endStep) {
        best = probe;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return best;
  };

  return (
    searchRange(Math.max(firstStep + 1, Math.min(targetStart, preferAnchor)), preferAnchor) ??
    searchRange(preferAnchor + 1, maxAnchor)
  );
}

/** Builds a deterministic, versioned, redacted, byte-bounded `.takten-repro` bundle. */
export function buildTaktenRepro(options: BuildTaktenReproOptions): TaktenRepro {
  const { app, timeline } = options;
  const maxBytes = Math.max(4096, options.maxBytes ?? DEFAULT_MAX_REPRO_BYTES);
  let currentRecording = timeline.masterRecording();
  let stepsTruncated = false;

  const fieldEdits = timeline.initialWriteEntries().map((w) => ({
    entity: writeEntityKey(app, w),
    component: w.component.name,
    field: w.field,
    value: redactReproValue(w.value),
  }));

  const entityOps = timeline.initialEntityOps().map((op) =>
    op.kind === "create"
      ? {
          kind: "create" as const,
          file: redactReproString(op.file),
          entity: op.entity,
          ...(op.parent !== undefined ? { parent: op.parent } : {}),
          ...(op.preset !== undefined ? { preset: op.preset } : {}),
          components: sanitizeEntityComponents(op.components),
        }
      : {
          kind: "delete" as const,
          file: redactReproString(op.file),
          entity: op.entity,
        },
  );

  const stepOverrides: Array<{
    readonly step: number;
    readonly entity: string;
    readonly component: string;
    readonly field: string;
    readonly value: Schema.Json;
  }> = [];
  for (const [step, list] of timeline.stepOverrideEntries()) {
    for (const w of list) {
      stepOverrides.push({
        step,
        entity: writeEntityKey(app, w),
        component: w.component.name,
        field: w.field,
        value: redactReproValue(w.value),
      });
    }
  }

  const rawLogs = options.logs ?? [];
  let diagTruncated = rawLogs.length > MAX_REPRO_LOGS;
  let recentLogs = rawLogs.slice(-MAX_REPRO_LOGS).map((entry) => ({
    level: entry.level,
    ...(entry.step !== undefined ? { step: entry.step } : {}),
    category: redactReproString(entry.category),
    message: redactReproString(entry.message),
  }));

  const rawCalls = options.networkCalls ?? [];
  if (rawCalls.length > MAX_REPRO_NETWORK_CALLS) diagTruncated = true;
  let recentNetworkCalls = rawCalls.slice(-MAX_REPRO_NETWORK_CALLS).map((rec) => ({
    seq: rec.seq,
    stepIndex: rec.stepIndex,
    timelineEpoch: rec.timelineEpoch,
    channel: rec.channel,
    tag: redactReproString(rec.tag),
    ...(rec.method !== undefined ? { method: rec.method } : {}),
    ok: rec.ok,
    dryRun: rec.dryRun,
    durationMs: Number.isFinite(rec.durationMs) ? rec.durationMs : 0,
    ...(rec.payload !== undefined ? { payload: redactReproValue(rec.payload) } : {}),
    ...(rec.response !== undefined ? { response: redactReproValue(rec.response) } : {}),
    ...(rec.errorTag !== undefined ? { errorTag: redactReproString(rec.errorTag) } : {}),
    ...(rec.errorMessage !== undefined
      ? { errorMessage: redactReproString(rec.errorMessage) }
      : {}),
  }));

  const fault = options.fault ?? timeline.fault;
  let faultInfo = fault
    ? {
        step: fault.step,
        restoredStep: fault.restoredStep,
        ...redactErrorDetails(fault.error),
      }
    : null;

  const assemble = (): TaktenRepro => ({
    formatVersion: TAKTEN_REPRO_VERSION,
    kind: "takten-repro",
    seed: app.options.seed ?? currentRecording.seed,
    stepRate: app.options.stepRate ?? currentRecording.stepRate,
    contentHash: currentRecording.contentHash,
    codeHash: currentRecording.codeHash,
    layoutHash: layoutHash(app),
    sceneFile: redactReproString(options.sceneFile),
    firstStep: currentRecording.firstStep,
    currentStep: timeline.step,
    endStep: timeline.end,
    masterInputs: {
      inputs: currentRecording.inputs.map((i) => ({ name: i.name, byteLength: i.byteLength })),
      initialHash: currentRecording.initialHash >>> 0,
      stepCount: currentRecording.steps.length,
      dataBase64: bytesToBase64(recordingToBytes(currentRecording)),
      truncated: stepsTruncated,
    },
    initialScenePatch: {
      fieldEdits,
      entityOps,
    },
    stepOverrides,
    environment: {
      runEnv: options.runEnv,
      multiplayerMode: options.multiplayerMode ?? "solo",
      platformTarget: options.platformTarget ?? "web-editor",
      engineVersion: options.engineVersion ?? "takten-0.1",
    },
    diagnostics: {
      fault: faultInfo,
      recentLogs,
      recentNetworkCalls,
      truncated: diagTruncated,
    },
  });

  // Enforce strict bounded byte ceiling without exceeding `maxBytes`.
  while (utf8ByteLength(serializeTaktenRepro(assemble())) > maxBytes) {
    if (recentLogs.length > 0) {
      recentLogs = recentLogs.slice(Math.ceil(recentLogs.length / 2));
      diagTruncated = true;
      continue;
    }
    if (recentNetworkCalls.length > 0) {
      recentNetworkCalls = recentNetworkCalls.slice(Math.ceil(recentNetworkCalls.length / 2));
      diagTruncated = true;
      continue;
    }
    if (currentRecording.steps.length > 0) {
      const endStep = currentRecording.firstStep + currentRecording.steps.length;
      const targetStart = currentRecording.firstStep + Math.ceil(currentRecording.steps.length / 2);
      const snap = findNextTruncationCheckpoint(
        timeline,
        currentRecording.firstStep,
        targetStart,
        endStep,
        timeline.step,
      );
      if (snap) {
        const dropCount = snap.step - currentRecording.firstStep;
        currentRecording = {
          ...currentRecording,
          firstStep: snap.step,
          initialHash: snap.initialHash,
          state: snap.state,
          steps: currentRecording.steps.slice(dropCount),
        };
        stepsTruncated = true;
        continue;
      }
      if (timeline.step >= currentRecording.firstStep && timeline.step < endStep) {
        currentRecording = {
          ...currentRecording,
          steps: currentRecording.steps.slice(0, timeline.step - currentRecording.firstStep),
        };
        stepsTruncated = true;
        continue;
      }
    }
    if (faultInfo?.stack) {
      faultInfo = {
        step: faultInfo.step,
        restoredStep: faultInfo.restoredStep,
        message: faultInfo.message,
      };
      diagTruncated = true;
      continue;
    }
    break;
  }

  return assemble();
}

/** Decodes a `.takten-repro` bundle's `masterInputs` back into a runnable `@takten/replay` `Recording`. */
export function decodeTaktenReproRecording(bundle: TaktenRepro): Recording {
  if (bundle.masterInputs.dataBase64 !== undefined) {
    return recordingFromBytes(base64ToBytes(bundle.masterInputs.dataBase64));
  }
  return recordingFromJson(JSON.stringify(bundle));
}

const encodeReproSync = Schema.encodeSync(TaktenReproSchema);
const decodeReproSync = Schema.decodeUnknownSync(TaktenReproSchema);

export function serializeTaktenRepro(bundle: TaktenRepro): string {
  const encoded = encodeReproSync(bundle);
  return JSON.stringify(encoded, null, 2);
}

export function parseTaktenRepro(jsonText: string): TaktenRepro {
  const parsed: unknown = JSON.parse(jsonText);
  return decodeReproSync(parsed);
}
