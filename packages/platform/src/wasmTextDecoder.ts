import { decodeUtf8 } from "@takten/ecs";

// Generated WASM modules decode UTF-8 names at import time, even on hosts without TextDecoder.
if (typeof TextDecoder === "undefined") {
  class Utf8Decoder {
    decode(bytes?: Uint8Array): string {
      return bytes ? decodeUtf8(bytes) : "";
    }
  }
  Object.assign(globalThis, { TextDecoder: Utf8Decoder });
}
