import { beforeAll, describe, expect, test } from "bun:test";
import { createContext, runInContext } from "node:vm";

import { MINI_GAME_GLOBALS } from "./bundle";

const NAMES = ["TextEncoder", "TextDecoder", "AbortController", "AbortSignal"] as const;

describe("what mini games get in place of the standard classes", () => {
  const native = Object.fromEntries(NAMES.map((name) => [name, globalThis[name]]));
  const own = {} as Pick<typeof globalThis, (typeof NAMES)[number]>;
  beforeAll(async () => {
    for (const name of NAMES) Reflect.deleteProperty(globalThis, name);
    try {
      await import("./runtime/prelude");
      for (const name of NAMES) Object.assign(own, { [name]: globalThis[name] });
    } finally {
      Object.assign(globalThis, native);
    }
  });

  test("the encoder encodes like the standard one", () => {
    expect(own.TextEncoder).not.toBe(TextEncoder);
    for (const text of ["", "egg", "é", "蛋蛋", "🥚", "a\ud83e", "\udd5ab", "\ud83e🥚"]) {
      expect([...new own.TextEncoder().encode(text)]).toEqual([...new TextEncoder().encode(text)]);
    }
  });

  test("the decoder reads every kind of good and broken UTF-8 like the standard one", () => {
    expect(own.TextDecoder).not.toBe(TextDecoder);
    // One byte of each kind that the standard tells apart; all texts of up to four of them.
    const kinds = [0x41, 0x80, 0x90, 0xa0, 0xbf, 0xc1, 0xc2, 0xe0, 0xed, 0xef, 0xf0, 0xf4, 0xf5];
    let texts: number[][] = [[]];
    const samples = [
      [0xef, 0xbb, 0xbf, 0x41],
      [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf],
    ];
    for (let length = 1; length <= 4; length++) {
      texts = texts.flatMap((text) => kinds.map((byte) => [...text, byte]));
      samples.push(...texts);
    }
    const read = (Decoder: typeof TextDecoder, bytes: number[], options: TextDecoderOptions) => {
      const decoder = new Decoder("utf-8", options);
      try {
        return decoder.decode(new Uint8Array(bytes));
      } catch (error) {
        return (error as Error).name;
      }
    };
    for (const options of [{}, { ignoreBOM: true }, { fatal: true, ignoreBOM: true }]) {
      const different = samples.filter(
        (bytes) => read(own.TextDecoder, bytes, options) !== read(TextDecoder, bytes, options),
      );
      expect(different).toEqual([]);
    }
  });

  test("the decoder joins characters that are cut between two chunks, and refuses other encodings", () => {
    const decoder = new own.TextDecoder();
    const bytes = new TextEncoder().encode("\ufeff蛋🥚");
    const chunks = [...bytes].map((byte) =>
      decoder.decode(new Uint8Array([byte]), { stream: true }),
    );
    expect(chunks.join("") + decoder.decode()).toBe("蛋🥚");
    expect(decoder.decode(bytes.subarray(3, 6))).toBe("蛋");
    expect(() => new own.TextDecoder("gbk")).toThrow(/only reads UTF-8, not gbk/);
  });

  test("a byte order mark is only left out at the start, also after broken bytes in a stream", () => {
    const read = (Decoder: typeof TextDecoder) => {
      const decoder = new Decoder("utf-8", { fatal: true });
      const marked = new Uint8Array([0xef, 0xbb, 0xbf, 0x42]);
      const first = decoder.decode(new Uint8Array([0x41]), { stream: true });
      expect(() => decoder.decode(new Uint8Array([0xff]), { stream: true })).toThrow(TypeError);
      const rest = decoder.decode(marked, { stream: true }) + decoder.decode();
      expect(() => decoder.decode(new Uint8Array([0x41, 0xff]))).toThrow(TypeError);
      return [first, rest, decoder.decode(marked)];
    };
    expect(read(own.TextDecoder)).toEqual(read(TextDecoder));
    expect(read(own.TextDecoder)).toEqual(["A", "\ufeffB", "B"]);
  });

  for (const kind of ["own", "standard"] as const) {
    test(`aborting, with the ${kind} controller`, () => {
      const controller = new (kind === "own" ? own : globalThis).AbortController();
      const { signal } = controller;
      const heard: string[] = [];
      const removed = () => void heard.push("removed");
      signal.addEventListener("abort", removed);
      signal.removeEventListener("abort", removed);
      signal.onabort = ({ type }) => void heard.push(`onabort ${type}`);
      signal.addEventListener("abort", () => {
        heard.push(`listener ${signal.aborted}`);
        signal.addEventListener("abort", () => void heard.push("added while aborting"));
        controller.abort("again");
      });
      signal.throwIfAborted();
      expect(signal.aborted).toBe(false);

      const reason = new Error("left the level");
      controller.abort(reason);
      signal.addEventListener("abort", () => void heard.push("added afterwards"));
      controller.abort("again");
      expect(heard).toEqual(["onabort abort", "listener true"]);
      expect(signal.reason).toBe(reason);
      expect(() => signal.throwIfAborted()).toThrow(reason);
    });
  }

  test("without a reason, aborting gives an AbortError", () => {
    const controller = new own.AbortController();
    controller.abort();
    expect(controller.signal.reason).toMatchObject({ name: "AbortError" });
  });
});

describe("Effect on a bare host", () => {
  let code: string;
  beforeAll(async () => {
    const result = await Bun.build({
      entrypoints: [`${import.meta.dir}/bareHost.ts`],
      files: {
        [`${import.meta.dir}/bareHost.ts`]: `${MINI_GAME_GLOBALS}
import { Effect, Encoding, Fiber, Random, Schema } from "effect";
const Save = Schema.Struct({ level: Schema.Number });
globalThis.outcome = Effect.runPromise(Effect.gen(function* () {
  const events = [];
  const download = yield* Effect.forkChild(Effect.tryPromise((signal) => new Promise(() => {
    signal.addEventListener("abort", () => events.push("aborted " + signal.aborted));
  })));
  yield* Effect.yieldNow;
  yield* Fiber.interrupt(download);
  const roll = Random.next.pipe(Random.withSeed("egg"));
  return JSON.stringify({
    events,
    save: yield* Schema.decodeUnknownEffect(Save)({ level: 3 }),
    sameRoll: (yield* roll) === (yield* roll),
  });
}));`,
      },
      target: "browser",
      format: "iife",
      minify: true,
      define: { "process.env.NODE_ENV": '"production"' },
    });
    code = await result.outputs[0]!.text();
  });

  for (const missing of [NAMES, ["TextEncoder"], ["AbortController"]] as const) {
    test(`loads, runs and cancels without ${missing.join(", ")}`, async () => {
      const given = NAMES.filter((name) => !(missing as readonly string[]).includes(name));
      const scope = createContext({ setTimeout, clearTimeout });
      for (const name of NAMES) runInContext(`delete globalThis.${name}`, scope);
      for (const name of given) scope[name] = globalThis[name];
      expect(runInContext(missing.map((name) => `typeof ${name}`).join(" + "), scope)).toBe(
        "undefined".repeat(missing.length),
      );
      runInContext(code, scope);
      expect(JSON.parse(await scope["outcome"])).toEqual({
        events: ["aborted true"],
        save: { level: 3 },
        sameRoll: true,
      });
      // What the host has stays.
      for (const name of given) expect(scope[name]).toBe(globalThis[name]);
    });
  }
});
