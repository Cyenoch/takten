import * as stylex from "@stylexjs/stylex";
import { useEffect } from "react";

import type { GitDiffMode, GitFileEntry, GitFileStatus } from "../../git";
import { Button, FileIcon, Icon, IconButton, PanelToolbar, shared } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { useEditor } from "../hooks";
import { revealFocusedUnderSticky } from "../panels/problems";
import { useStore } from "../store";
import { useCodeBridge } from "./context";

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
  },
  header: {
    justifyContent: "space-between",
    fontSize: size.small,
  },
  branch: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
    fontWeight: font.strong,
    color: color.ink,
  },
  headHash: {
    flexShrink: 0,
    paddingInline: space.xs,
    borderRadius: radius.sm,
    backgroundColor: color.field,
    color: color.muted,
    fontFamily: font.code,
    fontSize: "10px",
  },
  list: {
    flex: "1 1 0",
    minHeight: 0,
    overflowY: "auto",
    scrollPaddingTop: `calc(${size.row} + 2px)`,
    paddingBottom: space.s,
  },
  section: {
    position: "sticky",
    top: 0,
    zIndex: 2,
    backgroundColor: color.panel,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    paddingInline: space.l,
    paddingBlock: space.s,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    height: size.row,
    marginInline: space.s,
    paddingInline: space.m,
    borderRadius: radius.control,
    cursor: "default",
    userSelect: "none",
    fontSize: size.text,
    color: color.ink,
    ":hover": {
      backgroundColor: color.hover,
    },
  },
  rowActive: {
    backgroundColor: color.accentSoft,
  },
  statusBadge: {
    flexShrink: 0,
    width: 14,
    textAlign: "center",
    fontFamily: font.code,
    fontWeight: font.strong,
    fontSize: size.small,
  },
  statusAdded: { color: color.success },
  statusModified: { color: color.warning },
  statusDeleted: { color: color.error },
  empty: {
    padding: space.l,
    color: color.muted,
    fontSize: size.small,
  },
  errorBox: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: space.s,
    padding: space.l,
    color: color.error,
    fontSize: size.small,
  },
});

function statusLetter(status: GitFileStatus): string {
  switch (status) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "untracked":
      return "U";
    case "conflicted":
      return "!";
    case "modified":
      return "M";
  }
}

function statusStyle(status: GitFileStatus) {
  if (status === "added" || status === "untracked") return styles.statusAdded;
  if (status === "deleted" || status === "conflicted") return styles.statusDeleted;
  return styles.statusModified;
}

function basenameOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

