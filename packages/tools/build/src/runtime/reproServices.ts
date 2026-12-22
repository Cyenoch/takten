import type { SandboxParticipant } from "@takten/core";
import {
  PlatformError,
  type PlatformHttpSend,
  type WithSandboxPlatformOptions,
} from "@takten/platform";
import type { ReproGap, TaktenRepro } from "@takten/report";
import { Effect } from "effect";

/** No fall-through to the original Platform, including when a service result is unavailable. */
export function createReproServices(bundle: TaktenRepro | undefined, currentStep: () => number) {
  const observations = bundle?.formatVersion === 2 ? bundle.sandbox.observations : [];
  let missing: ReproGap | undefined;
  let boundary = -1;
  let next = 0;
  const unavailable = (reason: string) => {
    const step = currentStep();
    missing ??= { step, reason };
    return new PlatformError({ detail: `[repro] boundary ${step}: ${reason}` });
  };
  const httpSend: PlatformHttpSend = (request) =>
    Effect.suspend(() => {
      const step = currentStep();
      if (boundary !== step) {
        boundary = step;
        next = observations.findIndex((observation) => observation.step === step);
      }
      const expected = observations[next];
      const path = request.url.replace(/^[a-z]+:\/\/[^/]+/i, "").split(/[?#]/, 1)[0];
      if (
        !expected ||
        expected.step !== step ||
        expected.method !== (request.method ?? "GET") ||
        expected.path !== path ||
        request.responseType === "arraybuffer"
      ) {
        return Effect.fail(unavailable("missing HTTP observation"));
      }
      next++;
      return Effect.succeed({
        statusCode: expected.statusCode,
        data: expected.data,
        header: { "content-type": "application/json" },
      });
    });
  const connectSocket: NonNullable<WithSandboxPlatformOptions["connectSocket"]> = () =>
    Effect.die(unavailable("missing socket observation"));
  const participant: SandboxParticipant<{
    boundary: number;
    next: number;
    missing: ReproGap | undefined;
  }> = {
    id: "@takten/report/observations",
    capture: () => ({ boundary, next, missing }),
    restore(snapshot) {
      ({ boundary, next, missing } = snapshot);
    },
    inspect: () => ({ boundary, next }),
  };
  return { httpSend, connectSocket, participant, gap: () => missing };
}
