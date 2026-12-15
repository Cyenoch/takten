import { definePlugin } from "@takten/tools-host/plugins";
import { Effect, Layer } from "effect";

import { EditorServiceKey } from "../editor";
import { t } from "../messages";
import { PlayServiceKey } from "../play/plugin";
import type { ConsoleLog } from "./log";
import { ConsoleBadge, ConsolePanel } from "./panel";

/** What the editor, the edit view and the running game have logged. */
export const createConsolePlugin = (log: ConsoleLog) =>
  definePlugin({
    name: "editor-console",
    requires: [EditorServiceKey, PlayServiceKey],
    layer: () =>
      Layer.effectDiscard(
        Effect.gen(function* () {
          const editor = yield* EditorServiceKey;
          const play = yield* PlayServiceKey;
          yield* Effect.acquireRelease(
            Effect.sync(() => log.state.subscribe(() => editor.workspace.look())),
            (stop) => Effect.sync(stop),
          );
          yield* editor.panel(
            {
              id: "console",
              title: t.console.title,
              icon: { path: "M2.5 3.5h11v9h-11zM5 6.5 7 8 5 9.5M8.5 10h2.5" },
              area: "bottom",
              order: 1,
              render: () => <ConsolePanel log={log} play={play} />,
              ownScroll: true,
              empty: () => log.state.state.entries.length === 0,
              badge: () => <ConsoleBadge log={log} />,
            },
            "editor-console",
          );
        }),
      ),
  });
