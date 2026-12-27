import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_START_SCREEN_COLORS,
  loadProject,
  openWebView,
  ProblemError,
} from "@takten/tools-host";

import { rotationQuery } from "./bundle";
import { TAKTEN_FAVICON_DATA_URI } from "./runtime/start/taktenBrand";
import { contrastInk } from "./runtime/start/webScreen";
import {
  MAX_START_SCREEN_IMAGE_BYTES,
  miniGameStart,
  resolveStartScreenFile,
  resolveStartScreenModule,
  resolveWebFaviconHref,
  startScreenAssetInputs,
  webStart,
} from "./startScreen";
import { bundleStart, webPage } from "./web";

const TINY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#f5b82e"/></svg>`;
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeProject(
  config: Record<string, unknown> = {},
  files: Record<string, string | Uint8Array> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "takten-start-screen-"));
  tempDirs.push(root);
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(
    join(root, "takten.json"),
    JSON.stringify(
      {
        name: "Starfall",
        entry: "src/main.ts",
        startScene: "scenes/main.scene",
        ...config,
      },
      null,
      2,
    ),
  );
  await writeFile(join(root, "src/main.ts"), "export const configure = () => {};\n");
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content);
  }
  return root;
}

test("takten.json startScreen defaults to Takten brand palette and rejects invalid paths/timings", async () => {
  const root = await makeProject();
  const project = await loadProject(root);
  expect(project.config.startScreen).toMatchObject({
    background: DEFAULT_START_SCREEN_COLORS.background,
    foreground: DEFAULT_START_SCREEN_COLORS.foreground,
    engineBadge: true,
    showProgressText: true,
    appearDelayMs: 200,
    minDisplayMs: 0,
  });

  for (const bad of [
    { logo: "../escape.png" },
    { favicon: "/etc/passwd.png" },
    { backgroundImage: "assets/bg.txt" },
    { appearDelayMs: 9999 },
    { minDisplayMs: -1 },
  ]) {
    const badRoot = await makeProject({ startScreen: bad });
    await expect(loadProject(badRoot)).rejects.toThrow(ProblemError);
  }
});

test("web minimumViewport requires a positive integer width and height in CSS pixels", async () => {
  const load = async (minimumViewport: unknown) =>
    loadProject(await makeProject({ targets: { web: { minimumViewport } } }));
  const size = { width: 960, height: 540 };
  expect((await load(size)).config.targets.web?.minimumViewport).toEqual(size);
  for (const invalid of [{ width: 960 }, { ...size, height: 0 }, { ...size, width: 0.5 }]) {
    await expect(load(invalid)).rejects.toThrow(ProblemError);
  }
});

