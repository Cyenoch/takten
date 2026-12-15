import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Target } from "@takten/tools-host";
import { convert } from "fontverter";
import { Blob as HarfBuzzBlob, Face } from "harfbuzzjs";

import { testProjects } from "./project";

const newProject = testProjects();

setDefaultTimeout(60_000);

/** ASCII, some punctuation and 蛋的羁绊开始游戏设置音量昵称张三李四年月日上午下时分秒, of ZCOOL KuaiLe (OFL). */
const FONT = await Bun.file(join(import.meta.dir, "fixtures/zcool-kuaile-subset.ttf")).bytes();

const ENGLISH = {
  "menu.start": "Start",
  "hud.eggs": "{count, plural, one {# egg} other {# eggs}}",
  "save.at": "Saved {at, date, long}",
};

const CHINESE = {
  "menu.start": "开始游戏",
  "hud.eggs": "{count, plural, other {# 蛋}}",
  "save.at": "{at, date, long}",
};

const label = (text: string, font?: string) =>
  JSON.stringify({
    entities: {
      title: { Transform2D: {}, Text2D: { text, ...(font && { font }) } },
    },
  });

const USE = "@takten/media/fonts";

const project = (
  name: string,
  config: object,
  files: Readonly<Record<string, string | Uint8Array>> = {},
  i18nExtra: Record<string, unknown> = {},
) =>
  newProject(
    name,
    { use: USE, config },
    {
      "takten.json": JSON.stringify({
        name,
        i18n: {
          dir: "locales",
          source: "en",
          locales: ["zh-CN"],
          ...i18nExtra,
        },
        plugins: [{ use: USE, config }],
      }),
      "locales/en.messages": JSON.stringify(ENGLISH),
      "locales/zh-CN.messages": JSON.stringify(CHINESE),
      "assets/body.ttf": FONT,
      ...files,
    },
  );

async function characters(font: Uint8Array): Promise<string> {
  const sfnt = await convert(Buffer.from(font), "sfnt");
  const face = new Face(new HarfBuzzBlob(new Uint8Array(sfnt).buffer));
  return String.fromCodePoint(...face.collectUnicodes());
}

async function builtFont(
  { run, root }: Awaited<ReturnType<typeof project>>,
  target: Target,
  font: string,
): Promise<Uint8Array> {
  const { outDir, files } = await run(target);
  const file = files.find((f) => f.asset === font);
  if (!file) throw new Error(`no ${font} in the build of ${root}`);
  return Bun.file(join(outDir, file.path)).bytes();
}

