import type { App } from "@takten/core";
import {
  cloneCapabilities,
  readInputCapabilities,
  type ConnectedGamepad,
  type InputCapabilities,
  type PlatformInput,
  type Unsubscribe,
} from "@takten/platform";

import type { DeviceId } from "./controls";
import { LiveInput } from "./live";

export const MAX_LOCAL_SEATS = 4;

/** Explicit source feeding one local player seat. */
export type InputSlotSource =
  | { readonly kind: "keyboard-wasd" }
  | { readonly kind: "keyboard-arrows" }
  | { readonly kind: "touch-virtual" }
  | { readonly kind: "gamepad"; readonly padIndex: number; readonly padId: string };

/** Explicit seat lifecycle state without implicit nullable/boolean combinations. */
export type LocalSeatState =
  | {
      readonly seat: number;
      readonly status: "empty";
    }
  | {
      readonly seat: number;
      readonly status: "active";
      readonly source: InputSlotSource;
    }
  | {
      readonly seat: number;
      readonly status: "disconnected";
      readonly source: Extract<InputSlotSource, { readonly kind: "gamepad" }>;
      readonly lostAtPoll: number;
    };

export interface LocalSeatRegistryOptions {
  readonly input: PlatformInput;
  readonly app?: App;
  readonly live?: Pick<LiveInput, "assignDevices" | "playerCount">;
  /** Maximum local player seats (`1..4`). Defaults to `min(4, live.playerCount ?? 4)`. */
  readonly maxSeats?: number;
  readonly onChange?: (seats: readonly LocalSeatState[]) => void;
}

type GamepadSource = Extract<InputSlotSource, { readonly kind: "gamepad" }>;

function devicesForSource(source: InputSlotSource): readonly DeviceId[] {
  switch (source.kind) {
    case "keyboard-wasd":
      return ["keyboard:wasd"];
    case "keyboard-arrows":
      return ["keyboard:arrows"];
    case "touch-virtual":
      return ["touch"];
    case "gamepad":
      return [`pad:${source.padIndex}`];
  }
}

function describeSource(source: InputSlotSource): string {
  return source.kind === "gamepad"
    ? `gamepad ${source.padIndex} ("${source.padId}")`
    : `"${source.kind}"`;
}

function sameSource(a: InputSlotSource, b: InputSlotSource): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind !== "gamepad" || b.kind !== "gamepad") return true;
  return a.padIndex === b.padIndex && a.padId === b.padId;
}

function padMatchesSource(pad: ConnectedGamepad, source: GamepadSource): boolean {
  if (pad.index !== source.padIndex) return false;
  return source.padId === "" || pad.id === "" || pad.id === source.padId;
}

function unwrapCapabilityInput(input: PlatformInput): PlatformInput {
  const wrapped = input as PlatformInput & { readonly devices?: PlatformInput };
  if (
    typeof input.getCapabilities === "function" ||
    typeof input.onCapabilitiesChange === "function" ||
    !wrapped.devices
  ) {
    return input;
  }
  return wrapped.devices;
}

/**
 * Manages 1..4 local player seats against live `InputCapabilities` and wires each seat
 * to `@takten/input`'s `LiveInput.assignDevices` without leaking shared-keyboard zones
 * or corrupting seats across gamepad disconnects/reconnects.
 */
export class LocalSeatRegistry {
  readonly maxSeats: number;
  private readonly capInput: PlatformInput;
  private readonly live: Pick<LiveInput, "assignDevices" | "playerCount"> | undefined;
  private readonly onChange: ((seats: readonly LocalSeatState[]) => void) | undefined;
  private readonly slotStates: LocalSeatState[];
  private currentCapabilities: InputCapabilities;
  private pollEpoch = 0;
  private unsubscribeCapabilities: Unsubscribe | undefined;

  constructor(options: LocalSeatRegistryOptions) {
    this.capInput = unwrapCapabilityInput(options.input);
    this.live = options.live ?? options.app?.get(LiveInput);
    this.onChange = options.onChange;

    const livePlayers = this.live?.playerCount;
    const defaultMax =
      livePlayers !== undefined ? Math.min(MAX_LOCAL_SEATS, livePlayers) : MAX_LOCAL_SEATS;
    const maxSeats = options.maxSeats ?? defaultMax;
    if (!Number.isInteger(maxSeats) || maxSeats < 1 || maxSeats > MAX_LOCAL_SEATS) {
      throw new RangeError(
        `[input] LocalSeatRegistry: maxSeats must be an integer in 1..${MAX_LOCAL_SEATS}, got ${maxSeats}`,
      );
    }
    if (livePlayers !== undefined && maxSeats > livePlayers) {
      throw new RangeError(
        `[input] LocalSeatRegistry: maxSeats (${maxSeats}) exceeds LiveInput playerCount (${livePlayers})`,
      );
    }

    this.maxSeats = maxSeats;
    this.slotStates = Array.from({ length: maxSeats }, (_, seat) => ({ seat, status: "empty" }));
    this.currentCapabilities = cloneCapabilities(readInputCapabilities(this.capInput));
    for (let seat = 0; seat < maxSeats; seat++) {
      this.live?.assignDevices(seat, []);
    }
    this.unsubscribeCapabilities = this.capInput.onCapabilitiesChange?.((caps) => {
      this.syncCapabilities(caps);
    });
  }

