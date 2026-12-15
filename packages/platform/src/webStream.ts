import { Emitter } from "./emitter";
import type { AudioStreamEvent, PlatformAudioStream } from "./types";

/** An `<audio>` element that is never in the page. */
export function webAudioStream(): PlatformAudioStream {
  const audio = new Audio();
  audio.preload = "auto";
  const events = new Emitter<AudioStreamEvent>();
  const abort = new AbortController();
  const { signal } = abort;
  audio.addEventListener("canplay", () => events.emit({ type: "canplay" }), { signal });
  audio.addEventListener("ended", () => events.emit({ type: "ended" }), { signal });
  audio.addEventListener(
    "error",
    () =>
      events.emit({ type: "error", message: audio.error?.message || `code ${audio.error?.code}` }),
    { signal },
  );
  return {
    get src() {
      return audio.src;
    },
    set src(value) {
      audio.src = value;
    },
    get volume() {
      return audio.volume;
    },
    set volume(value) {
      audio.volume = Math.min(1, Math.max(0, value));
    },
    get loop() {
      return audio.loop;
    },
    set loop(value) {
      audio.loop = value;
    },
    get currentTime() {
      return audio.currentTime;
    },
    get duration() {
      return Number.isFinite(audio.duration) ? audio.duration : 0;
    },
    play() {
      // Rejected until the page had a gesture; the caller plays again on resume.
      audio.play().catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === "NotAllowedError")) {
          events.emit({ type: "error", message: String(error) });
        }
      });
    },
    pause: () => audio.pause(),
    stop() {
      audio.pause();
      audio.currentTime = 0;
    },
    seek(seconds) {
      audio.currentTime = seconds;
    },
    onEvent: (listener) => events.on(listener),
    destroy() {
      abort.abort();
      events.clear();
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    },
  };
}