describe("font subsets", () => {
  test("have every character of messages, dates, scenes and player input, and no others", async () => {
    const built = await project(
      "complete",
      { fonts: [{ input: ["names.txt"] }] },
      { "scenes/main.scene": label("羁绊"), "names.txt": "张三" },
    );
    const ttf = await builtFont(built, "wechat", "body.ttf");
    // TrueType, which is all that mini games read.
    expect([...ttf.subarray(0, 4)]).toEqual([0, 1, 0, 0]);
    const kept = await characters(ttf);
    for (const character of "Start0123456789开始游戏蛋年月日羁绊张三…")
      expect(kept).toContain(character);
    for (const character of "设置音量李四") expect(kept).not.toContain(character);

    const woff2 = await builtFont(built, "web", "body.ttf");
    expect(new TextDecoder().decode(woff2.subarray(0, 4))).toBe("wOF2");
    expect([...(await characters(woff2))].sort()).toEqual([...kept].sort());
    expect(woff2.length).toBeLessThan(ttf.length);
  });

  test("targetOverlays characters are included only in their target's font subset and raw overlays never leak", async () => {
    const built = await project(
      "overlay-subset",
      {},
      {
        "locales/wechat.zh-CN.messages": JSON.stringify({
          "menu.start": "开始设置音量",
        }),
      },
      {
        targetOverlays: {
          wechat: { "zh-CN": "locales/wechat.zh-CN.messages" },
        },
      },
    );
    const wechatReport = await built.run("wechat");
    const wechatFile = wechatReport.files.find((f) => f.asset === "body.ttf")!;
    const wechatChars = await characters(
      await Bun.file(join(wechatReport.outDir, wechatFile.path)).bytes(),
    );
    expect(wechatChars).toContain("设");
    expect(wechatChars).toContain("置");
    expect(wechatChars).toContain("音");
    expect(wechatChars).toContain("量");
    expect(
      wechatReport.files.some(
        (f) => f.path.includes("messages.json") || f.path.includes("wechat."),
      ),
    ).toBe(false);

    const webChars = await characters(await builtFont(built, "web", "body.ttf"));
    expect(webChars).not.toContain("设");
    expect(webChars).not.toContain("量");
  });

  test("a message with a character the font lacks fails the build with the key and the character", async () => {
    const { run } = await project(
      "missing-message",
      {},
      { "locales/zh-CN.messages": JSON.stringify({ ...CHINESE, "menu.start": "开始鑫游戏" }) },
    );
    const build = run("wechat");
    await expect(build).rejects.toThrow(
      /body\.ttf.*\n\s+鑫 \(U\+946B\) in message "menu\.start" \(zh-CN, locales\/zh-CN\.messages\)$/,
    );
  });

  test("a label in a scene is checked against its own font only", async () => {
    const files = {
      "assets/title.ttf": FONT,
      "scenes/main.scene": label("鑫", "title.ttf"),
    };
    const { run } = await project("missing-label", {}, files);
    await expect(run("web")).rejects.toThrow(
      /title\.ttf[^]*鑫[^]*scenes\/main\.scene, entity "title", Text2D\.text/,
    );
    const rule = { include: ["title.ttf"], keys: ["menu.*"], allowMissing: "鑫" };
    const allowed = await project("allowed-label", { fonts: [rule, {}] }, files);
    const title = await characters(await builtFont(allowed, "web", "title.ttf"));
    expect(title).toContain("开");
    // Only in "hud.eggs".
    expect(title).not.toContain("蛋");
  });

  test("colour emoji are left to the device", async () => {
    const { run } = await project("emoji", {}, { "scenes/main.scene": label("蛋🥚👨‍👩‍👧❤️") });
    await run("wechat");
  });

  test("an input set is checked as well", async () => {
    const { run } = await project("input", { fonts: [{ input: "gb2312" }] });
    await expect(run("web")).rejects.toThrow(/、 \(U\+3001\) in the input set gb2312/);
  });

  test("the same text gives the same bytes, also without the cache", async () => {
    const built = await project("same", {});
    const first = await builtFont(built, "web", "body.ttf");
    await rm(join(built.root, ".takten/cache"), { recursive: true });
    expect(await builtFont(built, "web", "body.ttf")).toEqual(first);
  });

  test("a broken font names its file", async () => {
    const { run } = await project("broken", {}, { "assets/body.ttf": new Uint8Array(2000) });
    await expect(run("web")).rejects.toThrow(/^\[fonts\] cannot read body\.ttf/);
  });
});

