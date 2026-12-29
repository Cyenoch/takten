import { expect, test } from "bun:test";
import { join } from "node:path";
import { Animations, animationPlugin } from "@takten/animation";
import { animationKinds } from "@takten/animation/authoring";
import { compileTimelineData, validateSpatialSequence } from "@takten/animation/documents";
import { assetsPlugin } from "@takten/assets";
import { camera3D, Camera3D, cameraPlugin } from "@takten/camera";
import { EditSession, findDataKind, parseData } from "@takten/commands";
import { createApp, type App, type AppOptions } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { headlessRender } from "@takten/render";
import { ComponentRegistry, defineScene } from "@takten/scene";
import { addTransform3D, Transform2D, transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { act, createElement } from "react";

import { EMPTY_CONTENT_META, EMPTY_CONTENT_SNAPSHOT } from "../../contentTypes";
import type { EditorService, Store } from "../../client/api";
import type { EditorProvider } from "../../client/hooks";
import { sequenceWords as w } from "../../client/messages/sequence";
import type { TooltipProvider } from "../../ui";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom, loadTestCreateRoot } from "../../ui/testDomHarness";
import { newSequence, sequenceCommand, setChannel } from "./sequenceEditing";
import type { SequenceTransport } from "./sequenceTransport";
import type { SequenceView } from "./sequenceView";

const path = "sequence.timeline.json";
const file = "assets/" + path;
type Export = EditorService["service"]["exportMovie"];
type Movie = Awaited<ReturnType<Export>>;

type Modules = {
  SequenceView: typeof SequenceView;
  SequenceTransport: typeof SequenceTransport;
  EditorProvider: typeof EditorProvider;
  Store: typeof Store;
  TooltipProvider: typeof TooltipProvider;
};

const origin = { kind: "actor", id: "traveller", property: "x" };
const speed = { ...origin, property: "speed" };
const lens = { kind: "camera3d", id: "main", property: "focalLength" };

