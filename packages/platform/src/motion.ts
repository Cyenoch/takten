import { Deferred, Duration, Effect } from "effect";

import { PlatformError } from "./errors";
import type { Access, MotionEvent, MotionOptions, Vector3 } from "./types";

/**
 * In the axes of the device, whatever way the picture is turned: x to the right, y up and z out of the screen of a
 * phone that is held upright.
 */
export interface MotionReading {
  /** Milliseconds. */
  readonly time: number;
  readonly gravity: Vector3;
  /** Radians per second, right-handed. */
  readonly rate?: Vector3;
}

export interface MotionSensors {
  /** Asks the player, where that is needed. */
  ask(options: MotionOptions): Effect.Effect<Access, PlatformError>;
  start(): Effect.Effect<Access, PlatformError>;
  stop(): void;
  /** Degrees the phone is turned counterclockwise from upright, as `ScreenOrientation.angle`. */
  angle(): number;
}

/** Computers have the calls but no sensor, and then nothing ever arrives. */
const FIRST_READING_MS = 1000;

/** To x right, y down and z into the screen. */
function toScreen({ x, y, z }: Vector3, angle: number): Vector3 {
  const radians = (angle * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return { x: x * cos - y * sin, y: -(x * sin + y * cos), z: -z };
}

interface Session {
  readonly done: Deferred.Deferred<Access, PlatformError>;
  allowed: boolean;
  works: boolean;
}

/** Runs the sensors from `start` to `stop`, except while the game is hidden. */
export function createMotion(
  createSensors: (read: (reading: MotionReading) => void) => MotionSensors,
  emit: (event: MotionEvent) => void,
) {
  let session: Session | undefined;
  let paused = false;
  let lastTime: number | undefined;

  const sensors = createSensors(({ time, gravity, rate }) => {
    if (!session?.allowed || paused) return;
    session.works = true;
    Deferred.doneUnsafe(session.done, Effect.succeed("granted"));
    const angle = sensors.angle();
    const seconds = (time - (lastTime ?? time)) / 1000;
    lastTime = time;
    emit({
      type: "motion",
      gravity: toScreen(gravity, angle),
      ...(rate && {
        rotation: toScreen(
          { x: rate.x * seconds, y: rate.y * seconds, z: rate.z * seconds },
          angle,
        ),
      }),
    });
  });

  const turnOff = () => {
    lastTime = undefined;
    sensors.stop();
  };

  const end = (answer: Access) => {
    const ended = session;
    session = undefined;
    if (ended?.allowed) turnOff();
    if (ended) Deferred.doneUnsafe(ended.done, Effect.succeed(answer));
  };

  const failSession = (mine: Session, error: PlatformError) => {
    if (session === mine) {
      session = undefined;
      if (mine.allowed) turnOff();
    }
    Deferred.doneUnsafe(mine.done, Effect.fail(error));
  };

  const startSensorsSyncOrAsync = (mine: Session): Effect.Effect<void, PlatformError> =>
    sensors.start().pipe(
      Effect.tapError((error) => Effect.sync(() => failSession(mine, error))),
      Effect.flatMap((access) =>
        Effect.sync(() => {
          if (!session || paused) {
            sensors.stop();
            return;
          }
          if (session !== mine) return;
          if (access !== "granted") end(access);
        }),
      ),
    );

  return {
    start: Effect.fn("Platform.input.startMotion")(function* (options: MotionOptions = {}) {
      if (session) return yield* Deferred.await(session.done);
      const done = Deferred.makeUnsafe<Access, PlatformError>();
      const mine: Session = { done, allowed: false, works: false };
      session = mine;

      const asked = yield* sensors
        .ask(options)
        .pipe(Effect.tapError((error) => Effect.sync(() => failSession(mine, error))));
      if (session !== mine) return yield* Deferred.await(mine.done);
      if (asked !== "granted") {
        end(asked);
        return asked;
      }
      mine.allowed = true;
      if (!paused) {
        yield* startSensorsSyncOrAsync(mine);
      }
      if (Deferred.isDoneUnsafe(mine.done)) {
        return yield* Deferred.await(mine.done);
      }

      return yield* Effect.raceFirst(
        Deferred.await(mine.done),
        Effect.sleep(Duration.millis(FIRST_READING_MS)).pipe(
          Effect.flatMap(() =>
            Effect.sync(() => {
              if (session === mine && !mine.works && !paused) end("unsupported");
            }),
          ),
          Effect.andThen(Deferred.await(mine.done)),
        ),
      );
    }),
    /** A start that still waits for an answer gives "denied". */
    stop: () => end("denied"),
    pause() {
      paused = true;
      if (session?.allowed) turnOff();
    },
    resume(): Effect.Effect<void> {
      paused = false;
      const current = session;
      if (!current?.allowed) return Effect.void;
      return startSensorsSyncOrAsync(current).pipe(Effect.catch(() => Effect.void));
    },
  };
}
