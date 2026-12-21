/** Default cap on JSON-RPC header block size before `\r\n\r\n` (16 KiB). */
export const DEFAULT_MAX_RPC_HEADER_BYTES = 16 * 1024;

/** Default cap on a single JSON-RPC frame body (64 MiB). */
export const DEFAULT_MAX_RPC_BODY_BYTES = 64 * 1024 * 1024;

export type JsonRpcFrameErrorReason =
  "header-too-large" | "malformed-header" | "invalid-content-length" | "frame-too-large";

export interface JsonRpcFrameReaderOptions {
  /** Called once per complete `Content-Length` framed payload. */
  readonly onFrame: (bodyUtf8: string, rawFrame: Buffer) => void;
  /** Called when a header/size violation occurs. */
  readonly onError?: (reason: JsonRpcFrameErrorReason, detail: string) => void;
  /** Maximum permitted header size in bytes (default 16 KiB). */
  readonly maxHeaderBytes?: number;
  /** Maximum permitted body size in bytes (default 64 MiB). */
  readonly maxBodyBytes?: number;
  /**
   * When `true` (default), stops processing further chunks after any framing error.
   * When `false`, skips past a malformed header block to resync when possible (oversized
   * headers/bodies still abort to prevent unbounded buffering).
   */
  readonly abortOnError?: boolean;
}

/** Encodes a UTF-8 JSON body into a `Content-Length` JSON-RPC frame string. */
export function encodeJsonRpcFrame(bodyUtf8: string): string {
  return `Content-Length: ${Buffer.byteLength(bodyUtf8, "utf8")}\r\n\r\n${bodyUtf8}`;
}

/**
 * Chunk-queue `Content-Length` JSON-RPC frame reader.
 *
 * Avoids $O(n^2)$ `Buffer.concat` on every incoming chunk by buffering incoming chunks in a queue
 * and copying bytes ONLY when a complete frame is ready to emit. Enforces explicit header and
 * body size caps plus `Number.isSafeInteger` validation on `Content-Length`.
 */
