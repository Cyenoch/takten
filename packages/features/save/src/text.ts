import { hashString } from "@takten/math";
import { utf8Length } from "@takten/platform";

import type { SaveDetails, SaveMeta } from "./directory";
import type { Path } from "./json";
import { isObject } from "./json";

export const MAX_DETAILS = 16_384;

export interface Sealed {
  readonly hash: number;
  readonly body: unknown;
  /** The body as it was hashed and signed. */
  readonly json: string;
  readonly signature: unknown;
  /** False if the text was changed since it was written. */
  readonly intact: boolean;
}

/** JSON text that notices when it was cut off or changed. */
export function seal(
  json: string,
  signature?: string,
): { readonly text: string; readonly hash: number } {
  const hash = hashString(json);
  const signed = signature === undefined ? "" : `"signature":${JSON.stringify(signature)},`;
  return { text: `{"hash":${hash},${signed}"body":${json}}`, hash };
}

/** Undefined if the text is not even JSON of the right form. */
export function unseal(text: string): Sealed | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || typeof parsed["hash"] !== "number" || parsed["body"] === undefined) {
    return undefined;
  }
  const { hash, body, signature } = parsed;
  const json = JSON.stringify(body);
  return { hash, body, json, signature, intact: hashString(json) === hash };
}

/** What a payload and an exported save contain. */
export interface SaveBody extends SaveMeta {
  /** Name of the kind. */
  readonly save: string;
  readonly data: unknown;
  readonly removed: readonly Path[];
}

/** Keeps only defined `SaveDetails` keys so `{ label: undefined }` never overwrites a default `""`. */
export function cleanDetails(details: SaveDetails | undefined): SaveDetails {
  if (!details) return {};
  const { label, playTime, summary, thumbnail } = details;
  return {
    ...(label !== undefined && { label }),
    ...(playTime !== undefined && { playTime }),
    ...(summary !== undefined && { summary }),
    ...(thumbnail !== undefined && { thumbnail }),
  };
}

function describeBadValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "undefined") {
    return String(value);
  }
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Validates `SaveDetails` fields and the 16 KB directory budget; returns undefined when valid. */
export function problemOfDetails(details: SaveDetails): string | undefined {
  const { label, playTime, summary, thumbnail } = details;
  if (label !== undefined && typeof label !== "string") return "label must be a string";
  if (
    playTime !== undefined &&
    (typeof playTime !== "number" || !Number.isFinite(playTime) || playTime < 0)
  ) {
    return `playTime is ${describeBadValue(playTime)}`;
  }
  if (thumbnail !== undefined && typeof thumbnail !== "string") return "thumbnail must be a string";
  if (summary !== undefined) {
    if (!isObject(summary)) return "summary must be a plain object";
    for (const [key, value] of Object.entries(summary)) {
      const ok =
        typeof value === "string" ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value));
      if (!ok) return `summary.${key} is ${describeBadValue(value)}`;
    }
  }
  const size = utf8Length(JSON.stringify({ label, summary, thumbnail }));
  return size > MAX_DETAILS
    ? `label, summary and thumbnail take ${size} bytes, at most ${MAX_DETAILS} are allowed`
    : undefined;
}

/** Strips oversized/invalid details so a valid save can still be stored or pulled from cloud. */
export function degradeDetails(details: SaveDetails): {
  readonly details: SaveDetails;
  readonly problem?: string;
  readonly dropped?: "thumbnail" | "details";
} {
  const cleaned = cleanDetails(details);
  const problem = problemOfDetails(cleaned);
  if (problem === undefined) return { details: cleaned };
  if (cleaned.thumbnail !== undefined) {
    const { thumbnail: _picture, ...rest } = cleaned;
    if (problemOfDetails(rest) === undefined) {
      return { details: rest, problem, dropped: "thumbnail" };
    }
  }
  return { details: {}, problem, dropped: "details" };
}

export function metaOf(from: SaveMeta): SaveMeta {
  const { rev, time, version, label, playTime, summary, thumbnail } = from;
  return {
    rev,
    time,
    version,
    label: label ?? "",
    ...(playTime !== undefined && { playTime }),
    ...(summary !== undefined && { summary }),
    ...(thumbnail !== undefined && { thumbnail }),
  };
}

/** Undefined if this is not the body of a save. Keeps only the fields a save has. */
export function readBody(
  body: unknown,
  options?: { readonly lenientDetails?: boolean },
): SaveBody | undefined {
  if (!isObject(body)) return undefined;
  const { save, version, rev, time, label, playTime, summary, thumbnail, data, removed } = body;
  const coreOk =
    typeof save === "string" &&
    Number.isInteger(version) &&
    Number.isInteger(rev) &&
    typeof time === "number" &&
    Number.isFinite(time) &&
    Array.isArray(removed) &&
    removed.every((path) => Array.isArray(path) && path.every(isKey));
  if (!coreOk) return undefined;
  if (options?.lenientDetails) {
    const { details } = degradeDetails({
      label: label as string | undefined,
      playTime: playTime as number | undefined,
      summary: summary as SaveDetails["summary"],
      thumbnail: thumbnail as string | undefined,
    });
    return {
      ...metaOf({
        rev: rev as number,
        time: time as number,
        version: version as number,
        label: "",
        ...details,
      }),
      save: save as string,
      data,
      removed: removed as Path[],
    };
  }
  const detailsOk =
    typeof label === "string" &&
    (playTime === undefined || typeof playTime === "number") &&
    (summary === undefined || (isObject(summary) && Object.values(summary).every(isPlain))) &&
    (thumbnail === undefined || typeof thumbnail === "string");
  if (!detailsOk) return undefined;
  return {
    ...metaOf(body as unknown as SaveMeta),
    save: save as string,
    data,
    removed: removed as Path[],
  };
}

const isKey = (value: unknown) => typeof value === "string" || typeof value === "number";
const isPlain = (value: unknown) => isKey(value) || typeof value === "boolean";
