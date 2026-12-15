import { describe, expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineI18n, i18nPlugin } from "@takten/i18n";
import { compileCatalog } from "@takten/i18n/compiler";
import { Effect } from "effect";

import {
  Text,
  Text2D,
  Typewriter,
  TypewriterFinished,
  fixedGlyphs,
  layoutText2D,
  setMessage,
  textPlugin,
} from "./index";

const Texts = defineI18n<{ "npc.greet": { readonly name: string | number } }>()({
  source: "en",
  catalog: compileCatalog({ "npc.greet": "Welcome back to the nest, {name}!" }),
  locales: { zh: "@locale/zh.json" },
});
const files = {
  fetchText: () =>
    Effect.succeed(JSON.stringify(compileCatalog({ "npc.greet": "{name}，欢迎回来！" }))),
};

async function player(locale: "en" | "zh") {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 64 })
      .use(assetsPlugin)
      .use(textPlugin({ glyphs: fixedGlyphs, messages: Texts }))
      .use(i18nPlugin(Texts, { files })),
  );
  await app.get(Texts).setLocale(locale);
  const e = app.world.spawn();
  app.world.add(e, Text2D, { visibleRatio: 0 });
  app.world.add(e, Typewriter, { duration: 1 });
  setMessage(app.world, e, "npc.greet", { name: "蛋蛋" });
  return { app, e, finished: finishedSteps(app) };
}

function finishedSteps(app: App): number[] {
  const steps: number[] = [];
  app.onStepEvent(TypewriterFinished, () => steps.push(app.world.tick));
  return steps;
}

const shown = (app: App, e: EntityId): string =>
  app.world.read(e, Text2D, (t) => layoutText2D(app.get(Text), app.world, t)).text;

describe("message keys", () => {
  test("players in different languages keep the same state and each read their own", async () => {
    const en = await player("en");
    const zh = await player("zh");
    expect(shown(en.app, en.e)).toBe("Welcome back to the nest, 蛋蛋!");
    expect(shown(zh.app, zh.e)).toBe("蛋蛋，欢迎回来！");

    for (let step = 0; step < 90; step++) {
      if (step === 30) {
        // Halfway through the reveal, longer than the Chinese text and shorter than the English one.
        const version = zh.app.get(Text).version;
        await zh.app.get(Texts).setLocale("en");
        expect(zh.app.get(Text).version).not.toBe(version);
        expect(shown(zh.app, zh.e)).toBe("Welcome back to the nest, 蛋蛋!");
      }
      en.app.step();
      zh.app.step();
      expect(zh.app.world.stateHash()).toBe(en.app.world.stateHash());
    }
    expect(en.finished).toHaveLength(1);
    expect(zh.finished).toEqual(en.finished);
  });

  test("a typewriter on a message needs a duration", async () => {
    const { app, e } = await player("en");
    app.world.setField(e, Typewriter, "duration", 0);
    expect(() => app.step()).toThrow("needs a duration");
  });
});
