// Runs a command after making sure that this process has no network:
// `bun offline.ts [--watch-stdin] <command> [arguments]`.
// `hutch.ts` starts it inside the system's own network denial and a per-build private 0700 directory
// that contains no project startup files. With `--watch-stdin`, `hutch.ts` runs it as leader of its
// own process group with a live pipe on fd 0; if the parent CLI dies (including SIGKILL), fd 0 hits
// EOF and this launcher immediately kills the command and its process group.
import { connect } from "node:net";

const rawArgs = process.argv.slice(2);
const watchStdin = rawArgs[0] === "--watch-stdin";
const command = watchStdin ? rawArgs.slice(1) : rawArgs;
if (command.length === 0) {
  console.error("Usage: offline.ts [--watch-stdin] <command> [arguments]");
  process.exit(1);
}

let parentGone = false;
let child: Bun.Subprocess<"ignore", "inherit", "inherit"> | undefined;

const terminateTree = () => {
  child?.kill("SIGKILL");
  if (process.platform !== "win32") {
    try {
      process.kill(-process.pid, "SIGKILL");
    } catch {
      // Already gone or not a process group leader.
    }
  }
  process.exit(137);
};

if (watchStdin) {
  void (async () => {
    try {
      for await (const _ of Bun.stdin.stream()) {
        // Parent holds the write end open without writing; EOF signals parent death.
      }
    } catch {
      // Treat a broken parent pipe as parent death.
    }
    parentGone = true;
    terminateTree();
  })();
}

const ADDRESS = "1.1.1.1";

const connected = await new Promise<boolean>((resolve) => {
  const socket = connect({ host: ADDRESS, port: 443, timeout: 5000 });
  socket.once("connect", () => resolve(true));
  // Without an answer nobody knows: the network may only be slow.
  socket.once("timeout", () => resolve(true));
  socket.once("error", () => resolve(false));
});

// Bun calls every failed TCP connection refused, also where a firewall or a server did it. A datagram socket has the
// system's own error. Connecting one sends nothing.
const denial = process.platform === "darwin" ? "EPERM" : "ENETUNREACH";
let reason = "none";
try {
  // It throws at once where the socket cannot be bound, and rejects later where it cannot be connected.
  const socket = await Bun.udpSocket({ connect: { hostname: ADDRESS, port: 443 } });
  socket.close();
} catch (error) {
  reason = (error as NodeJS.ErrnoException).code ?? String(error);
}

if (connected || reason !== denial) {
  console.error(
    `The network is not denied: ${connected ? "a connection was possible" : `expected the error ${denial}, got ${reason}`}. Nothing was run.`,
  );
  process.exit(1);
}

if (parentGone) terminateTree();

child = Bun.spawn(command, {
  stdio: ["ignore", "inherit", "inherit"],
});
if (parentGone) terminateTree();

const exitCode = await child.exited;
process.exit(exitCode);