describe("characters by screen", () => {
  const screens = { menu: ["menu.*"], game: ["hud.*", "menu.start"] };

  test("have what each language shows, and untranslated messages in the language they fall back to", async () => {
    const { run, ensureTypes, root } = await project(
      "screens",
      { screens },
      {
        "locales/en.messages": JSON.stringify({ ...ENGLISH, "menu.start": "Start 始" }),
        "locales/zh-CN.messages": JSON.stringify({
          "hud.eggs": "{count, plural, other {# 蛋蛋🥚}}",
        }),
      },
    );
    const { warnings, generatedModules } = await run("web");
    const text = generatedModules?.get("characters") ?? "";
    const characters = JSON.parse(
      text.slice(text.indexOf("= ") + 2, text.lastIndexOf(" as const")),
    ) as Record<string, Record<string, string>>;
    expect(characters).toEqual({
      menu: { en: "始", "zh-CN": "始" },
      game: { en: "始", "zh-CN": "始蛋" },
    });
    expect(warnings.filter(({ code }) => code === "screens").map(({ message }) => message)).toEqual(
      ["1 message(s) belong to no screen and are not drawn ahead: save.at"],
    );
    // Dev ensureTypes writes `.takten/characters.ts` on disk for editors/tests.
    await ensureTypes();
    const { characters: onDisk } = await import(join(root, ".takten/characters.ts"));
    expect(onDisk).toEqual(characters);
  });

  test("follow edits of a translation file and its creation, without a change of code", async () => {
    const { build, ensureTypes, root } = await project("screens-translation", { screens });
    const translation = join(root, "locales/zh-CN.messages");
    /** The Chinese characters that each screen draws ahead, sorted. */
    const chinese = async () => {
      const text = await Bun.file(join(root, ".takten/characters.ts")).text();
      const json = text.slice(text.indexOf("= ") + 2, text.lastIndexOf(" as const"));
      const byScreen = JSON.parse(json) as Record<string, Record<string, string>>;
      return Object.fromEntries(
        Object.entries(byScreen).map(([screen, texts]) => [
          screen,
          [...(texts["zh-CN"] ?? "")].sort().join(""),
        ]),
      );
    };
    const sorted = (text: string) => [...text].sort().join("");
    const synced = (kind: "created" | "changed") =>
      ensureTypes(
        undefined,
        build.typeTargetsFor({
          paths: new Set(["locales/zh-CN.messages"]),
          fileChanges: [{ file: "locales/zh-CN.messages", kind }],
          assetsFolder: "assets/",
          isDocument: (path) => path.endsWith(".scene"),
        }),
      );
    await ensureTypes();
    expect(await chinese()).toEqual({ menu: sorted("开始游戏"), game: sorted("开始游戏蛋") });

    await Bun.write(translation, JSON.stringify({ ...CHINESE, "menu.start": "开始" }));
    await synced("changed");
    expect(await chinese()).toEqual({ menu: sorted("开始"), game: sorted("开始蛋") });

    await rm(translation);
    await expect(ensureTypes()).rejects.toThrow("zh-CN.messages");
    await Bun.write(translation, JSON.stringify({ ...CHINESE, "menu.start": "设置" }));
    await synced("created");
    expect(await chinese()).toEqual({ menu: sorted("设置"), game: sorted("设置蛋") });
  });

  test("a pattern without a message fails, so that a renamed key is noticed", async () => {
    const { run } = await project("screens-typo", { screens: { menu: ["menus.*"] } });
    await expect(run("web")).rejects.toThrow('screens.menu: no message matches "menus.*"');
  });

  test("characters module reflects targetOverlays for the active release target", async () => {
    const { run, ensureTypes, root } = await project(
      "screens-overlay",
      { screens },
      {
        "locales/wechat.zh-CN.messages": JSON.stringify({
          "menu.start": "设置音量",
        }),
      },
      {
        targetOverlays: {
          wechat: { "zh-CN": "locales/wechat.zh-CN.messages" },
        },
      },
    );
    // Prime dev `.takten/characters.ts` on disk first; release builds must not overwrite it.
    await ensureTypes();
    const devOnDiskBefore = await Bun.file(join(root, ".takten/characters.ts")).text();

    const wechatReport = await run("wechat");
    const wechatText = wechatReport.generatedModules?.get("characters") ?? "";
    const wechatChars = JSON.parse(
      wechatText.slice(wechatText.indexOf("= ") + 2, wechatText.lastIndexOf(" as const")),
    ) as Record<string, Record<string, string>>;
    expect(wechatChars.menu?.["zh-CN"]).toContain("设");
    expect(wechatChars.menu?.["zh-CN"]).toContain("音");
    expect(wechatChars.menu?.["zh-CN"]).not.toContain("开");
    expect(await Bun.file(join(root, ".takten/characters.ts")).text()).toBe(devOnDiskBefore);

    const webReport = await run("web");
    const webText = webReport.generatedModules?.get("characters") ?? "";
    const webChars = JSON.parse(
      webText.slice(webText.indexOf("= ") + 2, webText.lastIndexOf(" as const")),
    ) as Record<string, Record<string, string>>;
    expect(webChars.menu?.["zh-CN"]).toContain("开");
    expect(webChars.menu?.["zh-CN"]).not.toContain("设");
  });
});
