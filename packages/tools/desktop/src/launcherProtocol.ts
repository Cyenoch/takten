import { Result, Schema } from "effect";

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const directoryPathProblem = (value: string): string | undefined => {
  if (hasControlChar(value)) return "directory path cannot contain control characters";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    return "expected a local filesystem path, not a URL";
  }
  const isPosixAbs = value.startsWith("/");
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(value);
  if (!isPosixAbs && !isWinAbs) {
    return "expected an absolute directory path";
  }
  const parts = value.split(/[\\/]+/);
  if (parts.some((part) => part === "." || part === "..")) {
    return "directory path cannot contain '.' or '..' segments";
  }
  return undefined;
};

/** Validated absolute local directory path string without URL schemes, traversal, or control chars. */
export const LauncherDirectoryPath = Schema.NonEmptyString.check(
  Schema.isMaxLength(4096),
  Schema.makeFilter(directoryPathProblem),
);

const projectFolderNameProblem = (name: string): string | undefined => {
  const trimmed = name.trim();
  if (trimmed.length === 0) return "project name cannot be empty";
  if (trimmed !== name) return "project name cannot have leading or trailing spaces";
  if (name.endsWith(".")) return "project name cannot end with '.'";
  if (!/^[^\p{Cc}/\\:*?"<>|.][^\p{Cc}/\\:*?"<>|]{0,79}$/u.test(name)) {
    return "project name contains unsupported filesystem characters";
  }
  return undefined;
};

/** Single safe directory name for creating a new project folder inside a chosen parent directory. */
export const NewProjectFolderName = Schema.NonEmptyString.check(
  Schema.isMaxLength(80),
  Schema.makeFilter(projectFolderNameProblem),
);

export const TemplateName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
);

export const LauncherTagInput = Schema.NonEmptyString.check(
  Schema.isMaxLength(32),
  Schema.makeFilter((tag) =>
    hasControlChar(tag) ? "tag cannot contain control characters" : undefined,
  ),
);

export const LauncherAliasInput = Schema.NullOr(
  Schema.String.check(
    Schema.isMaxLength(120),
    Schema.makeFilter((alias) =>
      hasControlChar(alias) ? "alias cannot contain control characters" : undefined,
    ),
  ),
);

export const PickDirectoryPurpose = Schema.Literals(["create", "import", "scan", "rebind"]);
export type PickDirectoryPurpose = typeof PickDirectoryPurpose.Type;

/**
 * Narrow allowlist of requests the Launcher page may send to the shell (`electrobun.md` §2/§3).
 * Never exposes shell command execution, arbitrary file read/write/delete, or URL opening.
 */
export const LauncherRequest = Schema.TaggedUnion({
  ListProjects: {},
  PickDirectory: {
    purpose: Schema.optionalKey(PickDirectoryPurpose),
  },
  ScanDirectory: {
    directory: Schema.optionalKey(LauncherDirectoryPath),
  },
  CreateProject: {
    parentDir: Schema.optionalKey(LauncherDirectoryPath),
    name: NewProjectFolderName,
    template: Schema.optionalKey(TemplateName),
    openAfterCreate: Schema.optionalKey(Schema.Boolean),
  },
  ImportProject: {
    directory: Schema.optionalKey(LauncherDirectoryPath),
  },
  OpenProject: {
    canonicalDir: LauncherDirectoryPath,
  },
  TogglePin: {
    canonicalDir: LauncherDirectoryPath,
  },
  SetTags: {
    canonicalDir: LauncherDirectoryPath,
    tags: Schema.Array(LauncherTagInput).check(Schema.isMaxLength(20)),
  },
  SetAlias: {
    canonicalDir: LauncherDirectoryPath,
    alias: LauncherAliasInput,
  },
  RevokeTrust: {
    canonicalDir: LauncherDirectoryPath,
  },
  RemoveFromList: {
    canonicalDir: LauncherDirectoryPath,
  },
  RebindMissingProject: {
    canonicalDir: LauncherDirectoryPath,
    newDirectory: Schema.optionalKey(LauncherDirectoryPath),
  },
  RevealInFolder: {
    canonicalDir: LauncherDirectoryPath,
  },
});
export type LauncherRequest = typeof LauncherRequest.Type;

export const LauncherProjectView = Schema.Struct({
  canonicalDir: Schema.String,
  displayPath: Schema.String,
  name: Schema.String,
  alias: Schema.NullOr(Schema.String),
  pinned: Schema.Boolean,
  tags: Schema.Array(Schema.String),
  lastOpenedAt: Schema.NullOr(Schema.Finite),
  source: Schema.Literals(["created", "imported", "scanned", "opened"]),
  trusted: Schema.Boolean,
  open: Schema.Boolean,
  health: Schema.Literals(["ok", "directory_missing", "config_missing"]),
  metadataStatus: Schema.Literals(["ok", "invalid"]),
  metadataProblem: Schema.optionalKey(Schema.String),
});
export type LauncherProjectView = typeof LauncherProjectView.Type;

export class InvalidLauncherRequestError extends Schema.TaggedError<InvalidLauncherRequestError>()(
  "InvalidLauncherRequestError",
  {},
) {
  override get message(): string {
    return "invalid launcher request";
  }
}

const decodeLauncherRaw = Schema.decodeUnknownResult(LauncherRequest, {
  onExcessProperty: "error",
});

/** Decodes an untrusted Launcher payload, rejecting unknown tags/fields without echoing input values. */
export const decodeLauncherRequest = (
  input: unknown,
): Result.Result<LauncherRequest, InvalidLauncherRequestError> =>
  Result.mapError(decodeLauncherRaw(input), () => new InvalidLauncherRequestError());
