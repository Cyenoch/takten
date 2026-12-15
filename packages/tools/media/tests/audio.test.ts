import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import decodeMp3 from "@audio/decode-mp3";
import { importCode, synthesizeTaktenSchema, type Target } from "@takten/tools-host";
import { Effect } from "effect";

import { Config as AudioPluginConfig, type SoundInfo } from "../src/audio/plugin";
import { toMp3 } from "../src/audio/signal";
import { testProjects } from "./project";

const newProject = testProjects();

setDefaultTimeout(60_000);

const RATE = 44_100;

type Wave = (second: number) => number;
const tone =
  (hz: number, level: number): Wave =>
  (t) =>
    level * Math.sin(2 * Math.PI * hz * t);

/** A 16-bit WAV file with one channel per wave. */
function wav(samples: number, ...channels: readonly Wave[]): Uint8Array {
  const data = samples * channels.length * 2;
  const file = Buffer.alloc(44 + data);
  file.write("RIFF", 0);
  file.writeUInt32LE(36 + data, 4);
  file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(channels.length, 22);
  file.writeUInt32LE(RATE, 24);
  file.writeUInt32LE(RATE * channels.length * 2, 28);
  file.writeUInt16LE(channels.length * 2, 32);
  file.writeUInt16LE(16, 34);
  file.write("data", 36);
  file.writeUInt32LE(data, 40);
  let at = 44;
  for (let i = 0; i < samples; i++) {
    for (const wave of channels) {
      file.writeInt16LE(Math.round(wave(i / RATE) * 32_767), at);
      at += 2;
    }
  }
  return new Uint8Array(file);
}

const project = (name: string, config: object, assets: Readonly<Record<string, Uint8Array>>) =>
  newProject(
    name,
    { use: "@takten/media/audio", config },
    Object.fromEntries(Object.entries(assets).map(([path, bytes]) => [`assets/${path}`, bytes])),
  );
type Built = Awaited<ReturnType<typeof project>>;

async function builtSound({ run }: Built, target: Target, asset: string) {
  const { outDir, files } = await run(target);
  const file = files.find((f) => f.asset === asset);
  if (!file) throw new Error(`no ${asset} in the build`);
  const bytes = await Bun.file(join(outDir, file.path)).bytes();
  return { path: file.path, bytes, ...(await decodeMp3(bytes)) };
}

async function soundInfo({ generate, root }: Built): Promise<Readonly<Record<string, SoundInfo>>> {
  await generate();
  const module = await importCode<{ sounds: Record<string, SoundInfo> }>(
    new Blob([
      new Bun.Transpiler({ loader: "ts" }).transformSync(
        await Bun.file(join(root, ".takten/sounds.ts")).text(),
      ),
    ]),
  );
  return module.sounds;
}

/** From the header of the first frame; the decoder returns two channels also for mono. */
const isMono = (mp3: Uint8Array): boolean => (mp3[3] as number) >> 6 === 3;

/** A sine has a known loudness: at 997 Hz and full scale, in both speakers, 0 LUFS (EBU Tech 3341). */
const loudnessOfSine = (samples: Float32Array): number => {
  const middle = samples.subarray(RATE / 10, RATE / 2);
  const power = middle.reduce((sum, value) => sum + value * value, 0) / middle.length;
  return 10 * Math.log10(2 * power);
};