/** Strictly read-only Git status panel opening Monaco `DiffEditor` on click. */
export function GitPanel() {
  const editor = useEditor();
  const bridge = useCodeBridge();
  const { gitStatus, activeDiff } = useStore(bridge.store, (s) => s);

  useEffect(() => {
    if (gitStatus.kind === "idle") {
      void bridge.refreshGitStatus();
    }
  }, [bridge, gitStatus.kind]);

  const gitLoading = gitStatus.kind === "loading";
  const gitState =
    gitStatus.kind === "ready"
      ? gitStatus.repo
      : gitStatus.kind === "loading" || gitStatus.kind === "error"
        ? (gitStatus.previous ?? null)
        : null;

  const openDiff = (entry: GitFileEntry, mode: GitDiffMode) => {
    void editor.attempt(bridge.openGitDiff(entry.path, mode));
  };

  const renderGroup = (title: string, entries: readonly GitFileEntry[], mode: GitDiffMode) => {
    if (entries.length === 0) return null;
    return (
      <section key={mode}>
        <div
          data-sticky-header="true"
          {...stylex.props(styles.section)}
        >{`${title} (${entries.length})`}</div>
        {entries.map((entry) => {
          const isSelected = activeDiff?.file === entry.path && activeDiff.mode === mode;
          return (
            <div
              key={`${mode}:${entry.path}`}
              role="button"
              tabIndex={0}
              title={entry.origPath ? `${entry.origPath} -> ${entry.path}` : entry.path}
              onClick={() => openDiff(entry, mode)}
              onKeyDown={(ev) => {
                if (ev.key === "Enter" || ev.key === " ") {
                  ev.preventDefault();
                  openDiff(entry, mode);
                }
              }}
              {...stylex.props(styles.row, isSelected && styles.rowActive)}
            >
              <FileIcon path={entry.path} size={14} />
              <span {...stylex.props(shared.grow, shared.ellipsis)}>{basenameOf(entry.path)}</span>
              <span {...stylex.props(shared.muted, shared.ellipsis)}>{entry.path}</span>
              <span {...stylex.props(styles.statusBadge, statusStyle(entry.status))}>
                {statusLetter(entry.status)}
              </span>
            </div>
          );
        })}
      </section>
    );
  };

  const branchLabel =
    gitState?.kind === "ready"
      ? (gitState.branch ?? (gitState.head ? "Detached HEAD" : "No commits"))
      : "Source Control";

  return (
    <div {...stylex.props(styles.root)}>
      <PanelToolbar label="Source Control" style={[shared.panelBar, styles.header]}>
        <div {...stylex.props(styles.branch)}>
          <Icon name="git" size={14} />
          <span {...stylex.props(shared.ellipsis)}>{branchLabel}</span>
          {gitState?.kind === "ready" && gitState.head && (
            <span {...stylex.props(styles.headHash)}>{gitState.head}</span>
          )}
        </div>
        <IconButton
          icon="reset"
          label="Refresh Git status"
          disabled={gitLoading}
          onClick={() => void bridge.refreshGitStatus()}
        />
      </PanelToolbar>

      {gitStatus.kind === "error" ? (
        <div role="alert" {...stylex.props(styles.errorBox)}>
          <span>{`Failed to read Git status: ${gitStatus.message}`}</span>
          <Button look="quiet" onClick={() => void bridge.refreshGitStatus()}>
            Retry
          </Button>
        </div>
      ) : gitState === null ? (
        <div {...stylex.props(styles.empty)}>
          {gitLoading ? "Loading Git status..." : "Waiting to refresh"}
        </div>
      ) : gitState.kind === "no-git-binary" ? (
        <div {...stylex.props(styles.empty)}>
          Git command not found; read-only Git panel is unavailable
        </div>
      ) : gitState.kind === "not-a-repo" ? (
        <div {...stylex.props(styles.empty)}>Current directory is not a Git repository</div>
      ) : gitState.kind === "outside-worktree" ? (
        <div {...stylex.props(styles.empty)}>
          Project is inside a parent repository; cross-root Git access is disabled
        </div>
      ) : gitState.kind === "error" ? (
        <div role="alert" {...stylex.props(styles.errorBox)}>
          <span>{`Failed to read Git status: ${gitState.message}`}</span>
          <Button look="quiet" onClick={() => void bridge.refreshGitStatus()}>
            Retry
          </Button>
        </div>
      ) : gitState.staged.length === 0 &&
        gitState.unstaged.length === 0 &&
        gitState.untracked.length === 0 ? (
        <div {...stylex.props(styles.empty)}>Working tree clean; no changes</div>
      ) : (
        <div
          role="list"
          aria-label="Git changed files"
          {...stylex.props(styles.list)}
          onFocusCapture={(event) => revealFocusedUnderSticky(event.currentTarget, event.target)}
        >
          {renderGroup("Staged Changes", gitState.staged, "staged-vs-head")}
          {renderGroup("Working Tree Changes", gitState.unstaged, "working-vs-staged")}
          {renderGroup("Untracked Files", gitState.untracked, "working-vs-head")}
          {gitState.truncated && (
            <div {...stylex.props(styles.empty)}>Too many changed files; output truncated</div>
          )}
        </div>
      )}
    </div>
  );
}
