import { expect, test } from "bun:test";

import { LoopbackUrl, loopbackOrigin } from "@takten/session/loopback";
import { Result, Schema } from "effect";

import {
  CommandId,
  decodeLauncherRequest,
  decodeLockedPageHostMessage,
  decodeServiceMessage,
  decodeShellMessage,
  PageAction,
  ProjectPath,
} from "./protocol";

const token = "token-0123456789abcdef";
const accepts = (message: unknown) => Result.isSuccess(decodeServiceMessage(message));
const action = (fields: object) => ({ _tag: "Action", action: fields });

test("a service may only be on this computer, with its port and nothing else in the address", () => {
  const at = (url: string) => accepts({ _tag: "Ready", url, token });
  expect(["http://localhost:4310/", "http://127.0.0.1:4310"].filter((url) => !at(url))).toEqual([]);
  expect(loopbackOrigin(Schema.decodeUnknownSync(LoopbackUrl)("http://localhost:4310/"))).toBe(
    "http://localhost:4310",
  );
  const refused = [
    "http://localhost/",
    "http://localhost:80/",
    "https://localhost:4310/",
    "http://localhost:4310/editor",
    "http://localhost:4310/?a",
    "http://localhost:4310/#a",
    "http://user@localhost:4310/",
    "http://localhost:4310@evil.test/",
    "http://localhost.evil.test:4310/",
    "http://192.168.1.2:4310/",
    "views://game/index.html",
    "",
  ];
  expect(refused.filter(at)).toEqual([]);
});

test("files are named by a path inside the project, and never in .git or .takten", () => {
  const decodePath = Schema.decodeUnknownResult(ProjectPath);
  const accepted = [
    "a.png",
    "assets/a b.png",
    ".github/x.yml",
    "engine/config.ts",
    "sub/engine/a.ts",
  ];
  const refused = [
    "",
    ".",
    "..",
    "a/../b",
    "a//b",
    "a/",
    "../outside",
    "/etc/hosts",
    "C:x",
    "C:\\x",
    "a\\b",
    "a:b",
    "a\0b",
    "a\nb",
    "a\rb",
    "a\x1fb",
    "a\x1b[31mb",
    "a\x7fb",
    ".git",
    ".GIT",
    ".git/config",
    ".takten",
    ".takten/cache",
    "sub/.takten/x",
    ".TAKTEN/a",
    "folder/.git/config",
  ];

  expect(accepted.filter((path) => Result.isFailure(decodePath(path)))).toEqual([]);
  expect(refused.filter((path) => Result.isSuccess(decodePath(path)))).toEqual([]);

  for (const _tag of ["Reveal", "Trash"]) {
    const at = (path: string) => accepts(action({ _tag, path }));
    expect(accepted.filter((path) => !at(path))).toEqual([]);
    expect(refused.filter(at)).toEqual([]);
  }
});

test("only https: links without a user name are opened", () => {
  const at = (url: string) => accepts(action({ _tag: "OpenLink", url }));
  expect(at("https://example.com/a?b#c")).toBe(true);
  const refused = [
    "http://example.com/",
    "file:///etc/hosts",
    "javascript:alert(1)",
    "app://x",
    "https://user@example.com/",
    "https://user:pass@example.com/",
  ];
  expect(refused.filter(at)).toEqual([]);
});

test("a message with another tag, another type or one field too many is refused", () => {
  const refused = [
    null,
    "Ready",
    {},
    { _tag: "RunCommand", command: "open ." },
    { _tag: "Unsaved", unsaved: "yes" },
    { _tag: "Unsaved", unsaved: true, more: 1 },
    { _tag: "Saved", complete: true },
    { _tag: "Saved", requestId: 0, complete: true },
    action({ _tag: "OpenLauncher", extra: 1 }),
    action({ _tag: "OpenProject", path: "/" }),
    action({ _tag: "SetProgress", value: 2 }),
    action({ _tag: "SetMenu", items: [{ command: "save", enabled: true, accelerator: "x" }] }),
    action({ _tag: "SetTitle", title: "x".repeat(201), unsaved: false }),
  ];
  expect(accepts(action({ _tag: "OpenLauncher" }))).toBe(true);
  expect(refused.filter(accepts)).toEqual([]);
  expect(Result.isFailure(decodeShellMessage({ _tag: "MenuClicked", command: "a b" }))).toBe(true);
  expect(Result.isFailure(decodeShellMessage({ _tag: "Save" }))).toBe(true);
  expect(Result.isFailure(decodeShellMessage({ _tag: "Save", requestId: 0 }))).toBe(true);
  expect(Result.isSuccess(decodeShellMessage({ _tag: "Save", requestId: 1 }))).toBe(true);
});

