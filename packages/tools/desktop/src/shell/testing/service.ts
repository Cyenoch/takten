// An editor service for tests: `bun service.ts <what it does>`. It only talks to the shell and serves no pages.
const token = "token-0123456789abcdef";
const ready = { _tag: "Ready", url: "http://localhost:4310/", token };
const send = (message: unknown) => process.send?.(message);

const behaviours: Record<string, () => void> = {
  // Saves when asked, and keeps a helper running that only its process group leads to.
  works: () => {
    const helper = Bun.spawn(["sleep", "60"]);
    send(ready);
    send({
      _tag: "Action",
      action: { _tag: "SetTitle", title: String(helper.pid), unsaved: false },
    });
    process.on("message", (message: { _tag: string; requestId?: number }) => {
      if (message._tag === "Save") {
        send({ _tag: "Saved", requestId: message.requestId, complete: true });
      }
    });
  },
  // Stays alive without its channel.
  stays: () => {
    send(ready);
    send({
      _tag: "Action",
      action: { _tag: "SetTitle", title: String(process.pid), unsaved: false },
    });
    setInterval(() => {}, 1000);
  },
  rambles: () => {
    send({ ...ready, url: "http://example.com:4310/" });
    send({ ...ready, extra: true });
    send({ ...ready, [token]: true });
    send(ready);
    send({ ...ready, url: "http://localhost:4311/" });
    send({ _tag: "RunCommand", command: "open ." });
    send({ _tag: "Unsaved", unsaved: "yes" });
    send({ _tag: "Unsaved", unsaved: true });
  },
  loses: () => {
    send(ready);
    send({ _tag: "Lost" });
    setInterval(() => {}, 1000);
  },
  fails: () => process.exit(3),
  hangs: () => setInterval(() => {}, 1000),
};

const behave = process.argv[2] ?? "works";
if (behave !== "stays") process.on("disconnect", () => process.exit());
behaviours[behave]?.();