export function createJsonRpcFrameReader(
  options: JsonRpcFrameReaderOptions,
): (chunk: Buffer | Uint8Array | string) => void {
  const maxHeaderBytes = Math.max(32, options.maxHeaderBytes ?? DEFAULT_MAX_RPC_HEADER_BYTES);
  const maxBodyBytes = Math.max(1, options.maxBodyBytes ?? DEFAULT_MAX_RPC_BODY_BYTES);
  const abortOnError = options.abortOnError ?? true;

  const chunks: Buffer[] = [];
  let headIndex = 0;
  let headOffset = 0;
  let totalBytes = 0;
  let aborted = false;

  // Incremental `\r\n\r\n` scan state for the current header block:
  // `headerScanState` tracks matched prefix length of `[13, 10, 13, 10]`.
  let headerLen: number | null = null;
  let expectedBodyBytes: number | null = null;
  let scannedHeaderBytes = 0;
  let scanChunkIndex = 0;
  let scanChunkOffset = 0;
  let crlfState = 0;

  const compactQueue = (): void => {
    if (headIndex === 0) return;
    if (headIndex >= chunks.length) {
      chunks.length = 0;
      headIndex = 0;
      headOffset = 0;
      scanChunkIndex = 0;
      scanChunkOffset = 0;
      return;
    }
    if (headIndex >= 32 && headIndex * 2 >= chunks.length) {
      chunks.splice(0, headIndex);
      scanChunkIndex = Math.max(0, scanChunkIndex - headIndex);
      headIndex = 0;
    }
  };

  const resetHeaderScan = (): void => {
    headerLen = null;
    expectedBodyBytes = null;
    scannedHeaderBytes = 0;
    scanChunkIndex = headIndex;
    scanChunkOffset = headOffset;
    crlfState = 0;
  };

  /** Copies `byteCount` bytes from the front of the queue and advances the read cursor. */
  const takeBytes = (byteCount: number): Buffer => {
    if (byteCount === 0) return Buffer.alloc(0);
    const first = chunks[headIndex]!;
    const availableInFirst = first.length - headOffset;
    if (availableInFirst >= byteCount) {
      const slice = first.subarray(headOffset, headOffset + byteCount);
      headOffset += byteCount;
      totalBytes -= byteCount;
      if (headOffset === first.length) {
        headIndex += 1;
        headOffset = 0;
      }
      compactQueue();
      return slice;
    }
    const out = Buffer.allocUnsafe(byteCount);
    let written = 0;
    while (written < byteCount) {
      const cur = chunks[headIndex]!;
      const take = Math.min(cur.length - headOffset, byteCount - written);
      cur.copy(out, written, headOffset, headOffset + take);
      written += take;
      headOffset += take;
      totalBytes -= take;
      if (headOffset === cur.length) {
        headIndex += 1;
        headOffset = 0;
      }
    }
    compactQueue();
    return out;
  };

  /** Peeks the first `byteCount` bytes without consuming them (used for small headers). */
  const peekBytes = (byteCount: number): Buffer => {
    if (byteCount === 0) return Buffer.alloc(0);
    const first = chunks[headIndex]!;
    if (first.length - headOffset >= byteCount) {
      return first.subarray(headOffset, headOffset + byteCount);
    }
    const out = Buffer.allocUnsafe(byteCount);
    let written = 0;
    let idx = headIndex;
    let off = headOffset;
    while (written < byteCount) {
      const cur = chunks[idx]!;
      const take = Math.min(cur.length - off, byteCount - written);
      cur.copy(out, written, off, off + take);
      written += take;
      idx += 1;
      off = 0;
    }
    return out;
  };

  const fail = (reason: JsonRpcFrameErrorReason, detail: string, forceAbort = false): boolean => {
    options.onError?.(reason, detail);
    if (abortOnError || forceAbort) {
      aborted = true;
      chunks.length = 0;
      headIndex = 0;
      headOffset = 0;
      totalBytes = 0;
      resetHeaderScan();
      return true;
    }
    return false;
  };

  const findHeaderSeparator = (): number | null => {
    while (scanChunkIndex < chunks.length) {
      const buf = chunks[scanChunkIndex]!;
      for (let i = scanChunkOffset; i < buf.length; i++) {
        const b = buf[i]!;
        scannedHeaderBytes += 1;
        if (crlfState === 0) {
          crlfState = b === 13 ? 1 : 0;
        } else if (crlfState === 1) {
          crlfState = b === 10 ? 2 : b === 13 ? 1 : 0;
        } else if (crlfState === 2) {
          crlfState = b === 13 ? 3 : 0;
        } else if (crlfState === 3) {
          if (b === 10) {
            scanChunkOffset = i + 1;
            return scannedHeaderBytes - 4;
          }
          crlfState = b === 13 ? 1 : 0;
        }
        if (scannedHeaderBytes > maxHeaderBytes + 4) {
          fail(
            "header-too-large",
            `JSON-RPC header exceeds ${maxHeaderBytes} bytes without terminator`,
            true,
          );
          return null;
        }
      }
      scanChunkIndex += 1;
      scanChunkOffset = 0;
    }
    return null;
  };

  const parseContentLength = (headerText: string): number | null => {
    const lines = headerText.split("\r\n");
    let found: number | null = null;
    for (const line of lines) {
      if (!/^content-length:/i.test(line)) continue;
      const match = /^content-length:[ \t]*(\d+)[ \t]*$/i.exec(line);
      if (match === null) {
        fail(
          "invalid-content-length",
          `Invalid Content-Length value in header: ${headerText}`,
          true,
        );
        return null;
      }
      const parsed = Number(match[1]);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        fail(
          "invalid-content-length",
          `Invalid Content-Length value in header: ${headerText}`,
          true,
        );
        return null;
      }
      if (found !== null && found !== parsed) {
        fail("malformed-header", `Conflicting Content-Length headers: ${headerText}`, true);
        return null;
      }
      found = parsed;
    }
    if (found === null) {
      const didAbort = fail("malformed-header", `Missing Content-Length header: ${headerText}`);
      return didAbort ? null : -1;
    }
    if (found > maxBodyBytes) {
      fail(
        "frame-too-large",
        `JSON-RPC frame Content-Length ${found} exceeds limit ${maxBodyBytes}`,
        true,
      );
      return null;
    }
    return found;
  };

  return (chunk: Buffer | Uint8Array | string) => {
    if (aborted) return;
    const buf =
      typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (buf.length === 0) return;

    chunks.push(buf);
    totalBytes += buf.length;

    while (!aborted) {
      if (headerLen === null) {
        const sep = findHeaderSeparator();
        if (sep === null) return;
        const headerText = peekBytes(sep).toString("ascii");
        const parsedLength = parseContentLength(headerText);
        if (aborted || parsedLength === null) return;
        if (parsedLength === -1) {
          // Resync mode: skip malformed header block and look for next header.
          takeBytes(sep + 4);
          resetHeaderScan();
          continue;
        }
        headerLen = sep;
        expectedBodyBytes = parsedLength;
      }

      const frameBytes = headerLen + 4 + expectedBodyBytes!;
      if (totalBytes < frameBytes) return;

      const rawFrame = takeBytes(frameBytes);
      const bodyUtf8 = rawFrame.subarray(headerLen + 4, frameBytes).toString("utf8");
      resetHeaderScan();
      options.onFrame(bodyUtf8, rawFrame);
    }
  };
}