test("the error for a refused message does not repeat its token", () => {
  const cases = [
    { _tag: "Ready", url: "http://evil.test/", token, more: 1 },
    { _tag: "Ready", url: "http://localhost:1/", token: `${token}!` },
    { _tag: "Ready", url: "http://localhost:1/", token, [token]: 1 },
    { _tag: token },
  ];
  for (const input of cases) {
    const refused = decodeServiceMessage(input);
    expect(Result.isFailure(refused) && !String(refused.failure).includes(token)).toBe(true);
  }
});

test("launcher protocol accepts only the narrow allowlist and rejects command, file, URL, traversal, and excess payloads without leaking secrets", () => {
  const acceptsLauncher = (input: unknown) => Result.isSuccess(decodeLauncherRequest(input));

  expect(
    [
      { _tag: "ListProjects" },
      { _tag: "PickDirectory", purpose: "scan" },
      { _tag: "ScanDirectory" },
      { _tag: "ScanDirectory", directory: "/Users/dev/Projects" },
      { _tag: "CreateProject", name: "my-game", template: "blank", openAfterCreate: true },
      { _tag: "ImportProject", directory: "/Users/dev/Projects/my-game" },
      { _tag: "OpenProject", canonicalDir: "/Users/dev/Projects/my-game" },
      { _tag: "TogglePin", canonicalDir: "/Users/dev/Projects/my-game" },
      { _tag: "SetTags", canonicalDir: "/Users/dev/Projects/my-game", tags: ["2d", "pixel"] },
      { _tag: "SetAlias", canonicalDir: "/Users/dev/Projects/my-game", alias: "Pixel Quest" },
      { _tag: "SetAlias", canonicalDir: "/Users/dev/Projects/my-game", alias: null },
      { _tag: "RevokeTrust", canonicalDir: "/Users/dev/Projects/my-game" },
      { _tag: "RemoveFromList", canonicalDir: "/Users/dev/Projects/my-game" },
      { _tag: "RebindMissingProject", canonicalDir: "/Users/dev/Projects/my-game" },
      { _tag: "RevealInFolder", canonicalDir: "/Users/dev/Projects/my-game" },
    ].filter((msg) => !acceptsLauncher(msg)),
  ).toEqual([]);

  const refusedLauncher = [
    null,
    {},
    { _tag: "RunCommand", command: "rm -rf /" },
    { _tag: "Exec", argv: ["sh", "-c", "id"] },
    { _tag: "ReadFile", path: "/etc/passwd" },
    { _tag: "WriteFile", path: "/tmp/x", content: "1" },
    { _tag: "Trash", path: "/Users/dev/Projects/my-game" },
    { _tag: "OpenLink", url: "https://example.com" },
    { _tag: "OpenExternal", url: "file:///Applications/Calculator.app" },
    { _tag: "ListProjects", extra: 1 },
    { _tag: "OpenProject", canonicalDir: "relative/path" },
    { _tag: "OpenProject", canonicalDir: "/Users/dev/../etc/passwd" },
    { _tag: "OpenProject", canonicalDir: "file:///Users/dev/Projects/my-game" },
    { _tag: "OpenProject", canonicalDir: "/Users/dev/Projects/my-game\0evil" },
    { _tag: "CreateProject", name: "../escape" },
    { _tag: "CreateProject", name: "a/b" },
    { _tag: "CreateProject", name: ".hidden" },
    { _tag: "CreateProject", name: "bad:name" },
    { _tag: "CreateProject", name: "trailing." },
    { _tag: "CreateProject", name: "my-game", template: "../evil" },
    { _tag: "SetTags", canonicalDir: "/Users/dev/game", tags: ["ok\nnewline"] },
  ];
  expect(refusedLauncher.filter(acceptsLauncher)).toEqual([]);

  for (const secretProbe of [
    { _tag: token, secret: token },
    { _tag: "OpenProject", canonicalDir: token },
    { _tag: "ListProjects", [token]: token },
  ]) {
    const res = decodeLauncherRequest(secretProbe);
    expect(Result.isFailure(res) && !String(res.failure).includes(token)).toBe(true);
  }

  expect(Result.isSuccess(decodeLockedPageHostMessage({ _tag: "OpenLauncher" }))).toBe(true);
  for (const invalidHostMsg of [
    null,
    "OpenLauncher",
    {},
    { _tag: "OpenLauncher", extra: 1 },
    { _tag: "OpenProject" },
    { _tag: "RunCommand", command: "id" },
    { _tag: token },
  ]) {
    const res = decodeLockedPageHostMessage(invalidHostMsg);
    expect(Result.isFailure(res) && !String(res.failure).includes(token)).toBe(true);
  }
});

