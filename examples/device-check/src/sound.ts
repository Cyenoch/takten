import { Assets } from "@takten/assets";
import { AudioMixer, DEFAULT_BUSES, type AudioFeature } from "@takten/audio";
import type { App } from "@takten/core";
import type { PlatformApi, PlatformAudioContext, PlatformAudioStream } from "@takten/platform";

import { Display } from "./display";
import { HOST_LIMIT, within } from "./limit";
import { deferred, type Person } from "./person";
import { quantile, spread, type Check, type Result } from "./results";

const HIT = "hit.wav";
/** 8 seconds, as a loop. */
const LOOP = "ambience.wav";

const FEATURES: readonly AudioFeature[] = [
  "reverb",
  "delay",
  "lowpass",
  "highpass",
  "compressor",
  "pan",
  "pitch",
];

export interface Bench {
  readonly app: App;
  readonly platform: PlatformApi;
  readonly person: Person;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const NODES = [
  "createGain",
  "createBufferSource",
  "createStereoPanner",
  "createDynamicsCompressor",
  "createBiquadFilter",
  "createDelay",
  "createChannelSplitter",
  "createChannelMerger",
] as const;

function tryNode(context: PlatformAudioContext, name: (typeof NODES)[number]): string {
  if (typeof context[name] !== "function") return `${name} missing`;
  try {
    const node =
      name === "createDelay"
        ? context.createDelay?.(1)
        : name === "createChannelSplitter" || name === "createChannelMerger"
          ? context[name]?.(2)
          : context[name]?.();
    node?.connect(context.destination);
    node?.disconnect();
    return `${name} ok`;
  } catch (error) {
    return `${name} threw ${messageOf(error)}`;
  }
}

async function decode(
  app: App,
  { clock, fetchBytes }: PlatformApi,
  context: PlatformAudioContext,
  path: string,
) {
  const bytes = await within(HOST_LIMIT, app.get(Display).run(fetchBytes(path)));
  const start = clock.now();
  const buffer = await within(HOST_LIMIT, context.decodeAudioData(bytes.buffer));
  return { buffer, milliseconds: clock.now() - start };
}

function outputOf(mixer: AudioMixer["Service"]): string {
  const { path, pan, rate, recovery } = mixer.output;
  return `${path}, ${pan}, ${rate ? "variable" : "fixed"} rate, ${recovery}`;
}

async function checkNodes({ app, platform }: Bench): Promise<Result[]> {
  const mixer = app.get(AudioMixer);
  const supported = FEATURES.map((name) => `${name} ${mixer.supports(name) ? "yes" : "no"}`);
  const features: Result = {
    state: "INFO",
    name: "mixer",
    text: [outputOf(mixer), ...supported].join(", "),
  };
  const context = platform.getAudioContext();
  if (!context) {
    const text = "the host has no usable one, so effects are streamed";
    return [{ state: "INFO", name: "audio context", text }, features];
  }
  const nodes = NODES.map((name) => tryNode(context, name));
  const { milliseconds } = await decode(app, platform, context, HIT);
  const isUsable = nodes.slice(0, 2).every((node) => node.endsWith(" ok"));
  return [
    {
      state: isUsable ? "PASS" : "FAIL",
      name: "audio context",
      text: `${context.state}, ${nodes.join(", ")}, decoded ${HIT} in ${milliseconds.toFixed(0)} ms`,
    },
    features,
  ];
}

const SECONDS_PER_LEVEL = 2;

/** Whether the host accepts them. How many are heard, only a recording tells. */
async function checkManyDecoded({ app, platform }: Bench): Promise<Result> {
  const name = "decoded sounds at once";
  const context = platform.getAudioContext();
  if (!context) return { state: "SKIP", name, text: "no audio context" };
  const { buffer } = await decode(app, platform, context, LOOP);
  const levels: string[] = [];
  for (const count of [8, 16, 24, 32]) {
    const playing: (() => void)[] = [];
    try {
      for (let i = 0; i < count; i++) {
        const gain = context.createGain();
        gain.gain.value = 1 / count;
        gain.connect(context.destination);
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.loop = true;
        source.connect(gain);
        source.start(0, i / 8);
        playing.push(() => {
          source.stop();
          source.disconnect();
          gain.disconnect();
        });
      }
      const heard = context.currentTime;
      const start = platform.clock.now();
      const { between } = await app.get(Display).record(SECONDS_PER_LEVEL);
      const audio = context.currentTime - heard;
      const wall = (platform.clock.now() - start) / 1000;
      levels.push(
        `${count}: audio clock ${(audio / wall).toFixed(3)} of real time, longest frame ${quantile(between, 1).toFixed(0)} ms`,
      );
    } catch (error) {
      // What the host refuses is what this is about.
      levels.push(`${count}: refused after ${playing.length}: ${messageOf(error)}`);
      break;
    } finally {
      for (const stop of playing) stop();
    }
  }
  return { state: "INFO", name, text: levels.join("; ") };
}

interface OpenStream {
  readonly stream: PlatformAudioStream;
  readonly seen: { canplay: boolean; error: string | undefined };
}

function openStream(platform: PlatformApi, src: string): OpenStream {
  const stream = platform.createAudioStream();
  const seen: OpenStream["seen"] = { canplay: false, error: undefined };
  stream.onEvent((event) => {
    if (event.type === "canplay") seen.canplay = true;
    if (event.type === "error") seen.error = event.message;
  });
  stream.volume = 0.05;
  stream.loop = true;
  stream.src = src;
  return { stream, seen };
}

/** Only the mini games play through streams, and Safari does not even load them before a touch. */
const noStreams = (name: string): Result => ({
  state: "SKIP",
  name,
  text: "the engine plays no streams in browsers",
});

async function checkManyStreams({ app, platform }: Bench): Promise<Result> {
  if (platform.name === "web") return noStreams("streams at once");
  const levels: string[] = [];
  for (const count of [4, 8, 10, 12]) {
    const open: OpenStream[] = [];
    try {
      while (open.length < count) open.push(openStream(platform, LOOP));
      for (const { stream } of open) stream.play();
      await app.get(Display).record(SECONDS_PER_LEVEL / 2);
      const before = open.map(({ stream }) => stream.currentTime);
      await app.get(Display).record(SECONDS_PER_LEVEL / 2);
      const moving = open.filter(({ stream }, i) => stream.currentTime !== before[i]).length;
      const ready = open.filter(({ seen }) => seen.canplay).length;
      const errors = new Set(open.flatMap(({ seen }) => seen.error ?? []));
      levels.push(
        `${count}: ${ready} ready, ${moving} move${errors.size > 0 ? `, errors: ${[...errors].join(" / ")}` : ""}`,
      );
    } catch (error) {
      levels.push(`${count}: refused after ${open.length}: ${messageOf(error)}`);
      break;
    } finally {
      for (const { stream } of open) stream.destroy();
    }
  }
  return { state: "INFO", name: "streams at once", text: levels.join("; ") };
}

const STREAM_STARTS = 10;

/** How long after `play()` a stream began, by its own clock. `musicLookahead` of the mini-game backend guesses it. */
async function checkStreamStart({ app, platform }: Bench): Promise<Result> {
  if (platform.name === "web") return noStreams("start of a stream");
  const { clock } = platform;
  const display = app.get(Display);
  const delays: number[] = [];
  const updates: number[] = [];
  const { stream, seen } = openStream(platform, LOOP);
  const name = "start of a stream";
  try {
    const deadline = clock.now() + 5000;
    while (!seen.canplay && clock.now() < deadline) await display.drawn();
    if (!seen.canplay) {
      return { state: "FAIL", name, text: seen.error ?? "not ready within 5 s" };
    }
    for (let i = 0; i < STREAM_STARTS; i++) {
      const start = clock.now();
      stream.play();
      const end = start + 1000;
      while (stream.currentTime === 0 && clock.now() < end) await display.drawn();
      if (stream.currentTime === 0) return { state: "FAIL", name, text: "its clock stands still" };
      delays.push(clock.now() - start - stream.currentTime * 1000);
      let last = stream.currentTime;
      let at = clock.now();
      while (clock.now() < start + 600) {
        await display.drawn();
        if (stream.currentTime === last) continue;
        updates.push(clock.now() - at);
        last = stream.currentTime;
        at = clock.now();
      }
      stream.stop();
      await display.record(0.1);
    }
  } finally {
    stream.destroy();
  }
  return {
    state: "INFO",
    name,
    text: `${spread(delays)} ms after play(), its clock moves every ${quantile(updates, 0.5).toFixed(0)} ms`,
  };
}

async function askLatency({ app, person }: Bench): Promise<Result[]> {
  const mixer = app.get(AudioMixer);
  const hit = app.get(Assets).asset("sound", HIT);
  await within(HOST_LIMIT, app.get(Display).run(app.get(Assets).whenLoaded([hit])));
  let taps = 0;
  const onPad = () => {
    taps++;
    mixer.play(hit);
  };
  const late = ["Together", "A little late", "Much later"];
  const lateness = await person.ask(
    "Tap the square several times. Do the sound and flash happen together?",
    late,
    { onPad },
  );
  const all = await person.ask("Did every tap make a sound?", ["All", "Sometimes missed", "None"]);
  return [
    {
      state: "INFO",
      name: "sound after a tap",
      text: ["together", "a little late", "clearly late"][lateness] ?? "",
    },
    {
      state: taps === 0 ? "SKIP" : all === 0 ? "PASS" : "FAIL",
      name: "every tap sounds",
      text: `${["all", "not all", "none"][all]} of ${taps}`,
    },
  ];
}

const SECTIONS = {
  bpm: 120,
  sections: { a: { files: "section-a.wav" }, b: { files: "section-b.wav" } },
} as const;

async function askSections({ app, platform, person }: Bench): Promise<Result> {
  const mixer = app.get(AudioMixer);
  const display = app.get(Display);
  const name = "change of a section";
  const changes = async () => {
    await within(HOST_LIMIT, mixer.playMusic(SECTIONS, { crossfade: 0 }));
    for (const section of ["b", "a", "b", "a"]) {
      await display.record(3);
      await within(HOST_LIMIT, mixer.setMusicSection(section));
    }
    await display.record(2);
  };
  const changing = changes();
  // Handled below; the person may take longer than the music.
  changing.catch(() => {});
  const gap = await person.ask(
    "When the beat changes pitch, is there a pause or a doubled beat? Listen through all 4 changes before answering",
    ["None", "A little", "Very clear"],
  );
  try {
    await changing;
  } finally {
    mixer.stopMusic(0);
  }
  const isWeb = platform.name === "web";
  return {
    state: isWeb ? (gap === 0 ? "PASS" : "FAIL") : "INFO",
    name,
    text: `${["no gap", "a small gap", "a clear gap"][gap]} heard`,
  };
}

async function askStereo({ app, person }: Bench): Promise<Result> {
  const mixer = app.get(AudioMixer);
  const display = app.get(Display);
  const assets = app.get(Assets);
  const hit = assets.asset("sound", HIT);
  await within(HOST_LIMIT, display.run(assets.whenLoaded([hit])));
  for (const x of [-100, 100]) {
    mixer.setListenerPoses([{ seat: 0, x: 0, y: 0, panDistance: 100 }]);
    mixer.playAt(hit, { x, y: 0 });
    await display.record(0.5);
  }
  const choices = ["Left then right", "Both centered", "Other or silent"];
  const heard = await person.ask("Where did the two taps come from?", choices);
  return {
    state: "INFO",
    name: "positioned taps",
    text: `${outputOf(mixer)}, ${choices[heard]}`,
  };
}

async function askBackground({ app, platform, person }: Bench): Promise<Result[]> {
  const mixer = app.get(AudioMixer);
  const display = app.get(Display);
  const assets = app.get(Assets);
  const [loop, hit] = [assets.asset("sound", LOOP), assets.asset("sound", HIT)];
  await within(HOST_LIMIT, display.run(assets.whenLoaded([loop, hit])));
  await within(HOST_LIMIT, mixer.playMusic("section-a.wav", { crossfade: 0, volume: 0.6 }));
  const voice = mixer.play(loop, { loop: true, pitch: 1.5, volume: 0.6 });
  const before = outputOf(mixer);
  const askSounds = async (when: string) => {
    const layers = await person.ask(`Which sounds did you hear ${when}?`, [
      "Beat and hum",
      "Beat only",
      "Hum only",
      "Neither",
    ]);
    const tap = await person.ask(`Did you also hear a single extra tap ${when}?`, ["Yes", "No"]);
    return [layers === 0 || layers === 1, layers === 0 || layers === 2, tap === 0];
  };
  const steps = { hidden: 0, shown: 0 };
  const interruptions = { began: 0, ended: 0 };
  let hiddenAt = 0;
  let away = 0;
  const { promise: back, resolve: returned } = deferred<void>();
  const stops = [
    platform.audioInterruption.onBegin(() => interruptions.began++),
    platform.audioInterruption.onEnd(() => interruptions.ended++),
    platform.lifecycle.onHide(() => {
      hiddenAt = platform.clock.now();
      steps.hidden = app.stepIndex;
    }),
    platform.lifecycle.onShow(() => {
      away = (platform.clock.now() - hiddenAt) / 1000;
      steps.shown = app.stepIndex;
      returned();
    }),
  ];
  try {
    await person.ask(
      "Listen for a beat and a steady hum. Return to the home screen for 5 seconds. Come back and wait for one extra tap before touching the screen.",
      ["Skip"],
      {
        done: back.then(() => "back"),
      },
    );
    if (away === 0) {
      return [{ state: "SKIP", name: "background", text: "the page was never in the background" }];
    }
    const stepsBack = app.stepIndex;
    await display.record(1);
    const ran = app.stepIndex - stepsBack;
    const after = outputOf(mixer);
    const listen = async (when: string) => {
      await display.record(0.25);
      mixer.play(hit);
      await display.record(0.5);
      return askSounds(when);
    };
    const heard = await listen("before touching the screen");
    const unlocked = heard.every(Boolean) ? undefined : await listen("after answering");
    const sounds = ["music beat", "looping hum", "single tap"].map((sound, index): Result => ({
      name: `background, ${sound}`,
      state: heard[index] ? "PASS" : "FAIL",
      text: [
        heard[index] ? "heard on return" : "missing on return",
        ...(unlocked ? [unlocked[index] ? "heard after touch" : "missing after touch"] : []),
      ].join(", "),
    }));
    return [
      {
        state: steps.shown - steps.hidden <= 5 && ran <= 90 ? "PASS" : "FAIL",
        name: "background, game",
        text: `away ${away.toFixed(1)} s, ${steps.shown - steps.hidden} steps meanwhile, ${ran} in the second after`,
      },
      {
        state: "INFO",
        name: "background, output",
        text: before === after ? after : `${before} → ${after}`,
      },
      ...sounds,
      {
        state: "INFO",
        name: "audio interruption events",
        text: `${interruptions.began} began, ${interruptions.ended} ended, ${platform.audioInterruption.interrupted ? "still interrupted" : "inactive"}`,
      },
    ];
  } finally {
    for (const stop of stops) stop();
    mixer.stop(voice);
    mixer.stopMusic(0);
  }
}

async function askReverb({ app, platform, person }: Bench): Promise<Result> {
  const mixer = app.get(AudioMixer);
  const display = app.get(Display);
  const name = "reverb";
  if (!mixer.supports("reverb")) return { state: "SKIP", name, text: "the host cannot do it" };
  const hit = app.get(Assets).asset("sound", HIT);
  const hits = async () => {
    const times: number[] = [];
    for (let second = 0; second < 5; second++) {
      mixer.play(hit);
      times.push(...(await display.record(1)).between);
    }
    return times;
  };
  const listen = async () => {
    const dry = await hits();
    mixer.setEffects(DEFAULT_BUSES.sfx, [{ type: "reverb", seconds: 2.5 }]);
    const context = platform.getAudioContext();
    const [audio, wall] = [context?.currentTime ?? 0, platform.clock.now()];
    try {
      const wet = await hits();
      const passed = (context?.currentTime ?? 0) - audio;
      return { dry, wet, rate: passed / ((platform.clock.now() - wall) / 1000) };
    } finally {
      mixer.setEffects(DEFAULT_BUSES.sfx, []);
    }
  };
  const listening = listen();
  listening.catch(() => {});
  const echo = await person.ask(
    "You will hear 5 taps, then 5 more. Do the second 5 have an echo? Listen to all of them before answering",
    ["Yes", "No"],
  );
  const crackle = await person.ask("Were there any crackles or static?", ["No", "Yes"]);
  const { dry, wet, rate } = await listening;
  return {
    state: echo === 0 && crackle === 0 ? "PASS" : "FAIL",
    name,
    text: `${echo === 0 ? "an echo" : "no echo"}, ${crackle === 0 ? "no crackle" : "crackles"}; frames without ${spread(dry)} ms, with ${spread(wet)} ms; audio clock ${rate.toFixed(3)} of real time`,
  };
}

/** The order matters: first what needs nobody, with no other sound that would count towards the host's limits. */
export const soundChecks = (
  bench: Bench,
): { readonly alone: readonly Check[]; readonly asking: readonly Check[] } => ({
  alone: [
    ["audio context", () => checkNodes(bench)],
    ["decoded sounds at once", () => checkManyDecoded(bench)],
    ["streams at once", () => checkManyStreams(bench)],
    ["start of a stream", () => checkStreamStart(bench)],
  ],
  asking: [
    ["sound after a tap", () => askLatency(bench)],
    ["positioned taps", () => askStereo(bench)],
    ["change of a section", () => askSections(bench)],
    ["reverb", () => askReverb(bench)],
    ["background", () => askBackground(bench)],
  ],
});
