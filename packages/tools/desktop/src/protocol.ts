import { LoopbackUrl } from "@takten/session/loopback";
import { Result, Schema } from "effect";

const limited = (length: number) => Schema.String.check(Schema.isMaxLength(length));

const Token = Schema.RedactedFromValue(
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{16,200}$/)),
  { label: "token" },
);

/** The id of an editor command, as in the command table. */
export const CommandId = Schema.String.check(Schema.isPattern(/^[A-Za-z][\w./-]{0,99}$/));

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const pathProblem = (path: string): string | undefined => {
  if (/[\\:]/.test(path) || hasControlChar(path)) {
    return "expected a path without \\, : or control characters";
  }
  for (const part of path.split("/")) {
    if (["", ".", ".."].includes(part)) return "expected a relative path without empty, . or ..";
    if (/^\.(git|takten)$/i.test(part)) return "expected nothing in .git or .takten";
  }
  return undefined;
};

/**
 * A file of the project, relative to its folder. This looks at the text only: before anything happens to the file, its
 * path has to be followed on the disk too.
 */
export const ProjectPath = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.makeFilter(pathProblem),
);

const linkProblem = (text: string): string | undefined => {
  const url = URL.parse(text);
  if (url?.protocol !== "https:") return "expected an https: address";
  return url.username || url.password ? "expected no user name or password" : undefined;
};

const ExternalLink = Schema.String.check(Schema.isMaxLength(2048), Schema.makeFilter(linkProblem));

const pageActions = {
  /** Opens or focuses the Project Launcher window (available across macOS, Windows, and Linux). */
  OpenLauncher: {},
  /** The shell asks for the folder: a page never names one. */
  OpenProject: {},
  /** A place in the list of recent projects that the shell gave. */
  OpenRecent: { index: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99 })) },
  PickFiles: { kind: Schema.Literals(["image", "audio", "font", "data"]) },
  Reveal: { path: ProjectPath },
  Trash: { path: ProjectPath },
  SetTitle: { title: limited(200), unsaved: Schema.Boolean },
  SetMenu: {
    items: Schema.Array(Schema.Struct({ command: CommandId, enabled: Schema.Boolean })).check(
      Schema.isMaxLength(1000),
    ),
  },
  SetTitlebarMetrics: {
    barHeight: Schema.Int.check(Schema.isBetween({ minimum: 24, maximum: 80 })),
  },
  OpenPanel: { panel: Schema.String.check(Schema.isPattern(/^[A-Za-z][\w-]{0,63}$/)) },
  OpenLink: { url: ExternalLink },
} as const;

/** What an editor page may ask for. The service decodes its pages' requests with this before it passes them on. */
export const PageAction = Schema.TaggedUnion(pageActions);
export type PageAction = typeof PageAction.Type;

/** Everything the shell does for the editor service, also for its pages. */
export const NativeAction = Schema.TaggedUnion({
  ...pageActions,
  OpenPlay: { url: LoopbackUrl, token: Token },
  /** `null` when nothing is running any more. */
  SetProgress: {
    value: Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  },
  Notify: { kind: Schema.Literals(["built", "buildFailed"]), project: limited(200) },
});
export type NativeAction = typeof NativeAction.Type;

/** Monotonic identifier correlating a `Save` request with its matching `Saved` reply. */
const SaveRequestId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** What the editor service sends to the shell. */
export const ServiceMessage = Schema.TaggedUnion({
  /** The first message: where the editor is and the token its page needs. */
  Ready: { url: LoopbackUrl, token: Token },
  /** Controlled transition from cold-start data-repair mode to the newly recovered workbench session. */
  SwitchSession: { url: LoopbackUrl, token: Token },
  /** The session was someone else's, and it is gone. */
  Lost: {},
  Unsaved: {
    unsaved: Schema.Boolean,
    /** Monotonic edit revision incremented on each dirty state change so repeated edits while dirty are distinguishable. */
    revision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  },
  /** The answer to `Save`, correlated by `requestId`, when all of it is on the disk or could not be written. */
  Saved: { requestId: SaveRequestId, complete: Schema.Boolean },
  Action: { action: NativeAction },
});
export type ServiceMessage = typeof ServiceMessage.Type;

/** What the shell sends to the editor service. */
export const ShellMessage = Schema.TaggedUnion({
  Save: { requestId: SaveRequestId },
  MenuClicked: { command: CommandId },
});
export type ShellMessage = typeof ShellMessage.Type;

/** Narrow allowlist of host messages a sandboxed `lockedWindow` editor page may emit via `__electrobunSendToHost`. */
export const LockedPageHostMessage = Schema.TaggedUnion({
  OpenLauncher: {},
  StartWindowDrag: {
    mouseDownTimestamp: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
    clickCount: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))),
  },
  StopWindowDrag: {},
  WindowMinimize: {},
  WindowToggleMaximize: {},
  WindowClose: {},
});
export type LockedPageHostMessage = typeof LockedPageHostMessage.Type;

export class InvalidProtocolMessageError extends Schema.TaggedError<InvalidProtocolMessageError>()(
  "InvalidProtocolMessageError",
  {},
) {
  override get message(): string {
    return "invalid protocol message";
  }
}

const decodeServiceRaw = Schema.decodeUnknownResult(ServiceMessage, {
  onExcessProperty: "error",
});
const decodeShellRaw = Schema.decodeUnknownResult(ShellMessage, {
  onExcessProperty: "error",
});
const decodeLockedPageHostRaw = Schema.decodeUnknownResult(LockedPageHostMessage, {
  onExcessProperty: "error",
});

/** Fails with a fixed error so neither values nor unexpected property names can leak a token. */
export const decodeServiceMessage = (
  input: unknown,
): Result.Result<ServiceMessage, InvalidProtocolMessageError> =>
  Result.mapError(decodeServiceRaw(input), () => new InvalidProtocolMessageError());

export const decodeShellMessage = (
  input: unknown,
): Result.Result<ShellMessage, InvalidProtocolMessageError> =>
  Result.mapError(decodeShellRaw(input), () => new InvalidProtocolMessageError());

export const decodeLockedPageHostMessage = (
  input: unknown,
): Result.Result<LockedPageHostMessage, InvalidProtocolMessageError> =>
  Result.mapError(decodeLockedPageHostRaw(input), () => new InvalidProtocolMessageError());

export {
  decodeLauncherRequest,
  InvalidLauncherRequestError,
  LauncherAliasInput,
  LauncherDirectoryPath,
  LauncherProjectView,
  LauncherRequest,
  LauncherTagInput,
  NewProjectFolderName,
  PickDirectoryPurpose,
  TemplateName,
} from "./launcherProtocol";
