/** UTF-8 to text, for valid input: all that the glue of Rapier needs, which reads names and error messages with it. */
class Utf8Decoder {
  decode(bytes: Uint8Array = new Uint8Array(0)): string {
    let text = "";
    for (let i = 0; i < bytes.length;) {
      const first = bytes[i++]!;
      const more = first < 0x80 ? 0 : first < 0xe0 ? 1 : first < 0xf0 ? 2 : 3;
      let code = more === 0 ? first : first & (0x3f >> more);
      for (let k = 0; k < more; k++) code = (code << 6) | (bytes[i++]! & 0x3f);
      text += String.fromCodePoint(code);
    }
    return text;
  }
}

// WeChat has none, and the glue makes one while it loads. So this module has to be imported before the glue.
if (typeof TextDecoder === "undefined") Object.assign(globalThis, { TextDecoder: Utf8Decoder });

export {};