  get seats(): readonly LocalSeatState[] {
    return this.slotStates.slice();
  }

  get capabilities(): InputCapabilities {
    return cloneCapabilities(this.currentCapabilities);
  }

  seatAt(seat: number): LocalSeatState {
    this.assertSeat(seat);
    return this.slotStates[seat]!;
  }

  sourceOf(seat: number): InputSlotSource | undefined {
    const state = this.seatAt(seat);
    return state.status === "active" ? state.source : undefined;
  }

  availableSources(): readonly InputSlotSource[] {
    const caps = this.currentCapabilities;
    const out: InputSlotSource[] = [];
    if (caps.hasKeyboard) {
      if (!this.hasActiveKind("keyboard-wasd")) out.push({ kind: "keyboard-wasd" });
      if (!this.hasActiveKind("keyboard-arrows")) out.push({ kind: "keyboard-arrows" });
    }
    if (caps.hasTouch && !this.hasActiveKind("touch-virtual")) {
      out.push({ kind: "touch-virtual" });
    }
    if (caps.gamepadApiSupported) {
      for (const pad of caps.connectedGamepads) {
        if (!this.hasActiveGamepadIndex(pad.index)) {
          out.push({ kind: "gamepad", padIndex: pad.index, padId: pad.id });
        }
      }
    }
    return out;
  }

  join(source: InputSlotSource): number {
    this.refreshCapabilities();
    const normalized = this.validateAndNormalize(source, undefined);
    const freeSeat = this.slotStates.findIndex((s) => s.status === "empty");
    if (freeSeat < 0) {
      throw new Error(
        `[input] LocalSeatRegistry: cannot join ${describeSource(normalized)} — all ${this.maxSeats} seats are occupied`,
      );
    }
    this.commitSeat(freeSeat, { seat: freeSeat, status: "active", source: normalized });
    this.emitChange();
    return freeSeat;
  }

  assignSeat(seat: number, source: InputSlotSource): void {
    this.assertSeat(seat);
    this.refreshCapabilities();
    const normalized = this.validateAndNormalize(source, seat);
    const prev = this.slotStates[seat]!;
    if (prev.status === "active" && sameSource(prev.source, normalized)) return;
    this.commitSeat(seat, { seat, status: "active", source: normalized });
    this.emitChange();
  }

  leaveSeat(seat: number): void {
    this.assertSeat(seat);
    if (this.slotStates[seat]!.status === "empty") return;
    this.commitSeat(seat, { seat, status: "empty" });
    this.emitChange();
  }

  poll(): readonly LocalSeatState[] {
    this.refreshCapabilities();
    return this.seats;
  }

  syncCapabilities(caps?: InputCapabilities): boolean {
    const nextCaps = cloneCapabilities(caps ?? readInputCapabilities(this.capInput));
    this.currentCapabilities = nextCaps;
    this.pollEpoch++;

    let changed = false;
    for (let seat = 0; seat < this.maxSeats; seat++) {
      const state = this.slotStates[seat]!;
      if (state.status !== "active" || state.source.kind !== "gamepad") continue;
      const connected = nextCaps.gamepadApiSupported
        ? nextCaps.connectedGamepads.find((p) => padMatchesSource(p, state.source as GamepadSource))
        : undefined;
      if (connected) continue;
      this.commitSeat(seat, {
        seat,
        status: "disconnected",
        source: state.source,
        lostAtPoll: this.pollEpoch,
      });
      changed = true;
    }

    if (nextCaps.gamepadApiSupported && nextCaps.connectedGamepads.length > 0) {
      const activeIndices = new Set<number>();
      for (const state of this.slotStates) {
        if (state.status === "active" && state.source.kind === "gamepad") {
          activeIndices.add(state.source.padIndex);
        }
      }
      const availablePads = nextCaps.connectedGamepads.filter((p) => !activeIndices.has(p.index));
      const disconnectedSeats = this.slotStates
        .filter(
          (s): s is Extract<LocalSeatState, { readonly status: "disconnected" }> =>
            s.status === "disconnected",
        )
        .sort((a, b) => a.lostAtPoll - b.lostAtPoll || a.seat - b.seat);

      const claimedSeat = new Set<number>();
      const claim = (seat: number, pad: ConnectedGamepad, prevId: string) => {
        claimedSeat.add(seat);
        const idx = availablePads.indexOf(pad);
        if (idx >= 0) availablePads.splice(idx, 1);
        this.commitSeat(seat, {
          seat,
          status: "active",
          source: { kind: "gamepad", padIndex: pad.index, padId: pad.id || prevId },
        });
        changed = true;
      };

      // Pass 1: exact padIndex + compatible padId match.
      for (const entry of disconnectedSeats) {
        const match = availablePads.find((p) => padMatchesSource(p, entry.source));
        if (match) claim(entry.seat, match, entry.source.padId);
      }

      // Pass 2: re-associate relocated gamepads by non-empty padId.
      for (const entry of disconnectedSeats) {
        if (claimedSeat.has(entry.seat) || entry.source.padId === "") continue;
        const match = availablePads.find((p) => p.id === entry.source.padId);
        if (match) claim(entry.seat, match, entry.source.padId);
      }
    }

    if (changed) this.emitChange();
    return changed;
  }

