import { lookup } from "node:dns/promises";
import { connect, isIP, type Socket } from "node:net";

/** Resolves `host` to distinct literal IP addresses (ensuring `localhost` includes both `::1` and `127.0.0.1`). */
export async function resolveHostAddresses(host: string): Promise<readonly string[]> {
  if (isIP(host) !== 0) return [host];
  try {
    const entries = await lookup(host, { all: true });
    const addresses = entries.map((entry) => entry.address);
    if (host.toLowerCase() === "localhost") {
      for (const fallback of ["::1", "127.0.0.1"]) {
        if (!addresses.includes(fallback)) addresses.push(fallback);
      }
    }
    return addresses.length > 0 ? [...new Set(addresses)] : [host];
  } catch {
    return [host];
  }
}

function connectLiteralAddress(host: string, port: number, signal?: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const socket = connect({ host, port });
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    });
    socket.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    });
  });
}

/**
 * Connects a TCP socket to `(host, port)`, trying every resolved IP family address (`::1`, `127.0.0.1`, ...).
 * Works around Bun's `node:net.connect` only attempting IPv4 `127.0.0.1` for `"localhost"` on Linux when `Bun.serve` binds `::1`.
 */
export async function connectTcp(options: {
  readonly host: string;
  readonly port: number;
  readonly signal?: AbortSignal;
}): Promise<Socket> {
  const addresses = await resolveHostAddresses(options.host);
  let lastError: unknown;
  for (const address of addresses) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("Aborted");
    }
    try {
      return await connectLiteralAddress(address, options.port, options.signal);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error(`Cannot connect to ${options.host}:${options.port}`);
}
