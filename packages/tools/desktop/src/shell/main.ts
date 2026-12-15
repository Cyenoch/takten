import events from "electrobun/main/events";

import { startApp } from "./app";
import { runEditorShell } from "./editorShell";
import { electrobun } from "./electrobun";
import { startService } from "./service";
import {
  coldLaunchOpenUrls,
  recordColdLaunchOpenUrl,
  resolveEditorServiceEntry,
  resolveInitialProjectPaths,
  subscribeColdLaunchOpenUrl,
} from "./state";

// Cold-launch `open-url` invariant (docs/plans/electrobun.md §3.4):
// Very first executable statement after static imports; zero top-level `await`.
events.on("open-url", recordColdLaunchOpenUrl);

const editorServiceEntry = resolveEditorServiceEntry(import.meta.url, {
  envOverride: process.env.TAKTEN_EDITOR_SERVICE,
});
const initialPaths = resolveInitialProjectPaths(process.argv, process.env.TAKTEN_PROJECT_DIR);
delete process.env.TAKTEN_PROJECT_DIR;

startApp(
  electrobun,
  runEditorShell({
    pendingOpenUrls: coldLaunchOpenUrls,
    onOpenUrl: subscribeColdLaunchOpenUrl,
    initialPaths,
    startProjectService: (projectDir) =>
      startService([process.execPath, "--no-install", editorServiceEntry, projectDir], {
        cwd: projectDir,
      }),
  }),
);