  dispose(): void {
    this.unsubscribeCapabilities?.();
    this.unsubscribeCapabilities = undefined;
  }

  private refreshCapabilities(): void {
    try {
      this.capInput.getGamepads?.();
    } catch {
      // Polling a broken/unsupported host degrades silently via readInputCapabilities.
    }
    this.syncCapabilities(readInputCapabilities(this.capInput));
  }

  private assertSeat(seat: number): void {
    if (!Number.isInteger(seat) || seat < 0 || seat >= this.maxSeats) {
      throw new RangeError(
        `[input] LocalSeatRegistry: seat must be an integer in 0..${this.maxSeats - 1}, got ${seat}`,
      );
    }
  }

  private hasActiveKind(kind: Exclude<InputSlotSource["kind"], "gamepad">): boolean {
    return this.slotStates.some((s) => s.status === "active" && s.source.kind === kind);
  }

  private hasActiveGamepadIndex(padIndex: number): boolean {
    return this.slotStates.some(
      (s) => s.status === "active" && s.source.kind === "gamepad" && s.source.padIndex === padIndex,
    );
  }

  private validateAndNormalize(
    source: InputSlotSource,
    targetSeat: number | undefined,
  ): InputSlotSource {
    const caps = this.currentCapabilities;
    switch (source.kind) {
      case "keyboard-wasd":
      case "keyboard-arrows": {
        if (!caps.hasKeyboard) {
          throw new Error(
            `[input] LocalSeatRegistry: cannot assign ${describeSource(source)} because host reports hasKeyboard=false`,
          );
        }
        const conflict = this.slotStates.find(
          (s) => s.seat !== targetSeat && s.status === "active" && s.source.kind === source.kind,
        );
        if (conflict) {
          throw new Error(
            `[input] LocalSeatRegistry: ${describeSource(source)} is already bound to seat ${conflict.seat}`,
          );
        }
        return { kind: source.kind };
      }
      case "touch-virtual": {
        if (!caps.hasTouch) {
          throw new Error(
            `[input] LocalSeatRegistry: cannot assign "touch-virtual" because host reports hasTouch=false`,
          );
        }
        const conflict = this.slotStates.find(
          (s) =>
            s.seat !== targetSeat && s.status === "active" && s.source.kind === "touch-virtual",
        );
        if (conflict) {
          throw new Error(
            `[input] LocalSeatRegistry: only 1 "touch-virtual" seat is allowed globally (already bound to seat ${conflict.seat})`,
          );
        }
        return { kind: source.kind };
      }
      case "gamepad": {
        if (!Number.isInteger(source.padIndex) || source.padIndex < 0) {
          throw new RangeError(
            `[input] LocalSeatRegistry: gamepad padIndex must be a non-negative integer, got ${source.padIndex}`,
          );
        }
        if (!caps.gamepadApiSupported) {
          throw new Error(
            `[input] LocalSeatRegistry: cannot assign ${describeSource(source)} because host reports gamepadApiSupported=false`,
          );
        }
        const connected = caps.connectedGamepads.find((p) => p.index === source.padIndex);
        if (!connected) {
          throw new Error(
            `[input] LocalSeatRegistry: gamepad ${source.padIndex} is not currently connected`,
          );
        }
        if (source.padId !== "" && connected.id !== "" && source.padId !== connected.id) {
          throw new Error(
            `[input] LocalSeatRegistry: gamepad ${source.padIndex} id mismatch (expected "${source.padId}", connected "${connected.id}")`,
          );
        }
        const conflict = this.slotStates.find(
          (s) =>
            s.seat !== targetSeat &&
            s.status === "active" &&
            s.source.kind === "gamepad" &&
            s.source.padIndex === source.padIndex,
        );
        if (conflict) {
          throw new Error(
            `[input] LocalSeatRegistry: gamepad ${source.padIndex} is already bound to seat ${conflict.seat}`,
          );
        }
        return {
          kind: "gamepad",
          padIndex: source.padIndex,
          padId: source.padId || connected.id,
        };
      }
    }
  }

  private commitSeat(seat: number, next: LocalSeatState): void {
    this.slotStates[seat] = next;
    const devices = next.status === "active" ? devicesForSource(next.source) : [];
    this.live?.assignDevices(seat, devices);
  }

  private emitChange(): void {
    this.onChange?.(this.seats);
  }
}