test("webPage emits Takten default SVG favicon, theme-color, and custom favicon/logo precedence", async () => {
  const defaultRoot = await makeProject();
  const defaultProject = await loadProject(defaultRoot);
  expect(resolveWebFaviconHref(defaultProject)).toBe(TAKTEN_FAVICON_DATA_URI);

  const defaultBundle = await bundleStart(defaultProject);
  const defaultHtml = await webPage(defaultProject, "./code/main.js", defaultBundle);
  expect(defaultHtml).toContain(`<link rel="icon" href="${TAKTEN_FAVICON_DATA_URI}" />`);
  expect(defaultHtml).toContain(
    `<meta name="theme-color" content="${DEFAULT_START_SCREEN_COLORS.background}" />`,
  );

  // Logo resolved from assetsDir acts as favicon fallback when favicon is unset
  const logoRoot = await makeProject(
    {
      startScreen: {
        background: "#14100d",
        foreground: "#f5e6c8",
        accent: "#f5b82e",
        title: "",
        subtitle: "CAVERN EDITION",
        logo: "ui/logo.svg",
        engineBadge: false,
        showProgressText: false,
        appearDelayMs: 0,
        minDisplayMs: 150,
      },
    },
    {
      "assets/ui/logo.svg": TINY_SVG,
      "assets/ui/fav.png": TINY_PNG,
    },
  );
  const logoProject = await loadProject(logoRoot);
  expect(resolveWebFaviconHref(logoProject)).toStartWith("data:image/svg+xml;base64,");
  expect(startScreenAssetInputs(logoProject)).toEqual([join(logoRoot, "assets/ui/logo.svg")]);

  const webScript = webStart(logoProject);
  expect(webScript).toContain('"title":""');
  expect(webScript).toContain('"subtitle":"CAVERN EDITION"');
  expect(webScript).toContain('"accent":"#f5b82e"');
  expect(webScript).toContain('"engineBadge":false');
  expect(webScript).toContain('"showProgressText":false');
  expect(webScript).toContain('"minDisplayMs":150');
  expect(webScript).toContain("data:image/svg+xml;base64,");

  // Mini-game default screen avoids bloating JS bundle with inline web images
  const miniScript = miniGameStart(logoProject, "wechat");
  expect(miniScript).not.toContain("data:image/svg+xml;base64,");

  // Explicit favicon overrides logo fallback
  const favRoot = await makeProject(
    {
      startScreen: {
        logo: "assets/ui/logo.svg",
        favicon: "assets/ui/fav.png",
      },
    },
    {
      "assets/ui/logo.svg": TINY_SVG,
      "assets/ui/fav.png": TINY_PNG,
    },
  );
  const favProject = await loadProject(favRoot);
  expect(resolveWebFaviconHref(favProject)).toStartWith("data:image/png;base64,");
  expect(startScreenAssetInputs(favProject)).toEqual([
    join(favRoot, "assets/ui/logo.svg"),
    join(favRoot, "assets/ui/fav.png"),
  ]);
});

test("missing or oversized startScreen images fail with contextual ProblemError", async () => {
  const missingRoot = await makeProject({ startScreen: { logo: "ui/missing.png" } });
  const missingProject = await loadProject(missingRoot);
  try {
    webStart(missingProject);
    expect.unreachable("should throw ProblemError for missing logo");
  } catch (error) {
    expect(error).toBeInstanceOf(ProblemError);
    const problem = (error as ProblemError).problems[0]!;
    expect(problem.file).toBe("takten.json");
    expect(problem.path).toBe("/startScreen/logo");
    expect(problem.message).toContain("ui/missing.png");
  }

  const huge = new Uint8Array(MAX_START_SCREEN_IMAGE_BYTES + 1024);
  const bigRoot = await makeProject(
    { startScreen: { backgroundImage: "assets/bg.png" } },
    { "assets/bg.png": huge },
  );
  const bigProject = await loadProject(bigRoot);
  try {
    webStart(bigProject);
    expect.unreachable("should throw ProblemError for oversized backgroundImage");
  } catch (error) {
    expect(error).toBeInstanceOf(ProblemError);
    const problem = (error as ProblemError).problems[0]!;
    expect(problem.file).toBe("takten.json");
    expect(problem.path).toBe("/startScreen/backgroundImage");
    expect(problem.message).toContain("at most 512 KiB");
  }
});

test("contrastInk picks accessible dark or light button ink for any accent hex", () => {
  expect(contrastInk("#22b8cf")).toBe("#090d14");
  expect(contrastInk("#f5b82e")).toBe("#090d14");
  expect(contrastInk("#ffffff")).toBe("#090d14");
  expect(contrastInk("#1d4ed8")).toBe("#f8fafc");
  expect(contrastInk("#111827")).toBe("#f8fafc");
});

