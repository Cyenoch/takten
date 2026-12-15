import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { connectTcp } from "@takten/tools-host";

/**
 * For tests: an address that stays while the server behind it stops and another one starts. If the second one had to take
 * the port of the first one, another program could have it by then.
 */
export async function steadyAddress(hostname: string) {
  let target: number | undefined;
  const sockets = new Set<Socket>();
  const pass = (from: Socket, to: Socket) => {
    sockets.add(from);
    from.pipe(to);
    from.on("error", () => to.destroy());
    from.on("close", () => {
      sockets.delete(from);
      to.end();
    });
  };
  const server = createServer((client) => {
    const port = target;
    if (port === undefined) {
      client.destroy();
      return;
    }
    sockets.add(client);
    client.pause();
    const controller = new AbortController();
    const onPendingError = () => {
      controller.abort();
      client.destroy();
    };
    client.on("error", onPendingError);
    client.once("close", () => {
      sockets.delete(client);
      controller.abort();
    });
    void connectTcp({ host: hostname, port, signal: controller.signal }).then(
      (behind) => {
        client.off("error", onPendingError);
        if (client.destroyed || target !== port) {
          behind.destroy();
          client.destroy();
          return;
        }
        pass(client, behind);
        pass(behind, client);
        client.resume();
      },
      () => {
        client.off("error", onPendingError);
        client.destroy();
      },
    );
  });
  server.listen(0, hostname);
  await once(server, "listening");
  const disconnect = () => {
    for (const socket of sockets) socket.destroy();
  };
  return {
    port: (server.address() as AddressInfo).port,
    /** Ends all connections. Without a port, nobody answers from now on. */
    leadTo(port?: number) {
      target = port;
      disconnect();
    },
    close() {
      server.close();
      disconnect();
    },
  };
}
