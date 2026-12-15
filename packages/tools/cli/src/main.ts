#!/usr/bin/env -S bun --no-install
import { devChildPort, superviseDev } from "./devSupervisor";
import { runMain } from "./runMain";

const args = process.argv.slice(2);
if (args[0] === "dev" && devChildPort() === undefined) {
  runMain(superviseDev(args));
} else {
  // Capture the engine sources before loading the tools that use them.
  await import("@takten/tools-host/engineSources");
  await import("./cli");
}
