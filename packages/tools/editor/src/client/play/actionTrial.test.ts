import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineComponent, i32 } from "@takten/ecs";
import { ActionTrial, trialInputs } from "./actionTrial";
import { Timeline } from "./timeline";

const Health = defineComponent("Dummy", { value: i32(100) });
test("trial input and the source survive repeated inspection and a branch", () => {
  const trial = new ActionTrial({
    scene: "arena",
    actor: "hero",
    target: "dummy",
    seed: 9,
    inputs: [
      { step: 3, action: "strike" },
      { step: 7, action: "strike" },
    ],
    fixture: {
      title: "Strike",
      actors: ["hero"],
      targets: ["dummy"],
      scenes: ["arena"],
      actions: ["strike"],
      inputs: [],
      open({ world }) {
        const target = world.spawn();
        world.add(target, Health);
        return {
          prepare(_step, action) {
            if (action)
              world.mutate(target, Health, (h) => {
                h.value -= 20;
              });
            return {};
          },
          observe() {
            return { pose: String(world.getField(target, Health, "value")) };
          },
        };
      },
    },
  });
  const timeline = new Timeline({
    trial,
    inputs: [trial.resource],
    contentHash: "art",
    codeHash: "demo",
  });
  const builder = createApp({ maxEntities: 10, rollback: true })
    .component(Health)
    .use(trial.plugin);
  for (const plugin of timeline.plugins) builder.use(plugin);
  const app = buildTestApp(builder);
  trial.open(app);
  timeline.begin(app);
  try {
    app.stepN(12);
    const end = app.world.stateHash();
    expect(timeline.inputSpans?.map((span) => span.label)).toEqual(["strike", "strike"]);
    expect(trial.get(7)).toEqual({ step: 7, input: "strike", pose: "60" });
    for (let i = 0; i < 2; i++) {
      expect(timeline.seek(2)).toBeNull();
      expect(timeline.seek(12)).toBeNull();
      expect(app.world.stateHash()).toBe(end);
      expect(timeline.divergence).toBeNull();
    }
    timeline.seek(6);
    timeline.beginAttempt();
    timeline.takeOver(
      trialInputs(trial.selection.fixture, [
        { step: 3, action: "strike" },
        { step: 8, action: "strike" },
      ]),
    );
    app.stepN(6);
    expect(trial.get(7)?.pose).toBe("80");
    expect(trial.source(7)?.pose).toBe("60");
    expect(trial.firstChange).toBe(7);
    timeline.returnToOriginal();
    timeline.seek(12);
    expect(app.world.stateHash()).toBe(end);
    expect(trial.get(7)?.pose).toBe("60");
  } finally {
    timeline.dispose();
    app.world.dispose();
  }
});
