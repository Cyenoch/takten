import { Schema } from "effect";

export const DockerUnavailableReason = Schema.Literals([
  "not-installed",
  "daemon-unreachable",
  "remote-daemon",
  "permission-denied",
  "image-pull-failed",
  "command-failed",
]);
export type DockerUnavailableReason = (typeof DockerUnavailableReason)["Type"];

/** Raised when local Docker CLI or daemon is missing, unreachable, remote, or fails a command. */
export class DockerUnavailableError extends Schema.TaggedError<DockerUnavailableError>()(
  "DockerUnavailableError",
  {
    reason: DockerUnavailableReason,
    endpoint: Schema.optionalKey(Schema.String),
    contextName: Schema.optionalKey(Schema.String),
    guidance: Schema.String,
    stderr: Schema.optionalKey(Schema.String),
    message: Schema.String,
  },
) {}

/** Raised when local development services require explicit user approval before starting containers. */
export class ServicesApprovalRequiredError extends Schema.TaggedError<ServicesApprovalRequiredError>()(
  "ServicesApprovalRequiredError",
  {
    projectRoot: Schema.String,
    daemonId: Schema.String,
    approvedEndpoint: Schema.String,
    servicesConfigHash: Schema.String,
    pinnedImages: Schema.Record(Schema.String, Schema.String),
    volumes: Schema.Array(Schema.String),
    initSqlPaths: Schema.Array(Schema.String),
    hasCustomServices: Schema.Boolean,
    message: Schema.String,
  },
) {}

/** Raised when `services.custom` is declared without explicit `--allow-custom-services` opt-in. */
export class CustomServicesDisabledError extends Schema.TaggedError<CustomServicesDisabledError>()(
  "CustomServicesDisabledError",
  {
    services: Schema.Array(Schema.String),
    message: Schema.String,
  },
) {}

export const ServicesSecurityReason = Schema.Literals([
  "symlink-path",
  "outside-project",
  "not-regular-file",
  "git-tracked-secrets",
  "tampered-resource",
  "forbidden-env-key",
  "unsafe-mount",
]);
export type ServicesSecurityReason = (typeof ServicesSecurityReason)["Type"];

/** Raised when a filesystem, Git, container, network, or volume security invariant is violated. */
export class ServicesSecurityError extends Schema.TaggedError<ServicesSecurityError>()(
  "ServicesSecurityError",
  {
    reason: ServicesSecurityReason,
    target: Schema.String,
    details: Schema.String,
    message: Schema.String,
  },
) {}

/** Raised when all deterministic port allocation attempts hit host bind conflicts. */
export class ServicesPortAllocationError extends Schema.TaggedError<ServicesPortAllocationError>()(
  "ServicesPortAllocationError",
  {
    service: Schema.String,
    attempts: Schema.Int,
    message: Schema.String,
  },
) {}

/** Raised when a service fails its real host-port & credential readiness probe before timeout. */
export class ServicesProbeError extends Schema.TaggedError<ServicesProbeError>()(
  "ServicesProbeError",
  {
    service: Schema.String,
    hostPort: Schema.Int,
    attempts: Schema.Int,
    logs: Schema.String,
    message: Schema.String,
  },
) {}

/** Raised when `reset --volume` is invoked without explicit confirmation (`--yes`). */
export class ServicesResetConfirmationError extends Schema.TaggedError<ServicesResetConfirmationError>()(
  "ServicesResetConfirmationError",
  {
    message: Schema.String,
  },
) {}

/** Raised when a CLI command names a service that is not declared in `takten.json`. */
export class ServiceNotConfiguredError extends Schema.TaggedError<ServiceNotConfiguredError>()(
  "ServiceNotConfiguredError",
  {
    service: Schema.String,
    configured: Schema.Array(Schema.String),
    message: Schema.String,
  },
) {}

export const ServicesStateReason = Schema.Literals([
  "removed-service",
  "corrupt-file",
  "invalid-schema",
]);
export type ServicesStateReason = (typeof ServicesStateReason)["Type"];

export const RedactedSchemaIssue = Schema.Struct({
  path: Schema.Array(Schema.Union([Schema.String, Schema.Int])),
  code: Schema.String,
});
export type RedactedSchemaIssue = (typeof RedactedSchemaIssue)["Type"];

/**
 * Raised when `.takten/services.secrets.json` or `.takten/services.state.json` is corrupt,
 * references a removed service preset (such as legacy `minio`), or fails strict schema validation.
 * All fields are strictly redacted and never echo raw secret values or unknown property keys.
 */
export class ServicesStateError extends Schema.TaggedError<ServicesStateError>()(
  "ServicesStateError",
  {
    reason: ServicesStateReason,
    file: Schema.String,
    detail: Schema.String,
    issues: Schema.optionalKey(Schema.Array(RedactedSchemaIssue)),
    message: Schema.String,
  },
) {}

export type DevServicesError =
  | DockerUnavailableError
  | ServicesApprovalRequiredError
  | CustomServicesDisabledError
  | ServicesSecurityError
  | ServicesStateError
  | ServicesPortAllocationError
  | ServicesProbeError
  | ServicesResetConfirmationError
  | ServiceNotConfiguredError;
