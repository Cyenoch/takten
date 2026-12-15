import type { SocketSink, SocketTransport } from "../socket";
import type { MiniGameApi } from "./api";

interface OpenResult {
  readonly header?: Readonly<Record<string, string>>;
}

/** `wx.connectSocket` and `tt.connectSocket`, which return a SocketTask. */
export function hostSocket(
  api: MiniGameApi,
  url: string,
  protocols: readonly string[],
): (sink: SocketSink) => SocketTransport {
  return (sink) => {
    const failed = ({ errMsg = "" }: { readonly errMsg?: string }) => sink.failed(errMsg);
    const task = api.connectSocket({
      url,
      ...(protocols.length > 0 && { protocols: [...protocols] }),
      fail: failed,
    });
    if (!task) {
      sink.failed("this client returned no socket task");
      return { bufferedAmount: undefined, send() {}, close() {} };
    }
    const ignore = () => {};
    task.onOpen((result) => {
      const header = (result as OpenResult | undefined)?.header ?? {};
      sink.opened(header["Sec-WebSocket-Protocol"] ?? header["sec-websocket-protocol"] ?? "");
    });
    task.onMessage(({ data }) => sink.message(data));
    task.onClose(({ code, reason }) => sink.closed(code, reason ?? ""));
    task.onError((error) => {
      failed(error);
      task.close({ fail: ignore });
    });
    return {
      bufferedAmount: undefined,
      send: (data) => task.send({ data, fail: failed }),
      close: (code, reason) => task.close({ code, reason, fail: ignore }),
    };
  };
}
