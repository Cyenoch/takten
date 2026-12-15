import type { AnimationData } from "./data";

/**
 * Text of a `.d.ts` file that tells `Animations.machine` the parameters of the project's state machines. Takes the
 * compiled data by path, because the parameters of machines inside of others are only together there.
 */
export function machineTypes(compiled: ReadonlyMap<string, string>): string {
  const members = [...compiled].flatMap(([path, text]) => {
    const data = JSON.parse(text) as AnimationData;
    if (data.kind !== "machine") return [];
    const parameters = Object.entries(data.parameters ?? {}).map(
      ([name, value]) =>
        `${JSON.stringify(name)}: ${value === "trigger" ? '"trigger"' : typeof value};`,
    );
    return [`    ${JSON.stringify(path)}: { ${parameters.join(" ")} };`];
  });
  return `// Generated from *.machine.json; do not edit.
import "@takten/animation";

declare module "@takten/animation" {
  interface MachineParameterMap {
${members.join("\n")}
  }
}
`;
}
