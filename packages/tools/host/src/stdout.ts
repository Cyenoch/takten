import { Console } from "node:console";

/**
 * Sends what plugins and the game write to standard output in this process to standard error, which leaves standard
 * output to results. Returns how to print a line of those.
 */
export function reserveStdout(): (line: string) => void {
  const { log } = console;
  globalThis.console = new Console(process.stderr, process.stderr) as typeof console;
  process.stdout.write = process.stderr.write.bind(process.stderr);
  return log;
}
