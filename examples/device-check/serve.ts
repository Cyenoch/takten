/** Serves the release build to phones in the same Wi-Fi: bun serve.ts [port] */
import { networkInterfaces } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "dist/web");
if (!(await Bun.file(join(root, "index.html")).exists())) {
  throw new Error(`${root} has no build; run "takten build --target web" first`);
}
const { port } = Bun.serve({
  hostname: "0.0.0.0",
  port: Number(process.argv[2] ?? 8080),
  async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const file = Bun.file(join(root, path === "/" ? "index.html" : path));
    // "%2e%2e%2f" is only "../" after decoding.
    if (path.includes("..") || !(await file.exists())) return new Response(null, { status: 404 });
    // A phone must not show an older build.
    return new Response(file, { headers: { "Cache-Control": "no-store" } });
  },
});
for (const [name, addresses = []] of Object.entries(networkInterfaces())) {
  for (const { family, internal, address } of addresses) {
    if (family === "IPv4" && !internal) console.log(`${name}: http://${address}:${port}`);
  }
}
