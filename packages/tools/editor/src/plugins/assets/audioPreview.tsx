import * as stylex from "@stylexjs/stylex";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import { IconButton, shared } from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";

export const WAVEFORM_BAR_COUNT = 36;
const FALLBACK_BAR_HEIGHT = 0.22;
const MIN_PEAK_HEIGHT = 0.14;

let activeAudioStopper: (() => void) | null = null;

/** Registers the active audio preview stopper, halting any previous preview first. */
export function claimAudioPreview(stop: () => void): void {
  const prev = activeAudioStopper;
  activeAudioStopper = stop;
  if (prev && prev !== stop) {
    prev();
  }
}

/** Releases an audio preview stopper when that preview is no longer active. */
export function releaseAudioPreview(stop: () => void): void {
  if (activeAudioStopper === stop) {
    activeAudioStopper = null;
  }
}

/** Downsamples PCM samples into normalized `[0.14, 1]` peak bars for waveform rendering. */
export function extractWaveformPeaks(
  samples: Float32Array | readonly number[],
  barCount = WAVEFORM_BAR_COUNT,
): readonly number[] {
  const count = Math.max(1, Math.floor(barCount));
  if (samples.length === 0) {
    return Array.from({ length: count }, () => FALLBACK_BAR_HEIGHT);
  }
  const bucketSize = samples.length / count;
  const rawPeaks: number[] = [];
  let maxPeak = 0;
  for (let i = 0; i < count; i++) {
    const start = Math.floor(i * bucketSize);
    const end = Math.max(start + 1, Math.floor((i + 1) * bucketSize));
    let peak = 0;
    for (let j = start; j < end && j < samples.length; j++) {
      const abs = Math.abs(samples[j] ?? 0);
      if (abs > peak) peak = abs;
    }
    rawPeaks.push(peak);
    if (peak > maxPeak) maxPeak = peak;
  }
  if (maxPeak <= 0) {
    return Array.from({ length: count }, () => FALLBACK_BAR_HEIGHT);
  }
  return rawPeaks.map((p) => Math.min(1, Math.max(MIN_PEAK_HEIGHT, p / maxPeak)));
}

/** Formats audio time in seconds as `m:ss`. */
export function formatAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/** Formats clip duration so sub-second SFX (e.g. `0.408s`) display `0:01` instead of `0:00`. */
export function formatAudioDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  return formatAudioTime(seconds < 1 ? 1 : seconds);
}

/** Clamps a horizontal pointer position inside a waveform bounding box to `[0, 1]`. */
export function clampSeekRatio(
  clientX: number,
  rect: { readonly left: number; readonly width: number },
): number {
  if (rect.width <= 0) return 0;
  return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
}

const styles = stylex.create({
  root: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    width: "100%",
    paddingInline: space.s,
    paddingBlock: space.xs,
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.line,
    backgroundColor: color.field,
    userSelect: "none",
  },
  track: {
    position: "relative",
    flex: "1 1 0",
    minWidth: 48,
    height: 28,
    display: "flex",
    alignItems: "center",
    gap: 2,
    paddingInline: 2,
    cursor: "pointer",
    touchAction: "none",
    borderRadius: radius.sm,
  },
  bar: {
    flex: "1 1 0",
    minWidth: 1,
    borderRadius: 1,
    backgroundColor: color.lineStrong,
    pointerEvents: "none",
  },
  barPlayed: {
    backgroundColor: color.accent,
  },
  playhead: {
    position: "absolute",
    top: 2,
    bottom: 2,
    width: 1,
    backgroundColor: color.ink,
    pointerEvents: "none",
  },
  duration: {
    flexShrink: 0,
    color: color.muted,
    fontSize: size.small,
    whiteSpace: "nowrap",
  },
});

const DEFAULT_BARS = extractWaveformPeaks([], WAVEFORM_BAR_COUNT);

function resolveAudioContextCtor(): (new () => AudioContext) | null {
  const host = globalThis as {
    readonly AudioContext?: new () => AudioContext;
    readonly webkitAudioContext?: new () => AudioContext;
  };
  return host.AudioContext ?? host.webkitAudioContext ?? null;
}

