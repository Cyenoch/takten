import type { App, Plugin } from "@takten/core";
import type { PlatformApi } from "@takten/platform";
import {
  Box,
  Column,
  For,
  Row,
  Scroll,
  signal,
  Switch,
  Text,
  UiApi,
  type UiChild,
} from "@takten/ui";
import { Button } from "@takten/ui-kit";

import { copyText } from "./host";
import { ROOM, roomInput } from "./load";
import type { Request } from "./person";
import { createRun, type CheckRun } from "./run";

const PAD_FLASH_SECONDS = 0.08;

function Pad({ onPad }: { readonly onPad: () => void }): UiChild {
  const lit = signal(false);
  return Box({
    width: 160,
    height: 120,
    radius: "md",
    background: () => (lit() ? "accent" : "neutral"),
    onPointerDown: () => {
      lit.set(true);
      setTimeout(() => lit.set(false), PAD_FLASH_SECONDS * 1000);
      onPad();
    },
  });
}

const Question = ({ text, answers, onPad, answer }: Request): UiChild =>
  Column(
    {
      width: "100%",
      maxWidth: 560,
      enter: false,
      exit: false,
      gap: "lg",
      align: "center",
      padding: "lg",
      radius: "lg",
      background: "surface",
    },
    [
      Text(text, { width: "100%", fontSize: "lg", textAlign: "center" }),
      onPad ? Pad({ onPad }) : null,
      Row(
        { gap: "md", wrap: true, justify: "center" },
        answers.map((label, index) =>
          Button({ label, size: "lg", onPress: () => answer(index) }, label),
        ),
      ),
    ],
  );

function Report({ text }: { readonly text: string }): UiChild {
  const label = signal("Copy report");
  const copy = () => {
    copyText(text).then(
      () => label.set("Copied"),
      // The text is on the screen too.
      (error: unknown) =>
        label.set(
          `Copy failed, take a screenshot: ${error instanceof Error ? error.message : error}`,
        ),
    );
  };
  return Column(
    { width: "100%", height: "100%", padding: "md", gap: "sm", background: "surface" },
    [
      Row({ gap: "md" }, [Button({ variant: "primary", onPress: copy }, () => label())]),
      Scroll(
        { grow: 1, width: "100%" },
        text
          .split("\n")
          .map((line) =>
            Text(line, { fontSize: 11, color: line.startsWith("FAIL") ? "danger" : "text" }),
          ),
      ),
    ],
  );
}

type Page = "battle" | "start" | "question" | "running" | "report";

function Screen(run: CheckRun, app: App): UiChild {
  const battle = signal(false);
  const switchRoom = () => {
    battle.set(!battle());
    roomInput.send(app.world, battle() ? ROOM.battle : ROOM.empty);
  };
  const page = (): Page => {
    if (battle()) return "battle";
    if (run.report() !== undefined) return "report";
    if (run.person.request() !== undefined) return "question";
    return run.current() === undefined ? "start" : "running";
  };
  return Box({ width: "100%", height: "100%", padding: "md", align: "center", justify: "center" }, [
    Switch(page, {
      battle: () => Button({ focusId: "room", onPress: switchRoom }, "Leave battle"),
      start: () =>
        Column({ gap: "md", align: "center" }, [
          Button({ variant: "primary", size: "lg", onPress: () => run.start() }, "Start checks"),
          Button({ focusId: "soak", onPress: () => run.soak() }, "20 rooms · 10 min"),
          Button({ focusId: "room", onPress: switchRoom }, "Enter battle"),
        ]),
      question: () =>
        // A new one for every question, also if two follow each other.
        For(
          () => [run.person.request()].filter((request) => request !== undefined),
          (request) => Question(request()),
          { by: (request) => request.text },
        ),
      running: () =>
        Box(
          { background: "surface", radius: "md", padding: "sm", maxWidth: "100%" },
          Text(() => run.current() ?? "", { color: "text", textAlign: "center" }),
        ),
      report: () => Report({ text: run.report() ?? "" }),
    }),
  ]);
}

export const viewPlugin = (platform: PlatformApi): Plugin => ({
  name: "check.view",
  requires: ["ui", "check.display"],
  build(b) {
    b.startup((app: App) => {
      const run = createRun(app, platform);
      app.get(UiApi).mount(() => Screen(run, app));
    });
  },
});
