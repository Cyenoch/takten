import { defineRawResource, type RawResourceDef, type World } from "@takten/ecs";
import type { Plugin } from "@takten/core";

/**
 * Schedule phase in which `createRecorder` captures all `inputs` (`replay.captureInput`).
 *
 * Step ordering contract:
 * 1. Before `app.step()` / in `beforeStep(...)` hooks (e.g. `input.sample`): live input and external
 *    one-shot commands are written into input `RawResourceDef`s.
 * 2. `REPLAY_CAPTURE_PHASE` (`"first"`): `createRecorder` snapshots all `inputs`. Because `recorder.plugin`
 *    is typically added after game plugins, game systems in `"first"` run before `replay.captureInput` and
 *    MUST NOT clear or overwrite one-shot command resources here.
 * 3. `"input"` .. `"postUpdate"`: gameplay systems read input and command resources without clearing them.
 * 4. `REPLAY_CLEAR_PHASE` (`"last"`): one-shot command resources are cleared back to zero before `afterStep`
 *    computes `world.stateHash()`.
 */
export const REPLAY_CAPTURE_PHASE = "first" as const;

/** Schedule phase in which one-shot recorded command resources are cleared back to zero (`0`). */
export const REPLAY_CLEAR_PHASE = "last" as const;

export interface RecordedCommandOptions {
  /** Size in bytes in the ECS Arena. Defaults to `4` (one unsigned 32-bit command code). */
  readonly byteLength?: number;
  /** Byte alignment in the Arena (`4` or `8`). Defaults to `4`. */
  readonly align?: 4 | 8;
}

export interface RecordedCommand<TName extends string = string> {
  /** Raw ECS resource holding the one-shot command bytes; include in `inputs`. */
  readonly resource: RawResourceDef<TName>;
  /**
   * Registers `resource` on the App and clears it to zero in `REPLAY_CLEAR_PHASE` (`"last"`),
   * strictly after `REPLAY_CAPTURE_PHASE` (`"first"`) so `createRecorder` captures the command
   * before it is reset for the next step.
   */
  readonly plugin: Plugin;
  /** Writes an unsigned 32-bit command code (`0` = none) into the first 4 bytes (little-endian). */
  send(world: World, code: number): void;
  /** Reads the unsigned 32-bit command code from the first 4 bytes (`0` = none) without clearing it. */
  read(world: World): number;
  /** Returns the raw byte view of the command resource in `world` for custom multi-byte payloads. */
  bytes(world: World): Uint8Array;
  /** Zeroes all bytes of the command resource in `world`. */
  clear(world: World): void;
}

function assertWordReadable(def: RawResourceDef): void {
  if (def.byteLength < 4) {
    throw new RangeError(
      `[replay] RecordedCommand "${def.name}" needs at least 4 bytes for send()/read(), has ${def.byteLength}; use bytes(world)`,
    );
  }
}

/**
 * Defines (or wraps) a one-shot command resource that is captured by replay in `REPLAY_CAPTURE_PHASE`
 * (`"first"`) and automatically cleared in `REPLAY_CLEAR_PHASE` (`"last"`).
 */
export function defineRecordedCommand<const TName extends string>(
  name: TName,
  options?: RecordedCommandOptions,
): RecordedCommand<TName>;
export function defineRecordedCommand<const TName extends string>(
  resource: RawResourceDef<TName>,
): RecordedCommand<TName>;
export function defineRecordedCommand<const TName extends string>(
  nameOrResource: TName | RawResourceDef<TName>,
  options: RecordedCommandOptions = {},
): RecordedCommand<TName> {
  const resource =
    typeof nameOrResource === "string"
      ? defineRawResource(nameOrResource, options.byteLength ?? 4, {
          ...(options.align !== undefined && { align: options.align }),
        })
      : nameOrResource;

  const plugin: Plugin = {
    name: `replay.command.${resource.name}`,
    build(b) {
      b.resource(resource);
      b.system(REPLAY_CLEAR_PHASE, `replay.clearCommand.${resource.name}`, ({ world }) => {
        const view = world.rawResource(resource);
        return () => {
          view.fill(0);
        };
      });
    },
  };

  return {
    resource,
    plugin,
    send(world, code) {
      assertWordReadable(resource);
      if (!Number.isInteger(code) || code < 0 || code > 0xffffffff) {
        throw new RangeError(
          `[replay] RecordedCommand "${resource.name}" code must be an unsigned 32-bit integer, got ${code}`,
        );
      }
      const view = world.rawResource(resource);
      new DataView(view.buffer, view.byteOffset, view.byteLength).setUint32(0, code, true);
    },
    read(world) {
      assertWordReadable(resource);
      const view = world.rawResource(resource);
      return new DataView(view.buffer, view.byteOffset, view.byteLength).getUint32(0, true);
    },
    bytes(world) {
      return world.rawResource(resource);
    },
    clear(world) {
      world.rawResource(resource).fill(0);
    },
  };
}