/** Seekable audio waveform preview with duration readout and full Web Audio cleanup. */
export function AudioWaveformPreview({ url }: { readonly url: string }) {
  const [peaks, setPeaks] = useState<readonly number[]>(DEFAULT_BARS);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const rafRef = useRef(0);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const pendingTimeRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const playGenRef = useRef(0);
  const stopImplRef = useRef<() => void>(() => {});
  const stopSelf = useCallback(() => {
    stopImplRef.current();
  }, []);

  const cancelFrameLoop = () => {
    if (rafRef.current !== 0 && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
  };

  const disposeAudio = () => {
    playGenRef.current += 1;
    releaseAudioPreview(stopSelf);
    cancelFrameLoop();
    const audio = audioRef.current;
    if (audio) {
      audio.onloadedmetadata = null;
      audio.ondurationchange = null;
      audio.ontimeupdate = null;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.src = "";
      audioRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      disposeAudio();
    };
  }, []);

  useEffect(() => {
    disposeAudio();
    pendingTimeRef.current = null;
    setPeaks(DEFAULT_BARS);
    setDuration(0);
    setCurrentTime(0);
    setPlaying(false);

    const AudioCtx = resolveAudioContextCtor();
    if (!AudioCtx || typeof fetch !== "function") return;

    let cancelled = false;
    const controller = new AbortController();
    let decodeCtx: AudioContext | null = null;

    const closeDecodeCtx = () => {
      const ctx = decodeCtx;
      decodeCtx = null;
      if (ctx) {
        void ctx.close().catch(() => {});
      }
    };

    void (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok || cancelled) return;
        const arrayBuffer = await response.arrayBuffer();
        if (cancelled) return;
        decodeCtx = new AudioCtx();
        const decoded = await decodeCtx.decodeAudioData(arrayBuffer);
        if (cancelled) return;
        const channel =
          decoded.numberOfChannels > 0 ? decoded.getChannelData(0) : new Float32Array(0);
        if (mountedRef.current && !cancelled) {
          setPeaks(extractWaveformPeaks(channel, WAVEFORM_BAR_COUNT));
          setDuration(Number.isFinite(decoded.duration) ? decoded.duration : 0);
        }
      } catch {
        // Fallback bars remain visible when decode or fetch is aborted/unavailable.
      } finally {
        closeDecodeCtx();
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      closeDecodeCtx();
      disposeAudio();
    };
  }, [url]);

  const ensureAudio = (): HTMLAudioElement | null => {
    if (audioRef.current) return audioRef.current;
    if (typeof Audio === "undefined") return null;
    const audio = new Audio(url);
    audio.preload = "metadata";
    const syncMetadata = () => {
      if (!mountedRef.current) return;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(audio.duration);
      }
      if (pendingTimeRef.current !== null && audio.readyState >= 1) {
        const clamped = Math.min(audio.duration || pendingTimeRef.current, pendingTimeRef.current);
        audio.currentTime = Math.max(0, clamped);
        pendingTimeRef.current = null;
      }
    };
    audio.onloadedmetadata = syncMetadata;
    audio.ondurationchange = syncMetadata;
    audio.ontimeupdate = () => {
      if (!mountedRef.current) return;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(audio.duration);
      }
      setCurrentTime(audio.currentTime);
    };
    audio.onended = () => {
      playGenRef.current += 1;
      releaseAudioPreview(stopSelf);
      cancelFrameLoop();
      if (!mountedRef.current) return;
      setPlaying(false);
      setCurrentTime(0);
    };
    audio.onerror = () => {
      playGenRef.current += 1;
      releaseAudioPreview(stopSelf);
      cancelFrameLoop();
      if (!mountedRef.current) return;
      setPlaying(false);
    };
    audioRef.current = audio;
    return audio;
  };

  const tickProgress = () => {
    const audio = audioRef.current;
    if (!audio || audio.paused || !mountedRef.current) {
      rafRef.current = 0;
      return;
    }
    setCurrentTime(audio.currentTime);
    if (typeof requestAnimationFrame === "function") {
      rafRef.current = requestAnimationFrame(tickProgress);
    }
  };

  const stop = () => {
    playGenRef.current += 1;
    releaseAudioPreview(stopSelf);
    cancelFrameLoop();
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    pendingTimeRef.current = null;
    setCurrentTime(0);
    setPlaying(false);
  };
  stopImplRef.current = stop;

  const togglePlay = () => {
    if (playing) {
      stop();
      return;
    }
    const audio = ensureAudio();
    if (!audio) return;
    if (pendingTimeRef.current !== null && audio.readyState >= 1) {
      const clamped =
        Number.isFinite(audio.duration) && audio.duration > 0
          ? Math.min(audio.duration, pendingTimeRef.current)
          : pendingTimeRef.current;
      audio.currentTime = Math.max(0, clamped);
      pendingTimeRef.current = null;
    }
    const gen = ++playGenRef.current;
    claimAudioPreview(stopSelf);
    setPlaying(true);
    void audio.play().then(
      () => {
        if (!mountedRef.current || audioRef.current !== audio || playGenRef.current !== gen) {
          return;
        }
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          setDuration(audio.duration);
        }
        setCurrentTime(audio.currentTime);
        cancelFrameLoop();
        if (typeof requestAnimationFrame === "function") {
          rafRef.current = requestAnimationFrame(tickProgress);
        }
      },
      () => {
        if (mountedRef.current && audioRef.current === audio && playGenRef.current === gen) {
          releaseAudioPreview(stopSelf);
          setPlaying(false);
        }
      },
    );
  };

  const effectiveDuration =
    duration > 0
      ? duration
      : audioRef.current && Number.isFinite(audioRef.current.duration)
        ? audioRef.current.duration
        : 0;

  const seekToTime = (nextTime: number) => {
    const max = effectiveDuration;
    const clamped = max > 0 ? Math.min(max, Math.max(0, nextTime)) : Math.max(0, nextTime);
    setCurrentTime(clamped);
    const audio = audioRef.current;
    if (audio && audio.readyState >= 1) {
      audio.currentTime = clamped;
      pendingTimeRef.current = null;
    } else {
      pendingTimeRef.current = clamped;
    }
  };

  const seekFromClientX = (clientX: number) => {
    const track = trackRef.current;
    if (!track) return;
    const ratio = clampSeekRatio(clientX, track.getBoundingClientRect());
    seekToTime(ratio * effectiveDuration);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    draggingRef.current = true;
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic PointerEvents in automated environments have no active pointer id.
    }
    seekFromClientX(event.clientX);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    seekFromClientX(event.clientX);
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // Ignore if pointer capture was not active.
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (effectiveDuration <= 0) return;
    const step = Math.max(0.5, effectiveDuration * 0.05);
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      seekToTime(currentTime - step);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      seekToTime(currentTime + step);
    } else if (event.key === "Home") {
      event.preventDefault();
      seekToTime(0);
    } else if (event.key === "End") {
      event.preventDefault();
      seekToTime(effectiveDuration);
    }
  };

  const progress =
    effectiveDuration > 0 ? Math.min(1, Math.max(0, currentTime / effectiveDuration)) : 0;
  const playedBars = Math.round(progress * peaks.length);

  return (
    <div data-audio-preview="" {...stylex.props(styles.root)}>
      <IconButton
        small
        icon={playing ? "stop" : "play"}
        label={playing ? "Stop audio preview" : "Play audio preview"}
        onClick={togglePlay}
      />
      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label="Audio scrub"
        aria-valuemin={0}
        aria-valuemax={effectiveDuration}
        aria-valuenow={currentTime}
        data-audio-waveform=""
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
        onKeyDown={onKeyDown}
        {...stylex.props(styles.track, shared.focus)}
      >
        {peaks.map((peak, index) => (
          <span
            key={index}
            data-waveform-bar=""
            {...stylex.props(styles.bar, index < playedBars && styles.barPlayed)}
            style={{ height: `${Math.round(peak * 100)}%` }}
          />
        ))}
        {progress > 0 && (
          <span
            aria-hidden="true"
            data-audio-playhead=""
            {...stylex.props(styles.playhead)}
            style={{ left: `${(progress * 100).toFixed(2)}%` }}
          />
        )}
      </div>
      <span data-audio-duration="" {...stylex.props(shared.number, styles.duration)}>
        {`${formatAudioTime(currentTime)} / ${formatAudioDuration(effectiveDuration)}`}
      </span>
    </div>
  );
}
