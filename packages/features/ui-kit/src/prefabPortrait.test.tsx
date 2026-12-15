import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import {
  batch,
  Box,
  createTheme,
  darkTheme,
  Show,
  signal,
  Text,
  UiApi,
  uiPlugin,
  type UiChild,
  type UiNode,
} from "@takten/ui";

import {
  kitParts,
  PrefabPortrait,
  PrefabPortraitProvider,
  type PrefabPortraitRequest,
  type PrefabPortraitSnapshot,
  type PrefabPortraitSource,
} from "./index";

const STEP = 1 / 60;

interface MockPrefab {
  readonly id: string;
}

interface MockSourceState {
  readonly source: PrefabPortraitSource<MockPrefab, Record<string, unknown>>;
  readonly requests: PrefabPortraitRequest<MockPrefab, Record<string, unknown>>[];
  readonly activeRefs: Map<number, number>;
  totalReleases(): number;
  setReady(id: string, ready: boolean): void;
  setError(id: string, error: unknown): void;
}

function createMockPortraitSource(): MockSourceState {
  let nextHandle = -1;
  const handlesByKey = new Map<string, number>();
  const activeRefs = new Map<number, number>();
  const requests: PrefabPortraitRequest<MockPrefab, Record<string, unknown>>[] = [];
  const pendingIds = new Set<string>();
  const errorsById = new Map<string, unknown>();
  let releases = 0;

  return {
    requests,
    activeRefs,
    totalReleases: () => releases,
    setReady(id, ready) {
      if (ready) pendingIds.delete(id);
      else pendingIds.add(id);
    },
    setError(id, error) {
      errorsById.set(id, error);
    },
    source: {
      resolve(request): PrefabPortraitSnapshot {
        requests.push(request);
        if (errorsById.has(request.prefab.id)) {
          return { status: "error", error: errorsById.get(request.prefab.id) };
        }
        if (pendingIds.has(request.prefab.id)) {
          return { status: "loading" };
        }
        const key = `${request.prefab.id}|${request.partId ?? ""}|${JSON.stringify(request.overrides ?? {})}|${request.width}x${request.height}|${request.fit ?? "contain"}|${request.flipX ? 1 : 0}|${request.flipY ? 1 : 0}`;
        let handle = handlesByKey.get(key);
        if (handle === undefined) {
          handle = nextHandle--;
          handlesByKey.set(key, handle);
        }
        activeRefs.set(handle, (activeRefs.get(handle) ?? 0) + 1);
        let released = false;
        return {
          status: "ready",
          portrait: {
            textureHandle: handle,
            width: request.width,
            height: request.height,
            release() {
              if (released) return;
              released = true;
              releases++;
              const next = (activeRefs.get(handle!) ?? 1) - 1;
              if (next <= 0) activeRefs.delete(handle!);
              else activeRefs.set(handle!, next);
            },
          },
        };
      },
    },
  };
}

function setup(view: () => UiChild, theme = darkTheme) {
  const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform, theme })),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(STEP * 1000);
      app.frame(STEP);
    }
  };
  const unmount = ui.mount(view, { safeArea: false });
  frames(2);
  return { ui, unmount, frames, app };
}

