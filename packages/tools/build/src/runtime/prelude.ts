/**
 * For mini-game hosts without `TextEncoder`, `TextDecoder` or `AbortController`. The first import of their entry,
 * because LogTape and Effect create encoders and decoders while they load.
 */
class Utf8Encoder {
  readonly encoding = "utf-8";

  encode(text = ""): Uint8Array<ArrayBuffer> {
    const bytes: number[] = [];
    // Iterating a string joins surrogate pairs and leaves lone surrogates alone.
    for (const char of text) {
      let code = char.codePointAt(0) ?? 0;
      if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
      else if (code < 0x10000) {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
      } else {
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 63),
          0x80 | ((code >> 6) & 63),
          0x80 | (code & 63),
        );
      }
    }
    return new Uint8Array(bytes);
  }
}

/** The decoder of the Encoding Standard, for UTF-8 only. */
class Utf8Decoder {
  readonly encoding = "utf-8";
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;
  /** Of the character that is being read: its bits so far, how many bytes are missing, and the range of the next. */
  private code = 0;
  private missing = 0;
  private lowest = 0x80;
  private highest = 0xbf;
  /** Whether a byte order mark would no longer be at the start. */
  private started = false;

  constructor(label = "utf-8", { fatal = false, ignoreBOM = false }: TextDecoderOptions = {}) {
    if (!/^\s*utf-?8\s*$/i.test(label)) {
      throw new RangeError(
        `[prelude] this host has no TextDecoder, and ours only reads UTF-8, not ${label}`,
      );
    }
    this.fatal = fatal;
    this.ignoreBOM = ignoreBOM;
  }

  decode(
    input: ArrayBuffer | ArrayBufferView = new ArrayBuffer(0),
    { stream = false }: TextDecodeOptions = {},
  ): string {
    const bytes = ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : new Uint8Array(input);
    try {
      const text = this.read(bytes);
      return stream || this.missing === 0 ? text : text + this.malformed();
    } finally {
      if (!stream) this.started = false;
    }
  }

  private read(bytes: Uint8Array): string {
    let text = "";
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i]!;
      if (this.missing === 0) {
        if (byte < 0x80) text += this.character(byte);
        else if (!this.begin(byte)) text += this.malformed();
      } else if (byte < this.lowest || byte > this.highest) {
        text += this.malformed();
        // It did not belong to the broken character, so it begins the next one.
        i--;
      } else {
        this.code = (this.code << 6) | (byte & 0x3f);
        this.lowest = 0x80;
        this.highest = 0xbf;
        if (--this.missing === 0) text += this.character(this.code);
      }
    }
    return text;
  }

  /** False if no character of more than one byte begins with `byte`. */
  private begin(byte: number): boolean {
    if (byte < 0xc2 || byte > 0xf4) return false;
    this.missing = byte < 0xe0 ? 1 : byte < 0xf0 ? 2 : 3;
    this.code = byte & (0x3f >> this.missing);
    // Leaves out longer forms than needed, surrogates, and what is above U+10FFFF.
    if (byte === 0xe0) this.lowest = 0xa0;
    if (byte === 0xed) this.highest = 0x9f;
    if (byte === 0xf0) this.lowest = 0x90;
    if (byte === 0xf4) this.highest = 0x8f;
    return true;
  }

  private character(code: number): string {
    const isMark = code === 0xfeff && !this.started && !this.ignoreBOM;
    this.started = true;
    return isMark ? "" : String.fromCodePoint(code);
  }

  private malformed(): string {
    this.missing = 0;
    this.lowest = 0x80;
    this.highest = 0xbf;
    if (this.fatal) throw new TypeError("[prelude] the bytes are not valid UTF-8");
    return this.character(0xfffd);
  }
}

type AbortListener = (event: { readonly type: "abort"; readonly target: Signal }) => void;

class Signal {
  aborted = false;
  reason: unknown;
  onabort: AbortListener | null = null;
  private readonly listeners = new Set<AbortListener>();

  // A signal aborts once, so every listener is one for `once`, and one that comes later is never called.
  addEventListener(type: string, listener: AbortListener): void {
    if (type === "abort" && !this.aborted) this.listeners.add(listener);
  }

  removeEventListener(type: string, listener: AbortListener): void {
    if (type === "abort") this.listeners.delete(listener);
  }

  throwIfAborted(): void {
    if (this.aborted) throw this.reason;
  }

  /** Only for the controller. */
  abort(reason: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason;
    const event = { type: "abort", target: this } as const;
    try {
      this.onabort?.(event);
      for (const listener of this.listeners) listener(event);
    } finally {
      this.listeners.clear();
    }
  }
}

class Controller {
  readonly signal = new Signal();

  // Hosts without AbortController have no DOMException either.
  abort(
    reason: unknown = Object.assign(new Error("The operation was aborted"), { name: "AbortError" }),
  ): void {
    this.signal.abort(reason);
  }
}

if (typeof TextEncoder === "undefined") Object.assign(globalThis, { TextEncoder: Utf8Encoder });
if (typeof TextDecoder === "undefined") Object.assign(globalThis, { TextDecoder: Utf8Decoder });
if (typeof AbortController === "undefined") {
  Object.assign(globalThis, { AbortController: Controller });
}
if (typeof AbortSignal === "undefined") Object.assign(globalThis, { AbortSignal: Signal });

export {};
