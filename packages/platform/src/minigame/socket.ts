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
      const key = Object.keys(header).find(
        (name) => name.toLowerCase() === "sec-websocket-protocol",
      );
      sink.opened(key ? (header[key] ?? "") : "");
    });
    task.onMessage(({ data }) => sink.message(data));
    task.onClose(({ code, reason }) => sink.closed(code, reason ?? ""));
    let ended = false;
    const failTask = (error: { readonly errMsg?: string }) => {
      if (ended) return;
      ended = true;
      failed(error);
      task.close({ fail: ignore });
    };
    task.onError(failTask);
    return {
      bufferedAmount: undefined,
      send: (data) => task.send({ data, fail: failTask }),
      close: (code, reason) => {
        if (!ended) {
          ended = true;
          task.close({ code, reason, fail: ignore });
        }
      },
    };
  };
}