async function workspace() {
  const createRoot = await loadTestCreateRoot();
  const source = join(import.meta.dir, "../..");
  const { mods } = await compileEditorTestModule<Modules>({
    resolveFrom: import.meta.dir,
    code: `
      export { SequenceTransport } from ${JSON.stringify(join(import.meta.dir, "sequenceTransport.ts"))};
      export { SequenceView } from ${JSON.stringify(join(import.meta.dir, "sequenceView.tsx"))};
      export { EditorProvider } from ${JSON.stringify(join(source, "client/hooks.ts"))};
      export { Store } from ${JSON.stringify(join(source, "client/store.ts"))};
      export { TooltipProvider } from ${JSON.stringify(join(source, "ui/index.ts"))};
    `,
  });
  const dom = installTestDom({ clientWidth: () => 640, clientHeight: () => 240 });
  Object.assign(dom.doc, { fonts: { ready: Promise.resolve() } });
  Object.assign(window, { screen: { width: 640, height: 360 } });
  const media = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: window.matchMedia });
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const registry = new ComponentRegistry();
  const kinds = animationKinds({ registry });
  const data = parseData(
    findDataKind(kinds, file)!,
    JSON.stringify(
      setChannel(setChannel(newSequence({ id: "room" }, 60), origin, 0, 12), speed, 0, 2),
    ),
    file,
  );
  const session = new EditSession({
    registry,
    kinds,
    documents: new Map(),
    data: new Map([[file, data]]),
  });
  const current = () => validateSpatialSequence(session.data.get(file), file);
  const state = new mods.Store({
    connection: "open",
    status: { revision: 0, sourceDrafts: {} as Record<string, string> },
    data: session.data,
    documents: new Map(),
    assets: [],
  });
  const errors: unknown[] = [];
  const jobs: {
    input: Parameters<Export>[0];
    progress: Parameters<Export>[1];
    signal: AbortSignal;
    resolve: (movie: Movie) => void;
    reject: (error: Error) => void;
  }[] = [];
  let app: App;
  let actor: EntityId;
  const entered: number[] = [];
  const closed: number[] = [];
  const sequence = () => {
    const paths = app.get(Animations);
    return paths.spatialSequenceOf(paths.timeline(path));
  };
  const room = defineScene({
    id: "room",
    onEnter(ctx) {
      const game = app;
      const paths = game.get(Animations);
      const handle = paths.timeline(path);
      ctx.onCleanup(paths.bindSpatialSequence(handle, () => game.stepIndex));
      const start = Number(sequence().valueAt("actor", "traveller", "x", 0));
      entered.push(start);
      ctx.onCleanup(() => {
        closed.push(start);
      });
      actor = ctx.spawn();
      ctx.world.add(actor, Transform2D, { x: start });
      const camera = ctx.spawn();
      addTransform3D(ctx.world, camera);
      ctx.world.add(camera, Camera3D);
    },
  });
  const content = {
    status: "ready",
    buildId: "test",
    version: 1,
    meta: EMPTY_CONTENT_META,
    snapshot: EMPTY_CONTENT_SNAPSHOT,
  };
  let available = true;
  let owner = "preview";
  const editor = {
    contentState: new mods.Store(content),
    allDataKinds: kinds,
    assetPathOf: (name: string) => name.slice(7),
    extensions: new mods.Store({ dataFiles: [{ suffix: ".timeline.json", compiled: true }] }),
    project: {
      registry,
      generatedFiles: [],
      game: {
        inputs: [],
        scenes: [room],
        configure: (options: AppOptions) =>
          Effect.succeed(
            createApp({ ...options, maxEntities: 16 })
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(animationPlugin())
              .use(cameraPlugin)
              .use(transform3D({ storage: "simulation" }))
              .use(camera3D({ storage: "simulation" }))
              .use(headlessRender())
              .system("update", "walk", ({ world }) => () => {
                const increment = Number(sequence().valueAt("actor", "traveller", "speed", 0));
                world.setField(
                  actor,
                  Transform2D,
                  "x",
                  world.getField(actor, Transform2D, "x") + increment,
                );
              })
              .startup((started) => {
                app = started;
              }),
          ),
      },
    },
    connection: Object.assign(state, {
      request: async () => ({ revision: String(state.state.status.revision) }),
    }),
    requireContent() {
      if (!available) throw new Error("No scene for this binding");
      return content;
    },
    report: (error: unknown) => errors.push(error),
    sendAll: async (...[label, commands, expected]: Parameters<EditorService["sendAll"]>) => {
      expect(await expected).toBe(String(state.state.status.revision));
      session.runBatch(commands, "user:editor", { label });
      state.set({
        data: session.data,
        status: { ...state.state.status, revision: state.state.status.revision + 1 },
      });
      return true;
    },
    service: {
      post: async () => {
        const { revision, sourceDrafts } = state.state.status;
        const selected = sourceDrafts[file] ? setChannel(current(), lens, 0, 85) : current();
        return {
          source: "session",
          revision: owner + "-" + revision,
          snapshot: content.snapshot,
          documents: {},
          data: { [file]: selected },
          animations: { [path]: JSON.stringify(compileTimelineData(selected, path)) },
          playedByCode: [],
          modified: [file],
          assets: [],
        };
      },
      exportMovie: ((input, progress, signal) =>
        new Promise<Movie>((resolve, reject) => {
          jobs.push({ input, progress, signal, resolve, reject });
        })) satisfies Export,
    },
  } as unknown as EditorService;
  const button = (name: string) =>
    container
      .querySelectorAll("button")
      .find((node) => node.textContent === name || node.getAttribute("aria-label") === name)!;
  return {
    mods,
    editor,
    container,
    state,
    current,
    button,
    jobs,
    errors,
    entered,
    closed,
    sequence,
    setAvailable(value: boolean) {
      available = value;
    },
    handoff() {
      owner = "handoff";
      state.set({ status: { ...state.state.status } });
    },
    position: () => [app.stepIndex, app.world.getField(actor, Transform2D, "x")],
    hash: () => app.world.stateHash(),
    holdClose: (until: Promise<void>) => app.onDispose(() => Effect.promise(() => until)),
    frame: () => dom.flushRaf(),
    async show() {
      await act(async () => {
        root.render(
          createElement(
            mods.EditorProvider,
            { value: editor },
            createElement(mods.TooltipProvider, null, createElement(mods.SequenceView, { file })),
          ),
        );
      });
    },
    async [Symbol.asyncDispose]() {
      await act(async () => root.unmount());
      if (media) Object.defineProperty(globalThis, "matchMedia", media);
      else Reflect.deleteProperty(globalThis, "matchMedia");
      dom.cleanup();
    },
  };
}

