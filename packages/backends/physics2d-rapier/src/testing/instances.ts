import { connect, type Rapier } from "../rapier";
const base = import.meta
  .resolve("@dimforge/rapier2d-deterministic/rapier_wasm2d_bg.js")
  .replace("file://", "");
const wasm = new WebAssembly.Module(await Bun.file(base.replace(".js", ".wasm")).arrayBuffer());
const glues: object[] = [];
for (let i = 0; i < 24; i++) glues.push(await import(`${base}?instance=${i}`));
/** An instance with a glue of its own. */
export const newInstance = (): Rapier => {
  const glue = glues.pop();
  if (!glue) throw new Error("no more glue modules");
  const { imports, ready } = connect(glue);
  return ready(new WebAssembly.Instance(wasm, imports));
};
