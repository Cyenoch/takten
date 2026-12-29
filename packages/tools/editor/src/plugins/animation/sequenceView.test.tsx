import { expect, test } from "bun:test";
import { join } from "node:path";
import { animationKinds } from "@takten/animation/authoring";
import { validateSpatialSequence } from "@takten/animation/documents";
import { EditSession, findDataKind, parseData } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";
import { act, createElement } from "react";

import type { EditorService, Store } from "../../client/api";
import type { EditorProvider } from "../../client/hooks";
import { sequenceWords as w } from "../../client/messages/sequence";
import type { TooltipProvider } from "../../ui";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom, loadTestCreateRoot } from "../../ui/testDomHarness";
import { newSequence } from "./sequenceEditing";
import type { SequenceView } from "./sequenceView";

const file = "assets/sequence.timeline.json";
type Export = EditorService["service"]["exportMovie"];
type Movie = Awaited<ReturnType<Export>>;

type Modules = {
  SequenceView: typeof SequenceView;
  EditorProvider: typeof EditorProvider;
  Store: typeof Store;
  TooltipProvider: typeof TooltipProvider;
};

test(
  "the sequence workspace cuts at keyboard steps, discards lost drags and owns movie progress",
  async () => {
    const createRoot = await loadTestCreateRoot();
    const source = join(import.meta.dir, "../..");
    const { mods } = await compileEditorTestModule<Modules>({
      resolveFrom: import.meta.dir,
      code: `
      export { SequenceView } from ${JSON.stringify(join(import.meta.dir, "sequenceView.tsx"))};
      export { EditorProvider } from ${JSON.stringify(join(source, "client/hooks.ts"))};
      export { Store } from ${JSON.stringify(join(source, "client/store.ts"))};
      export { TooltipProvider } from ${JSON.stringify(join(source, "ui/index.ts"))};
    `,
    });
    const dom = installTestDom({ clientWidth: () => 640, clientHeight: () => 240 });
    const container = dom.doc.createElement("div");
    dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const registry = new ComponentRegistry();
    const kinds = animationKinds({ registry });
    const data = parseData(
      findDataKind(kinds, file)!,
      JSON.stringify(newSequence("room.scene", 60)),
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
      status: { revision: 0 },
      data: session.data,
      documents: new Map(),
      assets: [],
    });
    const errors: unknown[] = [];
    const jobs: {
      progress: Parameters<Export>[1];
      signal: AbortSignal;
      resolve: (movie: Movie) => void;
      reject: (error: Error) => void;
    }[] = [];
    const editor = {
      connection: Object.assign(state, {
        request: async () => ({ revision: String(state.state.status.revision) }),
      }),
      requireContent() {
        throw new Error("No scene for this binding");
      },
      report: (error: unknown) => errors.push(error),
      sendAll: async (...[label, commands, expected]: Parameters<EditorService["sendAll"]>) => {
        expect(await expected).toBe(String(state.state.status.revision));
        session.runBatch(commands, "user:editor", { label });
        state.set({ data: session.data, status: { revision: state.state.status.revision + 1 } });
        return true;
      },
      service: {
        exportMovie: ((input, progress, signal) =>
          new Promise<Movie>((resolve, reject) => {
            expect(input).toEqual({ file, expectedRevision: String(state.state.status.revision) });
            jobs.push({ progress, signal, resolve, reject });
          })) satisfies Export,
      },
    } as unknown as EditorService;
    const button = (name: string) =>
      container
        .querySelectorAll("button")
        .find((node) => node.textContent === name || node.getAttribute("aria-label") === name)!;
    try {
      await act(async () => {
        root.render(
          createElement(
            mods.EditorProvider,
            { value: editor },
            createElement(mods.TooltipProvider, null, createElement(mods.SequenceView, { file })),
          ),
        );
      });
      expect(container.textContent).toContain("No scene for this binding");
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
      await act(async () => {
        button(w.export).click();
      });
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
        revision: "3",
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
      await act(async () => root.unmount());
      dom.cleanup();
    }
    expect(jobs[3]!.signal.aborted).toBe(true);
  },
  EDITOR_TEST_BUILD_TIMEOUT_MS,
);
