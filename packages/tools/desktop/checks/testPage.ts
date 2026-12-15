/** Serves a page that reports to the recorder of `lockedApp.ts`: that it loaded, and any token it gets. */
export function servePage(options: {
  readonly recorder: string;
  readonly name: string;
  readonly port?: number | undefined;
  /** Runs before everything else in the page. */
  readonly script?: string | undefined;
}) {
  const name = JSON.stringify(options.name);
  const html = `<!doctype html><meta charset="utf-8"><title>${options.name}</title><script>
const report = (kind, data) => fetch(${JSON.stringify(options.recorder)}, {
  method: "POST", mode: "no-cors", keepalive: true,
  body: JSON.stringify({ page: ${name}, kind, data, origin: location.origin }),
});
report("loaded", "");
${options.script ?? ""}
const slot = (globalThis.engineToken ??= {});
if (slot.value) report("token", slot.value);
else slot.arrived = (value) => report("token", value);
</script>`;
  let requests = 0;
  const server = Bun.serve({
    hostname: "localhost",
    port: options.port ?? 0,
    fetch: () => {
      requests++;
      return new Response(html, {
        headers: { "Content-Type": "text/html", "Cache-Control": "no-store" },
      });
    },
  });
  return {
    origin: `http://localhost:${server.port}`,
    port: server.port!,
    requests: () => requests,
    stop: () => server.stop(true),
  };
}
