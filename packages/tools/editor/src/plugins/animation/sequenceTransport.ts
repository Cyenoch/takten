import type { SpatialSequenceDoc } from "@takten/animation";
import { Effect } from "effect";
import { useEffect, useMemo, useState } from "react";

import {
  openSequencePreview,
  runEditorPromise,
  Store,
  type EditorService,
  type SequencePicture,
  type SequencePreview,
} from "../../client/api";
import { waveformPeaks, type Waveform } from "../../ui/waveform";
import { soundSources } from "./sequenceRows";

type Status =
  | { readonly kind: "opening" | "seeking" | "playing" | "ready" }
  | { readonly kind: "failed"; readonly message: string };

interface Screen {
  readonly step: number;
  readonly status: Status;
  readonly shown: SequencePicture | undefined;
  readonly urls: Readonly<Record<string, string>> | undefined;
}

export function messageOf(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

export class SequenceTransport {
  readonly screen = new Store<Screen>({
    step: 0,
    status: { kind: "opening" },
    shown: undefined,
    urls: undefined,
  });
  private preview: SequencePreview | undefined;

  constructor(private doc: SpatialSequenceDoc) {}

  readonly get = () => this.screen.state.step / this.doc.spatial.stepRate;
  readonly subscribe = this.screen.subscribe;

  mount(editor: EditorService, container: HTMLElement, file: string) {
    const controller = new AbortController();
    const { signal } = controller;
    this.screen.set({ status: { kind: "opening" }, shown: undefined, urls: undefined });
    const fail = (cause: unknown) => {
      if (!signal.aborted)
        this.screen.set({ status: { kind: "failed", message: messageOf(cause) } });
    };
    void openSequencePreview(
      editor,
      container,
      file,
      {
        sources: (urls) => this.screen.set({ urls }),
        picture: (shown, playing) => {
          if (!signal.aborted)
            this.screen.set({
              shown,
              step: shown.step,
              status: { kind: playing ? "playing" : "ready" },
            });
        },
        error: fail,
      },
      signal,
    ).then((preview) => {
      if (signal.aborted) return preview.dispose();
      this.preview = preview;
      this.seek(this.screen.state.step);
    }, fail);
    return () => {
      controller.abort();
      this.preview?.dispose();
      this.preview = undefined;
    };
  }

  replace(doc: SpatialSequenceDoc) {
    if (doc === this.doc) return;
    this.doc = doc;
    this.seek(this.screen.state.step);
  }

  seek(tick: number) {
    const step = Math.min(this.doc.duration - 1, Math.max(0, Math.round(tick)));
    if (!this.preview) {
      this.screen.set({ step });
      return;
    }
    this.screen.set({ step, status: { kind: "seeking" } });
    this.preview.seek(this.doc, step);
  }

  cut(direction: -1 | 1) {
    const { step } = this.screen.state;
    const { shots } = this.doc.spatial;
    const next =
      direction === 1 ? shots.find((s) => s.time > step) : shots.findLast((s) => s.time < step);
    this.seek(next?.time ?? (direction === 1 ? this.doc.duration - 1 : 0));
  }

  pause() {
    if (this.screen.state.status.kind !== "playing") return;
    this.preview?.pause();
    this.screen.set({ status: { kind: "ready" } });
  }

  toggle() {
    const { step, status } = this.screen.state;
    if (status.kind === "playing") return this.pause();
    if (status.kind !== "ready" || !this.preview) return;
    if (step === this.doc.duration - 1) return this.seek(0);
    this.screen.set({ status: { kind: "playing" } });
    this.preview.play();
  }
}

interface Sources {
  readonly waves: ReadonlyMap<string, Waveform>;
  readonly issues: readonly string[];
}

const empty: Sources = { waves: new Map(), issues: [] };

/** Decode each versioned source once. Keep only the peaks between edits. */
export function useWaveforms(doc: SpatialSequenceDoc, urls: Screen["urls"]): Sources {
  const key = useMemo(() => JSON.stringify(soundSources(doc)), [doc]);
  const [data, setData] = useState<{ key: string; urls: Screen["urls"]; sources: Sources }>();
  useEffect(() => {
    if (!urls) return;
    const names = JSON.parse(key) as string[];
    if (!names.length) return;
    const abort = new AbortController();
    const decode = Effect.gen(function* () {
      const context = new OfflineAudioContext(2, 1, 48000);
      const waves = new Map<string, Waveform>();
      const issues: string[] = [];
      yield* Effect.forEach(
        names,
        (name) =>
          Effect.tryPromise({
            try: async (signal) => {
              const url = urls[name];
              if (!url) throw new Error("Missing asset");
              const response = await fetch(url, { signal });
              if (!response.ok) throw new Error(response.status + " " + response.statusText);
              const audio = await context.decodeAudioData(await response.arrayBuffer());
              signal.throwIfAborted();
              const channels = Array.from({ length: audio.numberOfChannels }, (_, i) =>
                audio.getChannelData(i),
              );
              const peaks = waveformPeaks(channels, Math.ceil(audio.duration * 400));
              waves.set(name, { duration: audio.duration, peaks });
            },
            catch: (cause) => name + " · " + messageOf(cause),
          }).pipe(
            Effect.catch((issue) =>
              Effect.sync(() => {
                issues.push(issue);
              }),
            ),
          ),
        { concurrency: 3, discard: true },
      );
      return { waves, issues: issues.sort() };
    });
    const publish = (sources: Sources) => {
      if (!abort.signal.aborted) setData({ key, urls, sources });
    };
    void runEditorPromise(decode, abort.signal).then(publish, (cause) =>
      publish({ ...empty, issues: [messageOf(cause)] }),
    );
    return () => abort.abort();
  }, [key, urls]);
  return data?.key === key && data.urls === urls ? data.sources : empty;
}
