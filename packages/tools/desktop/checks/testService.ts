// The editor service of `lockedApp.ts`: `bun testService.ts <JSON>`. It serves one page and talks to the shell as the real one.
import { servePage } from "./testPage";

const options = JSON.parse(process.argv[2]!) as {
  recorder: string;
  name: string;
  port?: number;
  script?: string;
  ramble?: boolean;
};
const token = `token-${crypto.randomUUID()}`;
const { origin, port } = servePage(options);
await fetch(options.recorder, {
  method: "POST",
  body: JSON.stringify({
    page: options.name,
    kind: "service",
    data: JSON.stringify({ pid: process.pid, port, token }),
    origin,
  }),
});
const send = (message: unknown) => process.send?.(message);
send({ _tag: "Ready", url: `${origin}/`, token });
if (options.ramble) {
  send({ _tag: "RunCommand", command: "open ." });
  send({ _tag: "Ready", url: `${origin}/`, token, extra: token });
  send({ _tag: "Action", action: { _tag: "Trash", path: "../outside" } });
  send({ _tag: "Unsaved", unsaved: token });
}
process.on("disconnect", () => process.exit());
