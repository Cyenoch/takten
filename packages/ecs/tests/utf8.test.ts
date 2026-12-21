import { describe, expect, test } from "bun:test";
import { decodeUtf8, encodeUtf8, encodeUtf8Into, utf8ByteLength } from "../src/index";

describe("canonical pure-ES2022 UTF-8 codec", () => {
  test("round-trips ASCII, multibyte BMP, astral emoji, and lone surrogates matching TextEncoder", () => {
    const encoder = new TextEncoder();
    const samples = [
      "",
      "hello world",
      "café naïve",
      "日本語テスト",
      "🎮🚀✨",
      "mix-αβγ-汉字-😀-end",
      "a".repeat(5000) + "🎯" + "b".repeat(5000),
      "\ud800",
      "\udfff",
      "\ud800a\udfff",
    ];
    for (const sample of samples) {
      const expected = encoder.encode(sample);
      expect(utf8ByteLength(sample)).toBe(expected.byteLength);
      const encoded = encodeUtf8(sample);
      expect(encoded).toEqual(expected);

      const padded = new Uint8Array(expected.byteLength + 6);
      const written = encodeUtf8Into(sample, padded, 3);
      expect(written).toBe(expected.byteLength);
      expect(padded.subarray(3, 3 + written)).toEqual(expected);
      expect(decodeUtf8(padded, 3, 3 + written)).toBe(new TextDecoder().decode(expected));
    }
  });

  test("rejects truncated, overlong, invalid continuation, surrogate, and out-of-range UTF-8 sequences", () => {
    const invalid: readonly number[][] = [
      [0xc2], // truncated 2-byte
      [0xe2, 0x82], // truncated 3-byte
      [0xf0, 0x9f, 0x98], // truncated 4-byte
      [0x80], // stray continuation
      [0xc2, 0x20], // bad continuation on 2-byte
      [0xe2, 0x28, 0xa1], // bad continuation on 3-byte
      [0xf0, 0x9f, 0x28, 0x80], // bad continuation on 4-byte
      [0xc0, 0x80], // overlong NUL
      [0xe0, 0x80, 0xaf], // overlong 3-byte
      [0xf0, 0x80, 0x80, 0xaf], // overlong 4-byte
      [0xed, 0xa0, 0x80], // UTF-16 high surrogate
      [0xed, 0xbf, 0xbf], // UTF-16 low surrogate
      [0xf4, 0x90, 0x80, 0x80], // > U+10FFFF
      [0xf8, 0x88, 0x80, 0x80, 0x80], // 5-byte lead
    ];
    for (const bytes of invalid) {
      expect(() => decodeUtf8(new Uint8Array(bytes))).toThrow(RangeError);
    }

    // Sub-slice truncation inside a larger valid buffer also throws instead of reading past `end`.
    const valid = encodeUtf8("€"); // 3 bytes: E2 82 AC
    expect(() => decodeUtf8(valid, 0, 2)).toThrow(RangeError);
    expect(() => encodeUtf8Into("€", new Uint8Array(2))).toThrow(RangeError);
  });
});
