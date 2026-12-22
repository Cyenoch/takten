import type { AuthoringScript } from "@takten/commands";

function freeze(value: unknown): void {
  if (!value || typeof value !== "object") return;
  Object.freeze(value);
  for (const child of Object.values(value)) freeze(child);
}

interface Job {
  readonly code: string;
  readonly view: Parameters<AuthoringScript>[0];
  readonly maxCommands: number;
  readonly maxBytes: number;
}

// The parent owns this process, including its module cache and object URL.
process.once("message", async ({ code, view, maxCommands, maxBytes }: Job) => {
  try {
    const module = await import(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
    if (typeof module.default !== "function") throw Error("Expected a default authoring function");
    freeze(view);
    const commands = await module.default(view);
    if (!Array.isArray(commands) || commands.length > maxCommands) {
      throw Error(`Expected an array of at most ${maxCommands} commands`);
    }
    const result = JSON.stringify(commands, (_, value) => {
      if (
        typeof value === "number"
          ? !Number.isFinite(value)
          : ["undefined", "function", "symbol"].includes(typeof value)
      ) {
        throw Error("Expected JSON command inputs");
      }
      return value;
    });
    if (Buffer.byteLength(result) > maxBytes) throw Error(`Result exceeds ${maxBytes} bytes`);
    process.send?.({ result });
  } catch (cause) {
    process.send?.({
      error: (cause instanceof Error ? cause.message : String(cause)).slice(0, 4096),
    });
  }
});
