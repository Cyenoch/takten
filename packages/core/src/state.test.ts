import { expect, test } from "bun:test";

import { createApp, currentState, defineState, inState, onEnter, onExit, setState } from "./index";
import { statePlugin } from "./state";
import { buildTestApp } from "./testing";

test("state transitions run exit then enter once, and gate systems by state", () => {
  const Game = defineState("Game", ["menu", "playing"], "menu");
  const log: string[] = [];
  const app = buildTestApp(
    createApp()
      .use(statePlugin(Game))
      .use({
        name: "probe",
        build(b) {
          onEnter(b, Game, "menu", "enterMenu", () => () => log.push("enter menu"));
          onExit(b, Game, "menu", "exitMenu", () => () => log.push("exit menu"));
          onEnter(b, Game, "playing", "enterPlaying", () => () => log.push("enter playing"));
          b.system(
            "update",
            "tick",
            inState(Game, "playing", () => () => log.push("tick")),
          );
        },
      }),
  );
  app.step();
  app.step();
  setState(app, Game, "playing");
  expect(currentState(app, Game)).toBe("menu");
  app.step();
  app.step();
  expect(currentState(app, Game)).toBe("playing");
  expect(log).toEqual(["enter menu", "exit menu", "enter playing", "tick", "tick"]);
});

test("restoring to step 0 enters the initial state again and replays to the same hash", () => {
  const Game = defineState("Game", ["menu", "playing"], "menu");
  let entered = 0;
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(statePlugin(Game))
      .use({
        name: "probe",
        build(b) {
          onEnter(b, Game, "menu", "enterMenu", () => () => entered++);
        },
      }),
  );
  const start = app.world.snapshot();
  app.stepN(3);
  const hash = app.world.stateHash();
  app.world.restore(start);
  app.stepN(3);
  expect(entered).toBe(2);
  expect(app.world.stateHash()).toBe(hash);
});
