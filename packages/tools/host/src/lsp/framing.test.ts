import { describe, expect, test } from "bun:test";

import {
  createJsonRpcFrameReader,
  encodeJsonRpcFrame,
  type JsonRpcFrameErrorReason,
} from "./framing";

describe("bounded JSON-RPC Content-Length framer", () => {
  test("reassembles frames split across arbitrary 1-byte boundaries including multi-byte UTF-8", () => {
    const payloads = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { text: "你好🚀" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { ok: true } }),
    ];
    const wire = Buffer.from(payloads.map(encodeJsonRpcFrame).join(""), "utf8");
    const received: string[] = [];
    const errors: JsonRpcFrameErrorReason[] = [];

    const feed = createJsonRpcFrameReader({
      onFrame: (body) => received.push(body),
      onError: (reason) => errors.push(reason),
    });

    for (let i = 0; i < wire.length; i++) {
      feed(wire.subarray(i, i + 1));
    }

    expect(errors).toEqual([]);
    expect(received).toEqual(payloads);
  });

  test("emits multiple frames delivered in a single chunk and supports extra headers", () => {
    const received: string[] = [];
    const feed = createJsonRpcFrameReader({
      onFrame: (body) => received.push(body),
    });
    const body1 = '{"a":1}';
    const body2 = '{"b":2}';
    feed(
      `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${body1.length}\r\n\r\n${body1}` +
        encodeJsonRpcFrame(body2),
    );
    expect(received).toEqual([body1, body2]);
  });

  test("rejects oversized headers, oversized frames, conflicting Content-Length, and invalid values", () => {
    const cases: readonly {
      readonly input: string;
      readonly expected: JsonRpcFrameErrorReason;
      readonly maxHeaderBytes?: number;
      readonly maxBodyBytes?: number;
    }[] = [
      {
        input: "X-Pad: " + "a".repeat(128) + "\r\n\r\n{}",
        expected: "header-too-large",
        maxHeaderBytes: 64,
      },
      {
        input: "Content-Length: 1024\r\n\r\n{}",
        expected: "frame-too-large",
        maxBodyBytes: 128,
      },
      {
        input: "Content-Length: 2\r\nContent-Length: 4\r\n\r\n{}",
        expected: "malformed-header",
      },
      {
        input: "Content-Length: -5\r\n\r\n{}",
        expected: "invalid-content-length",
      },
      {
        input: "Content-Length: 99999999999999999999999999999\r\n\r\n{}",
        expected: "invalid-content-length",
      },
    ];

    for (const testCase of cases) {
      const received: string[] = [];
      const reasons: JsonRpcFrameErrorReason[] = [];
      const feed = createJsonRpcFrameReader({
        maxHeaderBytes: testCase.maxHeaderBytes,
        maxBodyBytes: testCase.maxBodyBytes,
        onFrame: (body) => received.push(body),
        onError: (reason) => reasons.push(reason),
      });
      feed(testCase.input);
      // Subsequent valid frame must be ignored once aborted.
      feed(encodeJsonRpcFrame('{"after":true}'));
      expect(received).toEqual([]);
      expect(reasons).toEqual([testCase.expected]);
    }
  });
});