test("Web startup waits for usable space, then opens the screen before requesting the game once", async () => {
  const root = await makeProject({
    targets: { web: { fit: "contain", minimumViewport: { width: 960, height: 540 } } },
  });
  const project = await loadProject(root);
  const head = `<script>
    const options = new URLSearchParams(location.search);
    if (options.has("paired")) globalThis.__taktenRoomView = {};
    const inputs = options.getAll("input");
    Object.defineProperty(navigator, "languages", {value: [options.get("lang") || "en"]});
    if (inputs.length) {
      const media = matchMedia.bind(window);
      window.matchMedia = query => media(query.replace(/\\(((?:any-)?(?:pointer|hover): [a-z]+)\\)/g,
        (_, feature) => inputs.includes(feature) ? "(min-width: 0px)" : "(max-width: 0px)"));
    }
    Object.defineProperty(navigator, "clipboard", {value: {
      async writeText(text) {
        if (options.has("denied")) throw new DOMException("Denied", "NotAllowedError");
        globalThis.copied = text;
      },
    }});
    globalThis.started = new Promise(resolve => { globalThis.recordStart = resolve; });
  </script>`;
  const page = async (dev: boolean) =>
    webPage(project, "./code/start.js", await bundleStart(project, { dev }), head);
  const release = await page(false);
  const development = await page(true);
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const headers = { "Cache-Control": "no-store" };
      if (url.pathname.endsWith("/")) {
        return new Response(url.searchParams.has("dev") ? development : release, {
          headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
        });
      }
      requests.push(url.pathname);
      if (url.pathname === "/missing/code/start.js") return new Response(null, { status: 404 });
      return new Response(
        "recordStart([!!globalThis.engineStart, location.search, location.hash]);",
        {
          headers: { ...headers, "Content-Type": "text/javascript" },
        },
      );
    },
  });
  try {
    await using view = await openWebView({ width: 760, height: 540 });
    const game = `${server.url}games/starfall/`;
    const heading = 'document.querySelector("main h1")?.textContent';
    const touch = "input=pointer: coarse&input=hover: none";
    await view.navigate(`${game}?online&${touch}&lang=zh-HK#private`);
    expect(await view.evaluate(heading)).toBe("请在电脑上继续");
    await view.evaluate('document.querySelector("button").click()');
    expect(await view.evaluate("globalThis.copied")).toBe(game);
    expect(await view.evaluate('document.querySelector("button").textContent')).toBe(
      "已复制游戏链接",
    );

    await view.navigate(`${game}?dev&denied&${touch}&invite=private#private`);
    expect(await view.evaluate(heading)).toBe("Continue on a computer");
    await view.evaluate('document.querySelector("button").click()');
    expect(await view.evaluate('document.querySelector("input:read-only")?.value')).toBe(game);

    await view.resize(600, 1000);
    const suspend = `matchMedia(${JSON.stringify(rotationQuery(project))}).matches`;
    await view.navigate(`${game}?${touch}`);
    expect(await view.evaluate(heading)).toBe("Rotate your device");
    expect(await view.evaluate(suspend)).toBe(true);
    await view.resize(960, 1100);
    await view.evaluate(
      "new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))",
    );
    expect(await view.evaluate(heading)).toBe("Rotate your device");
    expect(requests).toEqual([]);
    await view.resize(600, 1000);
    await view.navigate(`${game}?${touch}&input=any-pointer: fine`);
    expect(await view.evaluate(heading)).toBe("Enlarge your window");
    expect(await view.evaluate(suspend)).toBe(false);
    await view.navigate(`${game}?${touch}&input=any-hover: hover`);
    expect(await view.evaluate(heading)).toBe("Enlarge your window");
    expect(await view.evaluate(suspend)).toBe(false);

    await view.resize(960, 539);
    await view.navigate(`${game}?online&play#room`);
    expect(await view.evaluate(heading)).toBe("Enlarge your window");
    expect(await view.evaluate("!!globalThis.engineStart")).toBe(false);
    expect(requests).toEqual([]);
    await view.resize(960, 540);
    expect(await view.evaluate("started")).toEqual([true, "?online&play", "#room"]);
    await view.resize(760, 540);
    expect(await view.evaluate('!!document.querySelector("main")')).toBe(false);
    await view.resize(1024, 576);
    expect(requests).toEqual(["/games/starfall/code/start.js"]);

    await view.navigate(`${server.url}missing/`);
    expect(
      await view.evaluate(`new Promise(resolve => {
      const check = () => {
        const failure = document.querySelector('[role="alertdialog"]');
        if (failure) resolve(failure.innerText);
        else requestAnimationFrame(check);
      };
      check();
    })`),
    ).toContain("start.js: 404");

    await view.resize(760, 540);
    await view.navigate(`${game}?dev&play`);
    expect(await view.evaluate("started")).toEqual([false, "?dev&play", ""]);
    await view.navigate(`${game}?dev&paired`);
    expect(await view.evaluate("started")).toEqual([true, "?dev&paired", ""]);
  } finally {
    server.stop(true);
  }
});

