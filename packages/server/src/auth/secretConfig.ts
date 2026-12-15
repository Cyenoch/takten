import { Schema } from "effect";

import { SecretConfigValidationError } from "./errors";

export const DEFAULT_ALLOWED_SECRET_FIELD_NAMES: ReadonlySet<string> = new Set([
  "kid",
  "secret",
  "signingKeys",
  "accessTokenTtlMs",
  "refreshTokenTtlMs",
  "rotationGraceMs",
  "wechatAppId",
  "wechatAppSecret",
  "douyinAppId",
  "douyinAppSecret",
  "allowGuest",
  "databaseUrl",
  "redisUrl",
  "s3AccessKeyId",
  "s3SecretAccessKey",
]);

/**
 * Validates a secret-bearing configuration object with strict excess-property rejection
 * while scrubbing all raw values and redacting any unallowlisted property names to
 * `"<redacted-excess-key>"` so accidentally pasted secrets in key position never leak to logs.
 */
export function decodeSecretConfigWithAllowlist<
  S extends Schema.Top & { readonly DecodingServices: never },
>(
  schema: S,
  rawInput: unknown,
  allowedFieldNames: ReadonlySet<string> = DEFAULT_ALLOWED_SECRET_FIELD_NAMES,
): S["Type"] {
  if (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput)) {
    throw new SecretConfigValidationError({
      issues: ["root: expected plain configuration object"],
    });
  }

  const sanitizedIssues: Array<string> = [];
  for (const key of Object.keys(rawInput as Record<string, unknown>)) {
    if (!allowedFieldNames.has(key)) {
      sanitizedIssues.push(`excess property ["<redacted-excess-key>"] is not allowed`);
    }
  }
  if (sanitizedIssues.length > 0) {
    throw new SecretConfigValidationError({ issues: sanitizedIssues });
  }

  try {
    return Schema.decodeUnknownSync(schema)(rawInput, {
      errors: "all",
      onExcessProperty: "error",
    });
  } catch (err) {
    // Scrub any potential input values from SchemaError message: report only allowlisted field names
    const safeSummary: Array<string> = [];
    for (const key of allowedFieldNames) {
      if (err instanceof Error && err.message.includes(key)) {
        safeSummary.push(`field "${key}" failed validation`);
      }
    }
    if (safeSummary.length === 0) {
      safeSummary.push("schema validation failed (values redacted)");
    }
    throw new SecretConfigValidationError({ issues: safeSummary });
  }
}
