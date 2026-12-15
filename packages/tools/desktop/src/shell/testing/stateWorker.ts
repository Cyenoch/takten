import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";

import { startApp } from "../app";
import { Native } from "../native";
import {
  mutateLauncherStateLocked,
  revokeTrustedProject,
  setProjectTags,
  togglePinProject,
  withWindowFrame,
} from "../state";
import { fakeNative } from "./fakeNative";

const [mode, configDir, stateFile, projA, projB, readyFile, goFile] = process.argv.slice(2);

if (!mode || !configDir || !stateFile || !projA || !projB || !readyFile || !goFile) {
  process.exit(2);
}

writeFileSync(readyFile, "ready");
const deadline = Date.now() + 5_000;
while (!existsSync(goFile)) {
  if (Date.now() > deadline) process.exit(3);
  Bun.sleepSync(1);
}

const storageOpts = { allowedConfigRoot: configDir };
const shell = fakeNative({ configDir });

startApp(
  shell.native,
  Effect.gen(function* () {
    const native = yield* Native;
    if (mode === "revoke-and-tag") {
      for (let i = 0; i < 10; i++) {
        yield* mutateLauncherStateLocked(
          stateFile,
          (disk) => {
            const revoked = revokeTrustedProject(disk, projA);
            const currentTags = revoked.projects.find((p) => p.canonicalDir === projA)?.tags ?? [];
            return setProjectTags(revoked, projA, [...currentTags, `revoker-${i}`]);
          },
          storageOpts,
        );
      }
    } else if (mode === "frames-and-pins") {
      for (let i = 0; i < 12; i++) {
        yield* mutateLauncherStateLocked(
          stateFile,
          (disk) => {
            let next = withWindowFrame(disk, projB, {
              x: 100 + i,
              y: 200 + i,
              width: 1200,
              height: 800,
            });
            const bEntry = next.projects.find((p) => p.canonicalDir === projB);
            if (!bEntry?.pinned) {
              next = togglePinProject(next, projB);
            }
            const currentTags = bEntry?.tags ?? [];
            return setProjectTags(next, projB, [...currentTags, `workerB-${i}`]);
          },
          storageOpts,
        );
      }
    } else {
      return yield* Effect.fail(new Error(`unknown mode: ${mode}`));
    }
    writeFileSync(join(configDir, `.done-${mode}`), "ok");
    native.quit(0);
  }),
);

// Observe exit codes pushed into `shell.exitCodes` and terminate the worker process cleanly.
const checkDone = setInterval(() => {
  if (shell.exitCodes.length > 0) {
    clearInterval(checkDone);
    process.exit(shell.exitCodes[0] ?? 0);
  }
}, 2);
