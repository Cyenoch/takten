import { Exit, Runtime } from "effect";

import { devChildPort } from "./devSupervisor";

const SIGNALS = [
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const;

export const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
  let signalExitCode: number | undefined;
  const listeners = SIGNALS.map(([signal, code]) => {
    const onSignal = () => {
      if (signalExitCode === undefined) signalExitCode = code;
      fiber.interruptUnsafe(fiber.id);
    };
    process.on(signal, onSignal);
    return [signal, onSignal] as const;
  });
  const disconnect = () => fiber.interruptUnsafe(fiber.id);
  if (devChildPort() !== undefined) process.on("disconnect", disconnect);
  fiber.addObserver((exit) => {
    for (const [signal, onSignal] of listeners) process.off(signal, onSignal);
    process.off("disconnect", disconnect);
    if (Exit.isSuccess(exit)) {
      // Not `process.exitCode`: a timer left behind by the game must not keep `takten run` alive.
      process.exit(typeof exit.value === "number" ? exit.value : 0);
    }
    if (signalExitCode !== undefined) {
      process.exit(signalExitCode);
    }
    teardown(exit, (code) => process.exit(code));
  });
});