test(
  "the sequence workspace cuts at keyboard steps, discards lost drags and owns movie progress",
  async () => {
    const ui = await workspace();
    const { container, button, current, state, errors, jobs } = ui;
    try {
      ui.setAvailable(false);
      await ui.show();
      expect(container.textContent).toContain("No scene for this binding");
      expect(button(w.export).hasAttribute("disabled")).toBe(true);
      const timeline = container.querySelector('[role="application"]')!;
      await act(async () => {
        timeline.dispatchEvent({
          type: "keydown",
          key: "ArrowRight",
          shiftKey: true,
          bubbles: true,
        });
        button(w.cut).click();
      });
      expect(current().spatial.shots.map((s) => s.time)).toEqual([0, 10]);
      await act(async () => {
        button(w.duplicate).click();
      });
      expect(current().spatial.shots[1]!.camera).not.toBe("main");
      const grid = container.querySelector("[data-keys]")!;
      const scale = Number(timeline.getAttribute("data-scale"));
      const point = (type: string, step: number) =>
        grid.dispatchEvent({
          type,
          button: 0,
          pointerId: 2,
          bubbles: true,
          cancelable: true,
          clientX: grid.getBoundingClientRect().left + 12 + (step / 60) * scale,
          clientY: grid.getBoundingClientRect().top + 12,
        });
      await act(async () => {
        point("pointerdown", 14);
        point("pointermove", 20);
      });
      await act(async () => {
        point("lostpointercapture", 20);
      });
      expect(current().spatial.shots[1]!.time).toBe(10);
      expect(state.state.status.revision).toBe(2);
      await act(async () => {
        point("pointerdown", 14);
        point("pointermove", 20);
        point("pointerup", 20);
      });
      expect(current().spatial.shots[1]!.time).toBe(16);
      expect(state.state.status.revision).toBe(3);
      expect(errors).toEqual([]);
      ui.setAvailable(true);
      await act(async () => button(w.retry).click());
      await act(ui.frame);
      expect(container.querySelector('[role="alert"]')?.textContent).toBeUndefined();
      expect(button(w.export).hasAttribute("disabled")).toBe(false);
      await act(async () => {
        state.set({ status: { revision: 3, sourceDrafts: { [file]: "other:1" } } });
      });
      await act(ui.frame);
      expect(button(w.export).hasAttribute("disabled")).toBe(true);
      expect(container.textContent).toContain(w.draftConflict);
      await act(async () => {
        state.set({ status: { revision: 3, sourceDrafts: {} } });
      });
      await act(ui.frame);
      const scenes = ui.entered.length;
      await act(async () => ui.handoff());
      await act(ui.frame);
      expect(ui.entered).toHaveLength(scenes);
      await act(async () => {
        button(w.export).click();
      });
      expect(jobs[0]!.input).toEqual({ file, expectedRevision: "handoff-3" });
      await act(async () => {
        jobs[0]!.progress({ phase: "rendering", frame: 2, frames: 10 });
      });
      expect(container.textContent).toContain("2 / 10");
      await act(async () => {
        button(w.cancel).click();
      });
      expect(jobs[0]!.signal.aborted).toBe(true);
      await act(async () => {
        button(w.export).click();
      });
      const movie = {
        _tag: "Complete" as const,
        path: "clips/second.mp4",
        frames: 90,
        fps: 30,
        revision: "handoff-3",
      };
      await act(async () => {
        jobs[1]!.resolve(movie);
      });
      await act(async () => {
        jobs[0]!.resolve({ ...movie, path: "clips/cancelled.mp4" });
      });
      expect(container.textContent).toContain("clips/second.mp4");
      expect(container.textContent).not.toContain("clips/cancelled.mp4");
      await act(async () => {
        button(w.export).click();
      });
      await act(async () => {
        jobs[2]!.reject(new Error("Encoding failed"));
      });
      expect(container.textContent).toContain("Encoding failed");
      await act(async () => {
        button(w.export).click();
      });
    } finally {
      await ui[Symbol.asyncDispose]();
    }
    expect(jobs[3]!.signal.aborted).toBe(true);
  },
  EDITOR_TEST_BUILD_TIMEOUT_MS,
);