test("default webStart renders Takten emblem, custom options, minDisplayMs, and alertdialog recovery", async () => {
  const defaultRoot = await makeProject();
  const defaultProject = await loadProject(defaultRoot);
  const defaultBundle = await bundleStart(defaultProject);
  const defaultHtml = await webPage(defaultProject, "./code/noop.js", defaultBundle);

  const customRoot = await makeProject(
    {
      targets: { web: { fit: "contain" } },
      viewSize: { width: 1280, height: 800 },
      startScreen: {
        background: "#14100d",
        foreground: "#f5e6c8",
        accent: "#f5b82e",
        title: "",
        subtitle: "CAVERN EDITION",
        logo: "ui/logo.svg",
        engineBadge: false,
        showProgressText: false,
        appearDelayMs: 0,
        minDisplayMs: 140,
      },
    },
    { "assets/ui/logo.svg": TINY_SVG },
  );
  const customProject = await loadProject(customRoot);
  const customBundle = await bundleStart(customProject);
  // Hold the page clock at mount until the game signals ready, even on slow navigations.
  const customHtml = await webPage(
    customProject,
    "./code/noop.js",
    customBundle,
    "<script>globalThis.realNow = Date.now; Date.now = () => 0;</script>",
  );

  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/default") {
        return new Response(defaultHtml, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (path === "/custom") {
        return new Response(customHtml, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("export {};", {
        headers: { "content-type": "application/javascript; charset=utf-8" },
      });
    },
  });

  try {
    await using view = await openWebView({ width: 640, height: 480 });

    // 1. Default zero-config splash + progress + error recovery
    await view.navigate(`${server.url}default`);
    const frame = `(() => {
      const { x, y, width, height } = document.getElementById("game").getBoundingClientRect();
      return [x, y, width, height];
    })()`;
    expect(await view.evaluate(frame)).toEqual([0, 0, 640, 480]);
    const defaultCheck = (await view.evaluate(`(() => {
      const s = globalThis.engineStart;
      s.show({ status: "loading", progress: 0.42 });
      const loading = {
        hasEmblem: !!document.querySelector(".engine-start .tk-emblem svg"),
        title: document.querySelector(".engine-start .tk-title")?.textContent ?? "",
        meta: document.querySelector(".engine-start .tk-meta")?.textContent ?? "",
        hasBadge: !!document.querySelector(".engine-start .tk-badge"),
        favicon: document.querySelector('link[rel="icon"]')?.getAttribute("href") ?? "",
      };
      let retried = 0;
      let played = 0;
      s.show({
        status: "failed",
        problem: { reason: "brokenFile", text: "Missing sprite", detail: "hero.png: 404" },
        retry: () => { retried++; },
        playAnyway: () => { played++; },
      });
      const buttons = [...document.querySelectorAll('[role="alertdialog"] button')];
      buttons[0]?.click();
      buttons[1]?.click();
      return {
        loading,
        alertText: document.querySelector('[role="alertdialog"] p')?.textContent ?? "",
        detailText: document.querySelector('[role="alertdialog"] small')?.textContent ?? "",
        retried,
        played,
      };
    })()`)) as {
      loading: {
        hasEmblem: boolean;
        title: string;
        meta: string;
        hasBadge: boolean;
        favicon: string;
      };
      alertText: string;
      detailText: string;
      retried: number;
      played: number;
    };

    expect(defaultCheck.loading.hasEmblem).toBe(true);
    expect(defaultCheck.loading.title).toBe("Starfall");
    expect(defaultCheck.loading.meta).toBe("Loading · 42%");
    expect(defaultCheck.loading.hasBadge).toBe(true);
    expect(defaultCheck.loading.favicon).toBe(TAKTEN_FAVICON_DATA_URI);
    expect(defaultCheck.alertText).toBe("Missing sprite");
    expect(defaultCheck.detailText).toBe("hero.png: 404");
    expect(defaultCheck.retried).toBe(1);
    expect(defaultCheck.played).toBe(1);

    // 2. Custom splash options + minDisplayMs hold before fade/removal
    await view.navigate(`${server.url}custom`);
    expect(await view.evaluate(frame)).toEqual([0, 40, 640, 400]);
    const customCheck = (await view.evaluate(`(async () => {
      const s = globalThis.engineStart;
      s.show({ status: "loading", progress: 0.65 });
      const info = {
        logoSrc: document.querySelector(".engine-start img.tk-logo")?.getAttribute("src") ?? "",
        hasEmblem: !!document.querySelector(".engine-start .tk-emblem"),
        hasTitle: !!document.querySelector(".engine-start .tk-title"),
        subtitle: document.querySelector(".engine-start .tk-sub")?.textContent ?? "",
        hasBadge: !!document.querySelector(".engine-start .tk-badge"),
        metaHidden: document.querySelector(".engine-start .tk-meta")?.hasAttribute("hidden") ?? false,
      };
      const root = document.querySelector(".engine-start");
      const fade = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          if (root.classList.contains("tk-leaving")) {
            observer.disconnect();
            resolve(globalThis.realNow());
          }
        });
        observer.observe(root, { attributes: true, attributeFilter: ["class"] });
      });
      const readyAt = globalThis.realNow();
      s.show({ status: "started" });
      Date.now = globalThis.realNow;
      return { ...info, heldMs: (await fade) - readyAt };
    })()`)) as {
      logoSrc: string;
      hasEmblem: boolean;
      hasTitle: boolean;
      subtitle: string;
      hasBadge: boolean;
      metaHidden: boolean;
      heldMs: number;
    };

    expect(customCheck.logoSrc).toStartWith("data:image/svg+xml;base64,");
    expect(customCheck.hasEmblem).toBe(false);
    expect(customCheck.hasTitle).toBe(false);
    expect(customCheck.subtitle).toBe("CAVERN EDITION");
    expect(customCheck.hasBadge).toBe(false);
    expect(customCheck.metaHidden).toBe(true);
    expect(customCheck.heldMs).toBeGreaterThanOrEqual(140);
    await expect
      .poll(() => view.evaluate('Boolean(document.querySelector(".engine-start"))'), {
        timeout: 5000,
      })
      .toBe(false);
  } finally {
    server.stop(true);
  }
});

