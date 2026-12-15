import { logger } from "@takten/log";
import { Effect } from "effect";

import { PlatformError } from "../errors";
import type { MotionReading, MotionSensors } from "../motion";
import type { Access, Vector3 } from "../types";
import type { HostListener, MiniGameHost } from "./api";

const log = logger("platform");

/**
 * Neither host documents units and signs. Taken: the accelerometer gives the direction of gravity in g in the axes of the
 * device, as published measurements on WeChat show, and the gyroscope radians per second. Unverified on a client.
 */
export function hostMotionSensors(
  { api, name }: MiniGameHost,
  now: () => number,
  subscribe: <T>(
    on: HostListener<T> | undefined,
    off: HostListener<T> | undefined,
    listener: (event: T) => void,
  ) => void,
  angle: () => number,
): (read: (reading: MotionReading) => void) => MotionSensors {
  return (read) => {
    let subscribed = false;
    let gravity: Vector3 | undefined;
    let hasGyroscope = false;
    // Once and not per start: Douyin's typings have no way to take a listener back.
    const listen = () => {
      if (subscribed) return;
      subscribed = true;
      subscribe(api.onAccelerometerChange, api.offAccelerometerChange, ({ x, y, z }) => {
        gravity = { x, y, z };
        if (!hasGyroscope) read({ time: now(), gravity });
      });
      subscribe(api.onGyroscopeChange, api.offGyroscopeChange, ({ x, y, z }) => {
        hasGyroscope = true;
        if (gravity) read({ time: now(), gravity, rate: { x, y, z } });
      });
    };
    return {
      ask: ({ consent }) =>
        Effect.gen(function* () {
          if (!api.startAccelerometer || !api.onAccelerometerChange) return "unsupported" as const;
          if (!consent) return "granted" as const;
          return (yield* consent()) ? ("granted" as const) : ("denied" as const);
        }),
      start: () =>
        Effect.callback<Access, PlatformError>((resume) => {
          try {
            listen();
            // A phone without a gyroscope fails here, and the accelerometer goes on alone.
            api.startGyroscope?.({ interval: "game", success() {}, fail() {} });
            api.startAccelerometer!({
              interval: "game",
              success: () => resume(Effect.succeed("granted")),
              fail({ errMsg }) {
                log.warn("{host} refused the accelerometer: {errMsg}", { host: name, errMsg });
                resume(Effect.succeed("denied"));
              },
            });
          } catch (cause) {
            resume(
              Effect.fail(
                new PlatformError({
                  detail: cause instanceof Error ? cause.message : String(cause),
                  cause,
                }),
              ),
            );
          }
        }),
      stop() {
        gravity = undefined;
        const ignore = { success() {}, fail() {} };
        api.stopAccelerometer?.(ignore);
        api.stopGyroscope?.(ignore);
      },
      angle,
    };
  };
}
