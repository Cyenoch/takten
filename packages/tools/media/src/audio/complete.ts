const text = (bytes: Uint8Array, at: number, length = 4): string =>
  String.fromCharCode(...bytes.subarray(at, at + length));

const viewOf = (bytes: Uint8Array): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Programs that write to a pipe do not know the size, and put one of about 2 or 4 GB there. */
const UNKNOWN_SIZE = 0x7fff_0000;

function isWavCut(bytes: Uint8Array): boolean {
  const view = viewOf(bytes);
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = view.getUint32(at + 4, true);
    if (text(bytes, at) === "data") return size < UNKNOWN_SIZE && at + 8 + size > bytes.length;
    at += 8 + size + (size % 2);
  }
  return false;
}

/** Where the sound starts after the tags in front of it. */
function afterId3(bytes: Uint8Array): number {
  if (text(bytes, 0, 3) !== "ID3") return 0;
  const size = [6, 7, 8, 9].reduce((sum, i) => sum * 128 + ((bytes[i] ?? 0) & 0x7f), 0);
  const footer = ((bytes[5] ?? 0) & 0x10) === 0 ? 0 : 10;
  return 10 + size + footer;
}

const KBITS_1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const KBITS_2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATES = [44100, 48000, 32000];

/** Length of the mp3 frame that starts here, or 0 if none does. */
function mp3Frame(bytes: Uint8Array, at: number): number {
  const [a = 0, b = 0, c = 0] = bytes.subarray(at, at + 3);
  const version = (b >> 3) & 3;
  const isLayer3 = ((b >> 1) & 3) === 1;
  if (a !== 0xff || b >> 5 !== 7 || version === 1 || !isLayer3) return 0;
  const isFirst = version === 3;
  const kbits = (isFirst ? KBITS_1 : KBITS_2)[c >> 4];
  const rate = RATES[(c >> 2) & 3];
  if (!kbits || !rate) return 0;
  const divisor = isFirst ? 1 : version === 2 ? 2 : 4;
  return Math.floor(((isFirst ? 144_000 : 72_000) * kbits * divisor) / rate) + ((c >> 1) & 1);
}

/** How many frames the encoder says there are, or 0. */
function promisedFrames(bytes: Uint8Array, first: number): number {
  const isFirst = (((bytes[first + 1] ?? 0) >> 3) & 3) === 3;
  const isMono = (bytes[first + 3] ?? 0) >> 6 === 3;
  const at = first + 4 + (isFirst ? (isMono ? 17 : 32) : isMono ? 9 : 17);
  if (!["Xing", "Info"].includes(text(bytes, at)) || at + 12 > bytes.length) return 0;
  const view = viewOf(bytes);
  return (view.getUint32(at + 4) & 1) === 0 ? 0 : view.getUint32(at + 8);
}

function isMp3Cut(bytes: Uint8Array): boolean {
  let first = afterId3(bytes);
  // There can be zeros in between.
  while (first < bytes.length && mp3Frame(bytes, first) === 0) first++;
  let at = first;
  let frames = 0;
  while (at + 4 <= bytes.length) {
    const length = mp3Frame(bytes, at);
    // Tags at the end, or something that only the decoder understands.
    if (length === 0) return false;
    at += length;
    frames++;
  }
  // The frame with the number is counted here, and by some encoders there.
  return at > bytes.length || frames < promisedFrames(bytes, first);
}

/** By the byte that goes out of the sum. */
const CRC16 = Uint16Array.from({ length: 256 }, (_, byte) => {
  let crc = byte << 8;
  for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ (crc & 0x8000 ? 0x8005 : 0);
  return crc;
});

/** Frames end with a checksum, which makes the sum over all their bytes 0, and so that over several frames. */
function areFlacFramesWhole(bytes: Uint8Array, start: number): boolean {
  let first = start + 4;
  for (let isLast = false; !isLast && first < bytes.length;) {
    const [type = 0, a = 0, b = 0, c = 0] = bytes.subarray(first, first + 4);
    isLast = type >> 7 === 1;
    first += 4 + a * 65536 + b * 256 + c;
  }
  let crc = 0;
  for (let at = first; at < bytes.length; at++) {
    crc = ((crc << 8) & 0xffff) ^ (CRC16[(crc >> 8) ^ (bytes[at] as number)] as number);
  }
  return first < bytes.length && crc === 0;
}

function isFlacCut(bytes: Uint8Array, samples: number): boolean {
  const at = afterId3(bytes);
  if (text(bytes, at) !== "fLaC" || at + 26 > bytes.length) return false;
  // 36 bits; 0 if the encoder did not know it, e.g. because it wrote to a pipe.
  const promised = ((bytes[at + 21] ?? 0) & 15) * 2 ** 32 + viewOf(bytes).getUint32(at + 22);
  return promised === 0 ? !areFlacFramesWhole(bytes, at) : samples < promised;
}

function isOggCut(bytes: Uint8Array): boolean {
  let at = 0;
  let isLast = false;
  while (text(bytes, at) === "OggS") {
    const segments = bytes[at + 26] ?? 0;
    const sizes = bytes.subarray(at + 27, at + 27 + segments);
    isLast = ((bytes[at + 5] ?? 0) & 4) !== 0;
    at += 27 + segments + sizes.reduce((sum, size) => sum + size, 0);
  }
  return at > bytes.length || !isLast;
}

/** Whether the end of a sound is missing, which decoders take for a shorter sound. `samples` is what they found. */
export function isCutOff(type: string, bytes: Uint8Array, samples: number): boolean {
  if (type === "wav") return isWavCut(bytes);
  if (type === "mp3") return isMp3Cut(bytes);
  if (type === "flac") return isFlacCut(bytes, samples);
  return isOggCut(bytes);
}