test("resolveStartScreenFile and resolveStartScreenModule reject symlinks and path traversal", async () => {
  const outside = await mkdtemp(join(tmpdir(), "takten-start-outside-"));
  tempDirs.push(outside);
  const secretSvg = join(outside, "secret.svg");
  const outsideMod = join(outside, "evil.ts");
  await writeFile(secretSvg, TINY_SVG);
  await writeFile(outsideMod, "export const startScreen = () => () => {};\n");

  const root = await makeProject(
    {
      startScreen: {
        logo: "assets/linked-logo.svg",
      },
    },
    {
      "src/validStart.ts": "export const startScreen = () => () => {};\n",
    },
  );
  await symlink(secretSvg, join(root, "assets/linked-logo.svg"));
  await symlink(outside, join(root, "assets/linked-dir"));
  await symlink(outsideMod, join(root, "src/linkedStart.ts"));

  const project = await loadProject(root);
  expect(() => resolveStartScreenFile(project, "assets/linked-logo.svg", "logo")).toThrow(
    ProblemError,
  );
  expect(() => resolveStartScreenFile(project, "assets/linked-dir/secret.svg", "logo")).toThrow(
    ProblemError,
  );
  expect(() => resolveStartScreenFile(project, "../secret.svg", "logo")).toThrow(ProblemError);

  expect(() => resolveStartScreenModule(project, "./../../outside.ts")).toThrow(ProblemError);
  expect(() => resolveStartScreenModule(project, "./src/linkedStart.ts")).toThrow(ProblemError);
  expect(resolveStartScreenModule(project, "./src/validStart.ts")).toBe(
    join(project.root, "src/validStart.ts"),
  );
});
