import type { App } from "@takten/core";
import { LiveInput } from "@takten/input";
import type { HeadlessPlatform } from "@takten/platform/headless";

/**
 * Holds actions like a player with a keyboard does, with the keys that this player has for them. Names are those of
 * the bindings: "jump", and "move.left" for a direction.
 */
export class HeldActions {
  /** Codes by player and action. The bindings may change while a key is down. */
  private readonly held = new Map<string, readonly string[]>();

  constructor(
    private readonly app: App,
    private readonly input: HeadlessPlatform["input"],
  ) {}

  setAll(actions: Readonly<Record<string, boolean>>): void {
    const entries = Object.entries(actions);
    for (const [action] of entries) if (!this.held.has(`0:${action}`)) this.keysOf(action, 0);
    for (const [action, down] of entries) this.set(action, down, 0);
  }

  set(action: string, down: boolean, player: number): void {
    const id = `${player}:${action}`;
    const codes = this.held.get(id);
    if (down === (codes !== undefined)) return;
    if (codes) {
      this.held.delete(id);
      const others = new Set([...this.held.values()].flat());
      for (const code of [...codes].reverse()) {
        if (!others.has(code)) this.input.emit({ type: "keyup", code });
      }
      return;
    }
    const keys = this.keysOf(action, player);
    this.held.set(id, keys);
    for (const code of keys) this.input.emit({ type: "keydown", code });
  }

  private keysOf(action: string, player: number): readonly string[] {
    const live = this.app.tryGet(LiveInput);
    if (!live) throw new Error(`[run] no action "${action}": the game does not use @takten/input`);
    const bindings = live.bindings(player);
    const names: readonly string[] = bindings.slotNames;
    if (!names.includes(action)) {
      throw new Error(
        `[run] no action "${action}" that can be held; there are: ${names.join(", ")}`,
      );
    }
    // Only the types of the game know its actions.
    for (const binding of bindings.get(action as never)) {
      const controls = binding.split("&");
      if (controls.every((control) => control.startsWith("key:"))) {
        return controls.map((control) => control.slice("key:".length));
      }
    }
    throw new Error(`[run] no key is bound to "${action}" for player ${player}`);
  }
}