function findImages(root: UiNode): UiNode[] {
  const out: UiNode[] = [];
  const walk = (n: UiNode) => {
    if (n.image) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(root);
  return out;
}

function findTexts(root: UiNode): string[] {
  const out: string[] = [];
  const walk = (n: UiNode) => {
    if (n.text) out.push(n.text.value);
    for (const c of n.children) walk(c);
  };
  walk(root);
  return out;
}

function findPortraits(root: UiNode): UiNode[] {
  const out: UiNode[] = [];
  const walk = (n: UiNode) => {
    if (n.role === "img") out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(root);
  return out;
}

describe("PrefabPortrait (ui-kit)", () => {
  test("mounts with PrefabPortraitProvider, passes portrait options, and throws if no source is provided", () => {
    expect(() => setup(() => PrefabPortrait({ prefab: { id: "hero" } }))).toThrow(
      /missing PrefabPortraitSource/,
    );

    const mock = createMockPortraitSource();
    const { ui, unmount } = setup(() =>
      PrefabPortraitProvider(mock.source, () => (
        <PrefabPortrait
          prefab={{ id: "knight" }}
          width={96}
          height={96}
          fit="cover"
          portraitPadding={8}
          background={0x112233}
          flipX={true}
          outline={{ color: 0xffffff, width: 2 }}
        />
      )),
    );

    const images = findImages(ui.root);
    expect(images.length).toBe(1);
    expect(images[0]!.image!.texture).toBe(-1);
    expect(images[0]!.image!.fit).toBe("cover");
    expect(mock.requests[0]).toMatchObject({
      prefab: { id: "knight" },
      width: 96,
      height: 96,
      fit: "cover",
      padding: 8,
      background: 0x112233,
      flipX: true,
      outline: { color: 0xffffff, width: 2 },
    });
    expect(mock.activeRefs.get(-1)).toBe(1);
    unmount();
    expect(mock.activeRefs.size).toBe(0);
  });

  test("reactively switches prefab, partId, and overrides while releasing old portrait refs", () => {
    const mock = createMockPortraitSource();
    const prefab = signal<MockPrefab>({ id: "slime" });
    const partId = signal<string | undefined>("body");
    const tint = signal(0xffffff);

    const { ui, unmount, frames } = setup(() => (
      <PrefabPortrait
        source={mock.source}
        prefab={prefab}
        partId={partId}
        overrides={() => ({ body: { Sprite: { tint: tint() } } })}
        width={64}
        height={64}
      />
    ));

    expect(findImages(ui.root)[0]!.image!.texture).toBe(-1);
    expect(mock.activeRefs.get(-1)).toBe(1);

    // Switch overrides
    tint.set(0xff0000);
    frames(1);
    expect(findImages(ui.root)[0]!.image!.texture).toBe(-2);
    expect(mock.activeRefs.get(-1)).toBeUndefined();
    expect(mock.activeRefs.get(-2)).toBe(1);

    // Switch prefab & partId atomically
    batch(() => {
      prefab.set({ id: "dragon" });
      partId.set("head");
    });
    frames(1);
    expect(findImages(ui.root)[0]!.image!.texture).toBe(-3);
    expect(mock.activeRefs.get(-2)).toBeUndefined();
    expect(mock.activeRefs.get(-3)).toBe(1);
    expect(mock.totalReleases()).toBe(2);

    unmount();
    expect(mock.activeRefs.size).toBe(0);
    expect(mock.totalReleases()).toBe(3);
  });

  test("handles loading -> ready transition, empty prefab fallback, and error handling", () => {
    const mock = createMockPortraitSource();
    mock.setReady("archer", false);
    const prefab = signal<MockPrefab | undefined>({ id: "archer" });
    const errors: unknown[] = [];

    const { ui, frames } = setup(() => (
      <PrefabPortrait
        source={mock.source}
        prefab={prefab}
        loading={() => <Text>Loading...</Text>}
        fallback={() => <Text>Empty</Text>}
        onError={(err) => errors.push(err)}
      />
    ));

    expect(findImages(ui.root).length).toBe(0);
    expect(findTexts(ui.root)).toEqual(["Loading..."]);

    // Assets finish loading -> next frame transitions cleanly to Image
    mock.setReady("archer", true);
    frames(2);
    expect(findImages(ui.root).length).toBe(1);
    expect(findImages(ui.root)[0]!.image!.texture).toBe(-1);
    expect(findTexts(ui.root)).toEqual([]);

    // Empty prefab (undefined) releases portrait ref and shows fallback
    prefab.set(undefined);
    frames(1);
    expect(findImages(ui.root).length).toBe(0);
    expect(findTexts(ui.root)).toEqual(["Empty"]);
    expect(mock.activeRefs.size).toBe(0);

    // Errored prefab reports onError and renders fallback
    mock.setError("broken", new Error("bad prefab"));
    prefab.set({ id: "broken" });
    frames(1);
    expect(errors.length).toBe(1);
    expect(findTexts(ui.root)).toEqual(["Empty"]);

    // Unhandled error without fallback or onError throws explicitly
    expect(() =>
      setup(() => <PrefabPortrait source={mock.source} prefab={{ id: "broken" }} />),
    ).toThrow(/bad prefab/);
  });

  test("applies custom theme kitParts and instance skin overrides with reactive state", () => {
    const mock = createMockPortraitSource();
    mock.setReady("mage", false);
    const theme = createTheme(darkTheme, {
      parts: kitParts({
        "portrait.root": (s) => ({
          background: s.status === "loading" ? 0x222233 : 0x334455,
          radius: 12,
        }),
        "portrait.frame": {
          borderWidth: 2,
          borderColor: 0xabcdef,
          radius: 12,
        },
      }),
    });

    const { ui, frames } = setup(
      () => (
        <Box gap="md">
          <PrefabPortrait
            source={mock.source}
            prefab={{ id: "mage" }}
            loading={() => <Text>Wait</Text>}
          />
          <PrefabPortrait
            source={mock.source}
            prefab={{ id: "warrior" }}
            skin={{
              root: { background: 0x654321, radius: 4 },
              frame: { borderWidth: 4, borderColor: 0xff00aa, radius: 4 },
            }}
          />
        </Box>
      ),
      theme,
    );

    const portraits = findPortraits(ui.root);
    expect(portraits.length).toBe(2);
    const themedRoot = portraits[0]!;
    const themedFrame = themedRoot.children[themedRoot.children.length - 1]!;
    expect(themedRoot.resolved.background).toBe(0x222233);
    expect(themedRoot.resolved.radius).toBe(12);
    expect(themedFrame.resolved.borderWidth).toBe(2);
    expect(themedFrame.resolved.borderColor).toBe(0xabcdef);

    // Instance skin overrides theme kitParts
    const skinnedRoot = portraits[1]!;
    const skinnedFrame = skinnedRoot.children[skinnedRoot.children.length - 1]!;
    expect(skinnedRoot.resolved.background).toBe(0x654321);
    expect(skinnedFrame.resolved.borderWidth).toBe(4);
    expect(skinnedFrame.resolved.borderColor).toBe(0xff00aa);

    // Theme root style updates reactively when status transitions loading -> ready
    mock.setReady("mage", true);
    frames(2);
    expect(themedRoot.resolved.background).toBe(0x334455);
  });

  test("default portrait.frame is static and does not eagerly subscribe to status or fit", () => {
    const mock = createMockPortraitSource();
    mock.setReady("ranger", false);
    const fit = signal<"contain" | "cover">("contain");

    const { ui, frames } = setup(() => (
      <PrefabPortrait
        source={mock.source}
        prefab={{ id: "ranger" }}
        fit={fit}
        loading={() => <Text>Wait</Text>}
      />
    ));

    const root = findPortraits(ui.root)[0]!;
    const defaultFrame = root.children[root.children.length - 1]!;
    expect(defaultFrame.styleDirty).toBe(false);

    // Changing fit and transitioning loading -> ready must not mark default static frame dirty
    fit.set("cover");
    expect(defaultFrame.styleDirty).toBe(false);
    mock.setReady("ranger", true);
    frames(2);
    expect(defaultFrame.styleDirty).toBe(false);
  });

  test("releases portrait ref cleanly when unmounted via Show", () => {
    const mock = createMockPortraitSource();
    const visible = signal(true);

    const { ui, frames } = setup(() =>
      Show(visible, () => <PrefabPortrait source={mock.source} prefab={{ id: "rogue" }} />),
    );

    expect(mock.activeRefs.get(-1)).toBe(1);
    expect(findImages(ui.root).length).toBe(1);

    visible.set(false);
    frames(1);
    expect(findImages(ui.root).length).toBe(0);
    expect(mock.activeRefs.size).toBe(0);
    expect(mock.totalReleases()).toBe(1);
  });

  test("unwraps reactive width and height getters and re-resolves when signal dimensions change", () => {
    const mock = createMockPortraitSource();
    const size = signal(210);

    const { ui, frames, unmount } = setup(() => (
      <PrefabPortrait
        source={mock.source}
        prefab={{ id: "giant" }}
        width={() => size()}
        height={size}
      />
    ));

    expect(mock.requests[0]).toMatchObject({ width: 210, height: 210 });
    expect(findImages(ui.root)[0]!.image!.texture).toBe(-1);
    expect(mock.activeRefs.get(-1)).toBe(1);

    size.set(280);
    frames(1);
    expect(mock.requests[1]).toMatchObject({ width: 280, height: 280 });
    expect(findImages(ui.root)[0]!.image!.texture).toBe(-2);
    expect(mock.activeRefs.get(-1)).toBeUndefined();
    expect(mock.activeRefs.get(-2)).toBe(1);

    // Non-positive resolved width/height falls back to 64
    size.set(0);
    frames(1);
    expect(mock.requests[2]).toMatchObject({ width: 64, height: 64 });
    expect(findImages(ui.root)[0]!.image!.texture).toBe(-3);
    expect(mock.activeRefs.get(-2)).toBeUndefined();
    expect(mock.activeRefs.get(-3)).toBe(1);

    unmount();
    expect(mock.activeRefs.size).toBe(0);
  });
});