test("LockedPageHostMessage validates sandboxed window drag messages and rejects unexpected or invalid payloads", () => {
  const acceptsHost = (msg: unknown) => Result.isSuccess(decodeLockedPageHostMessage(msg));

  expect(
    [
      { _tag: "StartWindowDrag" },
      { _tag: "StartWindowDrag", mouseDownTimestamp: 0 },
      { _tag: "StartWindowDrag", mouseDownTimestamp: 1700000000000.5 },
      { _tag: "StartWindowDrag", clickCount: 1 },
      { _tag: "StartWindowDrag", clickCount: 8 },
      { _tag: "StartWindowDrag", mouseDownTimestamp: 12345.67, clickCount: 2 },
      { _tag: "StopWindowDrag" },
      { _tag: "WindowMinimize" },
      { _tag: "WindowToggleMaximize" },
      { _tag: "WindowClose" },
    ].filter((msg) => !acceptsHost(msg)),
  ).toEqual([]);

  expect(
    [
      { _tag: "StartWindowDrag", windowId: "main" },
      { _tag: "StartWindowDrag", extra: true },
      { _tag: "StartWindowDrag", clickCount: 0 },
      { _tag: "StartWindowDrag", clickCount: 9 },
      { _tag: "StartWindowDrag", clickCount: 1.5 },
      { _tag: "StartWindowDrag", mouseDownTimestamp: -1 },
      { _tag: "StartWindowDrag", mouseDownTimestamp: Number.NaN },
      { _tag: "StartWindowDrag", mouseDownTimestamp: Number.POSITIVE_INFINITY },
      { _tag: "StartWindowDrag", mouseDownTimestamp: Number.NEGATIVE_INFINITY },
      { _tag: "StopWindowDrag", extra: 1 },
      { _tag: "WindowMinimize", windowId: 1 },
      { _tag: "WindowMinimize", extra: true },
      { _tag: "WindowToggleMaximize", windowId: "main" },
      { _tag: "WindowToggleMaximize", force: true },
      { _tag: "WindowClose", windowId: 1 },
      { _tag: "WindowClose", immediate: true },
    ].filter(acceptsHost),
  ).toEqual([]);
});

test("PageAction validates SetTitlebarMetrics barHeight bounds and integer constraint", () => {
  const decodePageAction = Schema.decodeUnknownResult(PageAction, { onExcessProperty: "error" });
  const acceptsPageAction = (msg: unknown) => Result.isSuccess(decodePageAction(msg));

  expect(
    [
      { _tag: "SetTitlebarMetrics", barHeight: 24 },
      { _tag: "SetTitlebarMetrics", barHeight: 36 },
      { _tag: "SetTitlebarMetrics", barHeight: 40 },
      { _tag: "SetTitlebarMetrics", barHeight: 80 },
    ].filter((msg) => !acceptsPageAction(msg) || !accepts(action(msg))),
  ).toEqual([]);

  expect(
    [
      { _tag: "SetTitlebarMetrics" },
      { _tag: "SetTitlebarMetrics", barHeight: 23 },
      { _tag: "SetTitlebarMetrics", barHeight: 81 },
      { _tag: "SetTitlebarMetrics", barHeight: 36.5 },
      { _tag: "SetTitlebarMetrics", barHeight: 36, extra: 1 },
    ].filter((msg) => acceptsPageAction(msg) || accepts(action(msg))),
  ).toEqual([]);
});

test("CommandId accepts unified desktop and editor command IDs", () => {
  const decodeCommandId = Schema.decodeUnknownResult(CommandId);
  const unifiedCommands = [
    "navigate.back",
    "navigate.forward",
    "edit.undo",
    "edit.redo",
    "view.zoomIn",
    "view.zoomOut",
    "view.zoomReset",
    "code.quickOpen",
    "code.search",
    "window.closeTab",
    "window.closeWindow",
    "app.about",
  ];

  expect(unifiedCommands.filter((command) => Result.isFailure(decodeCommandId(command)))).toEqual(
    [],
  );
  expect(
    unifiedCommands.filter((command) =>
      Result.isFailure(decodeShellMessage({ _tag: "MenuClicked", command })),
    ),
  ).toEqual([]);
});
