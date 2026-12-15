import type { App } from "@takten/core";
import type { GamepadSnapshot, PlatformInput } from "@takten/platform";

import type { DeviceId } from "./controls";
import { LiveInput } from "./live";

/** Who has joined, by player. A seat stays taken while its gamepad is unplugged. */
export interface Seat {
  readonly device: "keyboard" | "gamepad";
  readonly connected: boolean;
  /**
   * Its gamepad may be back, but another one of the same model could be the one. Ask this player to press the join
   * button: that gamepad gets the seat. Of several such seats the first is meant, so ask one after the other.
   */
  readonly mustPress: boolean;
}

export interface JoinOptions {
  /** Gamepad button to join with. Default 9: Start, Options, +. */
  readonly button?: number;
  /** Key to join with keyboard, mouse and touch, or null for gamepads only. Default `Enter`. */
  readonly key?: string | null;
  /** After somebody joined or left, or a gamepad was lost or came back. */
  readonly onChange?: (seats: readonly (Seat | undefined)[]) => void;
}

export interface PlayerJoin {
  readonly seats: readonly (Seat | undefined)[];
  /** Call it every frame, also during the game: it gives a gamepad that comes back its seat again. */
  poll(): void;
  leave(player: number): void;
  /** Nobody can join any more. Gamepads still come back. */
  close(): void;
  /** Ends it. The players keep their devices. */
  stop(): void;
}

interface Taken {
  /** Undefined for the keyboard. */
  readonly pad: { readonly index: number; readonly id: string | undefined } | undefined;
  /** The call of `poll` that did not find its gamepad any more. */
  lostIn: number | undefined;
  mustPress: boolean;
}

/**
 * "Press start to join": takes the devices from all players and gives each device to the first free player when it
 * joins. Give it `platform.input` itself: what `uiPlugin` hands on lacks the buttons an open menu uses.
 */
export function joinPlayers(
  app: App,
  input: PlatformInput,
  players: number,
  options: JoinOptions = {},
): PlayerJoin {
  const { button = 9, key = "Enter", onChange } = options;
  const live = app.get(LiveInput);
  const taken: (Taken | undefined)[] = Array.from({ length: players }, () => undefined);
  let open = true;
  let changed = false;
  /** Pads whose button is down: a press counts once. */
  const pressed = new Set<number>();
  /** When each gamepad appeared. */
  const arrived = new Map<number, { readonly id: string | undefined; readonly poll: number }>();
  let polls = 0;

  const assign = (player: number, devices: readonly DeviceId[]) => {
    live.assignDevices(player, devices);
    changed = true;
  };
  const sit = (pad: Taken["pad"], devices: readonly DeviceId[]) => {
    const player = taken.indexOf(undefined);
    if (!open || player < 0) return;
    taken[player] = { pad, lostIn: undefined, mustPress: false };
    assign(player, devices);
  };
  const seats = () =>
    taken.map(
      (t): Seat | undefined =>
        t && {
          device: t.pad ? "gamepad" : "keyboard",
          connected: t.lostIn === undefined,
          mustPress: t.mustPress,
        },
    );
  const report = () => {
    if (!changed) return;
    changed = false;
    onChange?.(seats());
  };
  const hasSeat = (pad: GamepadSnapshot) =>
    taken.some((t) => t?.lostIn === undefined && t?.pad?.index === pad.index);

  for (let i = 0; i < players; i++) live.assignDevices(i, []);
  const unsubscribe = input.onEvent((e) => {
    if (e.type !== "keydown" || e.code !== key) return;
    if (!taken.some((t) => t && !t.pad)) sit(undefined, ["keyboard", "mouse", "touch"]);
    report();
  });

  return {
    get seats() {
      return seats();
    },
    poll() {
      const pads = input.getGamepads();
      polls++;
      for (const [index, { id }] of arrived) {
        if (!pads.some((pad) => pad.index === index && pad.id === id)) arrived.delete(index);
      }
      for (const { index, id } of pads) {
        if (!arrived.has(index)) arrived.set(index, { id, poll: polls });
      }
      taken.forEach((t, player) => {
        if (!t?.pad || t.lostIn !== undefined) return;
        const { index, id } = t.pad;
        if (pads.some((pad) => pad.index === index && pad.id === id)) return;
        t.lostIn = polls;
        // Or another gamepad that gets the same number would play for this one.
        assign(player, []);
      });
      const arrivalOf = (pad: GamepadSnapshot) => arrived.get(pad.index)?.poll as number;
      /** Players whose gamepad this could be: the same model, and it came after theirs was lost. */
      const ownersOf = (pad: GamepadSnapshot) =>
        taken.flatMap((t, player) =>
          t?.pad && t.lostIn !== undefined && t.pad.id === pad.id && t.lostIn <= arrivalOf(pad)
            ? [player]
            : [],
        );
      const comeBack = (player: number, { index, id }: GamepadSnapshot) => {
        taken[player] = { pad: { index, id }, lostIn: undefined, mustPress: false };
        assign(player, [`pad:${index}`]);
      };
      const free = () => pads.filter((pad) => !hasSeat(pad));
      for (const pad of free()) {
        const isDown = pad.buttons[button]?.pressed ?? false;
        // A button that is down when the gamepad appears was not pressed to join.
        const isPress = isDown && !pressed.has(pad.index) && arrivalOf(pad) < polls;
        if (isDown) pressed.add(pad.index);
        else pressed.delete(pad.index);
        if (!isPress) continue;
        const [first] = ownersOf(pad);
        if (first !== undefined) comeBack(first, pad);
        else sit({ index: pad.index, id: pad.id }, [`pad:${pad.index}`]);
      }
      for (const pad of free()) {
        // The number says nothing: whatever is plugged in first gets the lowest.
        const [player, other] = ownersOf(pad);
        const isOnlyOne = free().every((p) => p === pad || !ownersOf(p).includes(player as number));
        if (player !== undefined && other === undefined && isOnlyOne) comeBack(player, pad);
      }
      const asked = new Set(free().flatMap(ownersOf));
      taken.forEach((t, player) => {
        if (!t || t.mustPress === asked.has(player)) return;
        t.mustPress = asked.has(player);
        changed = true;
      });
      report();
    },
    leave(player) {
      if (!taken[player]) return;
      taken[player] = undefined;
      assign(player, []);
      report();
    },
    close() {
      open = false;
    },
    stop: unsubscribe,
  };
}
