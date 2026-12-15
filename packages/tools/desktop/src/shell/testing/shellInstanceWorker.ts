import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";

import { startApp } from "../app";
import { runEditorShell } from "../editorShell";
import { Native } from "../native";
import { startService } from "../service";
import { mutateLauncherStateLocked, revokeTrustedProject } from "../state";
import { fakeNative } from "./fakeNative";

const [mode, configDir, stateFile, projectDir, statusFile] = process.argv.slice(2);

if (!mode || !configDir || !stateFile || !projectDir || !statusFile) {
  process.exit(2);
}

const writeStatus = (payload: unknown): void => {
  const tmp = `${statusFile}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload)}\n`);
  // Atomic status publication on the same directory.
  Bun.spawnSync(["mv", "-f", tmp, statusFile]);
};

if (mode === "host-active") {
  const shell = fakeNative({
    platform: "linux",
    configDir,
    ask: () => true,
  });

  const serviceFixture = join(import.meta.dir, "service.ts");
  startApp(
    shell.native,
    runEditorShell({
      pendingOpenUrls: [],
      initialPaths: [projectDir],
      stateFile,
      trustWatchIntervalMs: 30,
      startProjectService: () =>
        startService([process.execPath, "--no-install", serviceFixture, "works"], {
          cwd: import.meta.dir,
        }),
    }),
  );

  let reportedOpened = false;
  let helperPid = -1;
  const monitor = setInterval(() => {
    const win = shell.windows[0];
    if (!reportedOpened && win !== undefined) {
      const parsedPid = Number(win.title);
      if (Number.isInteger(parsedPid) && parsedPid > 0) {
        reportedOpened = true;
        helperPid = parsedPid;
        writeStatus({
          phase: "opened",
          helperPid,
          windowCount: shell.windows.filter((w) => w.isOpen).length,
        });
      }
    }

    if (shell.exitCodes.length > 0) {
      clearInterval(monitor);
      writeStatus({
        phase: "revoked_stopped",
        helperPid,
        exitCode: shell.exitCodes[0] ?? 0,
        openWindowCount: shell.windows.filter((w) => w.isOpen).length,
        calls: shell.windows[0]?.calls ?? [],
        asks: shell.questions,
      });
      process.exit(shell.exitCodes[0] ?? 0);
    }
  }, 5);
} else if (mode === "revoker") {
  const shell = fakeNative({
    platform: "linux",
    configDir,
  });

  startApp(
    shell.native,
    Effect.gen(function* () {
      const native = yield* Native;
      yield* mutateLauncherStateLocked(
        stateFile,
        (disk) => revokeTrustedProject(disk, projectDir),
        { allowedConfigRoot: configDir },
      );
      writeStatus({ phase: "revoked_persisted" });
      native.quit(0);
    }),
  );

  const waitQuit = setInterval(() => {
    if (shell.exitCodes.length > 0) {
      clearInterval(waitQuit);
      process.exit(shell.exitCodes[0] ?? 0);
    }
  }, 2);
} else {
  process.exit(3);
}
