import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { openWebView } from "@takten/tools-host";

// What a browser does with a key by itself cannot be seen without one. It is Chrome, because Bun's WebKit view has no
// key events for Backspace and Enter.
const PAGE = `
import { Context, Effect, Layer, Scope } from "effect";
import { Platform } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
import { webPlatform } from ${JSON.stringify(join(import.meta.dir, "web.ts"))};
import { assetsPlugin } from ${JSON.stringify(join(import.meta.dir, "../../assets/src/index.ts"))};
import { buildApp, createApp } from ${JSON.stringify(join(import.meta.dir, "../../core/src/index.ts"))};
import { headlessRender } from ${JSON.stringify(join(import.meta.dir, "../../render/src/index.ts"))};
import { textPlugin } from ${JSON.stringify(join(import.meta.dir, "../../features/text/src/index.ts"))};
import { FocusScope, UiApi, uiPlugin, useUi } from ${JSON.stringify(join(import.meta.dir, "../../features/ui/src/index.ts"))};
const scope = Scope.makeUnsafe();
const ctx = await Effect.runPromise(Layer.buildWithScope(webPlatform({ container: document.body }), scope));
const platform = Context.get(ctx, Platform);
const app = await Effect.runPromise(buildApp(
  createApp().use(assetsPlugin).use(headlessRender()).use(textPlugin()).use(uiPlugin({ platform })),
).pipe(Scope.provide(scope)));
const ui = app.get(UiApi);
window.keys = { raw: [], game: [], shortcut: 0 };
const record = (list) => (event) => {
  if ((event.type === "keydown" || event.type === "keyup") && event.code === "KeyT") list.push(event.type);
};
platform.input.onEvent(record(window.keys.raw));
ui.input.onEvent(record(window.keys.game));
window.openScope = (bind) => ui.mount(() => FocusScope({}, () => {
  if (bind) useUi().focus.bindShortcuts({ toggle: { keys: ["KeyT"], onPress() { window.keys.shortcut++; } } });
  return null;
}));
platform.input.onEvent((e) => {
  if (e.type !== "keydown" || !window.next) return;
  const { multiline } = window.next;
  window.next = undefined;
  platform.textInput.open({ value: "ab", multiline }, (event) => {
    if (event.type === "value") window.value = event.value;
  });
});
window.arm = (multiline) => {
  document.activeElement?.blur();
  window.value = "ab";
  window.next = { multiline };
};
window.ready = true;
`;

const KEYS = {
  Backspace: { code: "Backspace", windowsVirtualKeyCode: 8 },
  Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  " ": { code: "Space", windowsVirtualKeyCode: 32, text: " " },
  "/": { code: "Slash", windowsVirtualKeyCode: 191, text: "/" },
  x: { code: "KeyX", windowsVirtualKeyCode: 88, text: "x" },
};

let view: Bun.WebView | undefined;

beforeAll(async () => {
  const built = await Bun.build({
    entrypoints: ["/page.ts"],
    files: { "/page.ts": PAGE },
    target: "browser",
  });
  const script = await built.outputs[0]!.text();
  view = await openWebView({ width: 400, height: 300, chrome: true });
  const html = `<!doctype html><body><script type="module">${script.replaceAll("</script", "<\\/script")}</script>`;
  await view.navigate(`data:text/html;base64,${Buffer.from(html).toBase64()}`);
  while (!(await view.evaluate("window.ready === true"))) await Bun.sleep(10);
}, 30_000);

afterAll(() => view?.close());

function requireView(): Bun.WebView {
  if (!view) throw new Error("webKeys test view was not initialized");
  return view;
}

/** Opens a field with "ab" in it on the first key, and gives what is in it after all of them. */
async function typed(multiline: boolean, ...keys: (keyof typeof KEYS)[]): Promise<unknown> {
  const current = requireView();
  await current.evaluate(`arm(${multiline})`);
  for (const key of keys) {
    await current.cdp("Input.dispatchKeyEvent", { type: "keyDown", key, ...KEYS[key] });
    await current.cdp("Input.dispatchKeyEvent", { type: "keyUp", key, ...KEYS[key], text: "" });
  }
  return current.evaluate("window.value");
}

test("a field that a key opened gets that key, unless it is one that presses things", async () => {
  expect(await typed(false, "Backspace")).toBe("a");
  expect(await typed(false, " ", "x")).toBe("ab x");
  expect(await typed(false, "/", "x")).toBe("ab/x");
  expect(await typed(false, "x")).toBe("abx");
  expect(await typed(true, "Enter", "x")).toBe("abx");
  expect(await typed(true, "Enter", "Enter", "x")).toBe("ab\nx");
});

test("an active focus shortcut takes a browser key before gameplay input", async () => {
  const current = requireView();
  await current.evaluate(
    "(() => { document.activeElement?.blur(); window.closeScope = window.openScope(false); })()",
  );
  const press = async () => {
    const key = { code: "KeyT", key: "t", windowsVirtualKeyCode: 84 };
    await current.cdp("Input.dispatchKeyEvent", { ...key, type: "keyDown", text: "t" });
    await current.cdp("Input.dispatchKeyEvent", { ...key, type: "keyUp" });
  };
  await press();
  expect(await current.evaluate("window.keys")).toEqual({
    raw: ["keydown", "keyup"],
    game: [],
    shortcut: 0,
  });
  await current.evaluate(
    "(() => { window.closeScope(); window.closeScope = window.openScope(true); })()",
  );
  await press();
  expect(await current.evaluate("window.keys")).toEqual({
    raw: ["keydown", "keyup", "keydown", "keyup"],
    game: [],
    shortcut: 1,
  });
  await current.evaluate("window.closeScope()");
  await press();
  expect(await current.evaluate("window.keys")).toEqual({
    raw: ["keydown", "keyup", "keydown", "keyup", "keydown", "keyup"],
    game: ["keydown", "keyup"],
    shortcut: 1,
  });
});