test(
  "sequence edits re-enter the scene at the requested step and reuse it for camera edits",
  async () => {
    await using ui = await workspace();
    const { editor, mods, current, position, frame } = ui;
    const clock = new mods.SequenceTransport(current());
    const stop = clock.mount(editor, document.createElement("div"), file);
    const move = async (tick: number) => {
      clock.seek(tick);
      await frame();
      expect(clock.screen.state.shown?.step).toBe(tick);
      return position();
    };
    try {
      await frame();
      expect(position()).toEqual([0, 12]);
      expect(await move(91)).toEqual([91, 194]);
      const revised = setChannel(current(), origin, 0, 48);
      clock.replace(revised);
      await frame();
      expect(position()).toEqual([91, 230]);
      const replay = ui.hash();
      expect(await move(0)).toEqual([0, 48]);
      expect(await move(91)).toEqual([91, 230]);
      expect(ui.hash()).toBe(replay);
      clock.replace(setChannel(revised, lens, 0, 70));
      await frame();
      expect(position()).toEqual([91, 230]);
      expect(ui.sequence().valueAt("camera3d", "main", "focalLength", 0)).toBe(70);
      expect(clock.screen.state.status).toEqual({ kind: "ready", revision: undefined });
      expect(ui.entered).toEqual([12, 48]);
      expect(ui.closed).toEqual([12]);
      await editor.sendAll(
        "document.write",
        [sequenceCommand(file, revised)],
        Promise.resolve("0"),
      );
      clock.replace(current());
      await frame();
      expect(position()).toEqual([91, 230]);
      expect(ui.hash()).toBe(replay);
      expect(clock.screen.state.status).toEqual({ kind: "ready", revision: "preview-1" });
      expect(ui.entered).toEqual([12, 48]);
      clock.replace({ ...revised, spatial: { ...revised.spatial, scene: { id: "missing" } } });
      await frame();
      expect(clock.screen.state.status.kind).toBe("failed");
      clock.replace(current());
      await frame();
      expect(clock.screen.state.status).toEqual({ kind: "ready", revision: "preview-1" });
      expect(ui.hash()).toBe(replay);
      clock.replace(setChannel(revised, speed, 0, 4));
      await frame();
      expect(position()).toEqual([91, 412]);
      clock.replace(current());
      await frame();
      expect(position()).toEqual([91, 230]);
    } finally {
      stop();
    }
    expect(ui.closed).toEqual(ui.entered);
  },
  EDITOR_TEST_BUILD_TIMEOUT_MS,
);

test(
  "the latest seek wins during scene entry and closing releases unfinished previews",
  async () => {
    await using ui = await workspace();
    const clock = new ui.mods.SequenceTransport(ui.current());
    const canvas = document.createElement("div");
    const fonts = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    Object.assign(document.fonts, { ready: fonts.promise });
    const stop = clock.mount(ui.editor, canvas, file);
    try {
      await ui.frame();
      expect(ui.entered).toEqual([12]);
      clock.replace(setChannel(ui.current(), lens, 0, 65));
      await ui.frame();
      expect(ui.entered).toEqual([12]);
      expect(ui.closed).toEqual([]);
      ui.holdClose(cleanup.promise);
      clock.replace(setChannel(ui.current(), origin, 0, 48));
      clock.seek(21);
      clock.seek(91);
      await ui.frame();
      expect(canvas.querySelectorAll("canvas")).toHaveLength(1);
      expect(ui.entered).toEqual([12]);
      cleanup.resolve();
      await ui.frame();
      expect(ui.closed).toEqual([12]);
      expect(ui.entered).toEqual([12, 48]);
      expect(canvas.querySelectorAll("canvas")).toHaveLength(1);
      fonts.resolve();
      await ui.frame();
      expect(ui.position()).toEqual([91, 230]);
      expect(clock.screen.state.shown?.step).toBe(91);
      const pending = Promise.withResolvers<void>();
      Object.assign(document.fonts, { ready: pending.promise });
      clock.replace(ui.current());
      await ui.frame();
      stop();
      pending.resolve();
      await ui.frame();
      expect(canvas.querySelectorAll("canvas")).toHaveLength(0);
      expect(ui.closed).toEqual([12, 48, 12]);
      expect(clock.screen.state.shown).toBeUndefined();
    } finally {
      fonts.resolve();
      cleanup.resolve();
      stop();
    }
  },
  EDITOR_TEST_BUILD_TIMEOUT_MS,
);