describe("sounds", () => {
  // A second and a bit: no whole number of mp3 frames.
  const SAMPLES = RATE + 123;

  test("a file that is cut off is refused, and one with tags at both ends is not", async () => {
    const whole = wav(SAMPLES, tone(997, 0.5));
    const mono = {
      rate: RATE,
      channels: [new Float32Array(SAMPLES).map((_, i) => tone(997, 0.5)(i / RATE))],
    };
    const mp3 = await toMp3(mono, 4);
    const id3 = new Uint8Array(10 + 20);
    id3.set([...new TextEncoder().encode("ID3"), 4, 0, 0, 0, 0, 0, 20]);
    const tag = new Uint8Array(128);
    tag.set(new TextEncoder().encode("TAG"));
    const tagged = new Uint8Array(Buffer.concat([id3, mp3, tag]));
    const endless = whole.slice();
    // As programs write it that do not know the length yet.
    new DataView(endless.buffer).setUint32(40, 0xffff_ffff, true);
    const good = await project("whole", {}, { "a.wav": whole, "b.mp3": tagged, "c.wav": endless });
    const infos = await soundInfo(good);
    for (const file of ["a.wav", "b.mp3", "c.wav"]) {
      expect(infos[file]?.duration).toBeCloseTo(SAMPLES / RATE, 5);
    }
    // A sine wave from `ffmpeg -f flac -`, which cannot go back to write the length.
    const flac = await Bun.file(join(import.meta.dir, "fixtures/unknown-length.flac")).bytes();
    const piped = await project("piped", {}, { "a.flac": flac });
    expect((await soundInfo(piped))["a.flac"]?.duration).toBe(1);
    const half = (bytes: Uint8Array) => bytes.subarray(0, Math.round(bytes.length / 2));
    for (const [file, bytes] of [
      ["half.wav", half(whole)],
      ["half.mp3", half(mp3)],
      ["tagged.mp3", half(tagged)],
      ["half.flac", half(flac)],
      ["end.flac", flac.subarray(0, -1)],
    ] as const) {
      const cut = await project(file, {}, { [file]: bytes });
      await expect(cut.generate()).rejects.toThrow(`[audio] ${file}: it is cut off`);
    }
  });

  test("a loud stereo effect becomes mono mp3 of the same length, and its gain brings it to the target", async () => {
    const loud = wav(SAMPLES, tone(997, 0.9), tone(997, 0.9));
    const built = await project("effect", {}, { "hit.wav": loud });
    for (const target of ["web", "wechat", "douyin"] as const) {
      const { path, bytes, channelData, sampleRate } = await builtSound(built, target, "hit.wav");
      expect(path).toEndWith(".mp3");
      expect(sampleRate).toBe(RATE);
      expect(isMono(bytes)).toBe(true);
      expect(channelData[0]?.length).toBe(SAMPLES);
      const info = (await soundInfo(built))["hit.wav"] as SoundInfo;
      expect(info.duration).toBe(SAMPLES / RATE);
      const played = loudnessOfSine(channelData[0] as Float32Array) + 20 * Math.log10(info.gain);
      expect(Math.abs(played - -16)).toBeLessThan(0.5);
    }
  });

  test("music stays in stereo, and a quiet sound with a loud peak is not raised until it clips", async () => {
    const quiet: Wave = (t) => (t > 0.5 && t < 0.5005 ? 0.7 : tone(997, 0.01)(t));
    const built = await project(
      "music",
      {},
      {
        "music/theme.wav": wav(SAMPLES, tone(330, 0.3), tone(440, 0.3)),
        "click.wav": wav(SAMPLES, quiet),
      },
    );
    expect(isMono((await builtSound(built, "wechat", "music/theme.wav")).bytes)).toBe(false);
    const { gain, peak } = (await soundInfo(built))["click.wav"] as SoundInfo;
    expect(peak + 20 * Math.log10(gain)).toBeLessThanOrEqual(-0.99);
  });

  test("music that mini games cannot play loud enough is a warning there", async () => {
    const built = await project("quiet", {}, { "music/calm.wav": wav(SAMPLES, tone(997, 0.05)) });
    const warnings = async (target: "wechat" | "web") =>
      (await built.run(target)).warnings.map(({ message }) => message).join("\n");
    expect(await warnings("wechat")).toMatch(/music\/calm\.wav is 10\.\d dB too quiet/);
    expect(await warnings("web")).not.toContain("too quiet");
  });

  test("a loop without a seam passes, and one with a click or a gap fails", async () => {
    const loops = [{ include: ["loop.wav"] }];
    // 440 Hz and 660 Hz both repeat after a second.
    const chord: Wave = (t) => tone(440, 0.3)(t) + tone(660, 0.3)(t);
    const good = await project("loop", { loops }, { "loop.wav": wav(RATE, chord) });
    await good.run("wechat");

    const cut = await project("cut", { loops }, { "loop.wav": wav(RATE + 25, chord) });
    await expect(cut.run("wechat")).rejects.toThrow(/^\[audio\] loop\.wav: .*a click/);

    const faded: Wave = (t) => (t < 0.9 ? chord(t) : 0);
    const gap = await project("gap", { loops }, { "loop.wav": wav(RATE, faded) });
    await expect(gap.run("web")).rejects.toThrow(/^\[audio\] loop\.wav: .*a gap of 1\d\d ms/);
  });

  test("only the loop's part of the file has to be seamless", async () => {
    const intro: Wave = (t) => tone(440, 0.4 * Math.min(1, t * 2))(t);
    const files = { "music/boss.wav": wav(RATE * 2 + 25, intro) };
    const loop = { include: ["music/boss.wav"], start: 0.5, end: 1.5 };
    const built = await project("part", { loops: [loop] }, files);
    await built.run("wechat");
    const outside = await project("outside", { loops: [{ ...loop, end: 9 }] }, files);
    await expect(outside.run("wechat")).rejects.toThrow(/from 0\.5 s to 9 is not inside/);
  });

  test("the same sound gives the same bytes, also without the cache", async () => {
    const built = await project("same", {}, { "hit.wav": wav(SAMPLES, tone(500, 0.5)) });
    const first = await builtSound(built, "web", "hit.wav");
    await rm(join(built.root, ".takten/cache"), { recursive: true });
    expect((await builtSound(built, "web", "hit.wav")).bytes).toEqual(first.bytes);
  });

  test("a file that cannot be read names itself", async () => {
    const broken = await project("broken", {}, { "hit.wav": new Uint8Array(500) });
    await expect(broken.run("web")).rejects.toThrow(/^\[audio\] hit\.wav: /);
    const silent = await project("silent", {}, { "hit.wav": wav(RATE, () => 0) });
    await expect(silent.run("web")).rejects.toThrow(/^\[audio\] hit\.wav: it is silent/);
  });

  test("mp3 assets stay untouched by default and re-encode per target quality when reencodeMp3 is enabled, still checking loops", async () => {
    // Rich stereo music + stereo effect encoded at highest quality (V0).
    const stereoMusic = {
      rate: RATE,
      channels: [
        new Float32Array(RATE).map((_, i) => tone(440, 0.3)(i / RATE) + tone(660, 0.25)(i / RATE)),
        new Float32Array(RATE).map((_, i) => tone(550, 0.3)(i / RATE) + tone(880, 0.25)(i / RATE)),
      ],
    };
    const highBitrateMusic = new Uint8Array(await toMp3(stereoMusic, 0));
    const highBitrateSfx = new Uint8Array(await toMp3(stereoMusic, 0));

    // Default config keeps source .mp3 bytes verbatim on all targets.
    const untouched = await project(
      "mp3-default-skip",
      {},
      { "music/bgm.mp3": highBitrateMusic, "sfx/hit.mp3": highBitrateSfx },
    );
    expect((await builtSound(untouched, "wechat", "music/bgm.mp3")).bytes).toEqual(
      highBitrateMusic,
    );
    expect((await builtSound(untouched, "wechat", "sfx/hit.mp3")).bytes).toEqual(highBitrateSfx);

    // Target-level override enables reencodeMp3 + lower bitrate only on `wechat`, leaving `web` untouched.
    const perTarget = await project(
      "mp3-target-reencode",
      {
        loops: [{ include: ["music/bgm.mp3"] }],
        targets: {
          wechat: { reencodeMp3: true, quality: { music: 6, effects: 6 } },
        },
      },
      { "music/bgm.mp3": highBitrateMusic, "sfx/hit.mp3": highBitrateSfx },
    );
    const webBgm = await builtSound(perTarget, "web", "music/bgm.mp3");
    expect(webBgm.bytes).toEqual(highBitrateMusic);

    const wechatBgm = await builtSound(perTarget, "wechat", "music/bgm.mp3");
    const wechatSfx = await builtSound(perTarget, "wechat", "sfx/hit.mp3");
    expect(wechatBgm.path).toEndWith("music/bgm.mp3");
    expect(wechatBgm.bytes).not.toEqual(highBitrateMusic);
    expect(wechatBgm.bytes.byteLength).toBeLessThan(highBitrateMusic.byteLength);
    expect(isMono(wechatBgm.bytes)).toBe(false);
    expect(wechatSfx.bytes.byteLength).toBeLessThan(highBitrateSfx.byteLength);
    expect(isMono(wechatSfx.bytes)).toBe(true);

    // A looping .mp3 with a bad seam still fails loop validation when reencodeMp3 is enabled.
    const brokenLoop = {
      rate: RATE,
      channels: [
        new Float32Array(RATE + 25).map(
          (_, i) => tone(440, 0.3)(i / RATE) + tone(660, 0.3)(i / RATE),
        ),
      ],
    };
    const badLoopMp3 = await toMp3(brokenLoop, 0);
    const failingLoop = await project(
      "mp3-reencode-bad-loop",
      {
        reencodeMp3: true,
        loops: [{ include: ["bad.mp3"] }],
      },
      { "bad.mp3": badLoopMp3 },
    );
    await expect(failingLoop.run("wechat")).rejects.toThrow(/^\[audio\] bad\.mp3: .*a click/);

    // Audio plugin Config schema synthesizes cleanly to Draft 2020-12 JSON Schema with `reencodeMp3` and `targets`.
    const synthesized = await Effect.runPromise(
      synthesizeTaktenSchema([
        { use: "@takten/media/audio", name: "audio", Config: AudioPluginConfig },
      ]),
    );
    expect(synthesized.text).toContain('"reencodeMp3"');
    expect(synthesized.text).toContain('"targets"');
  });
});
