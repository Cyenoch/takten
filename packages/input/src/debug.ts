import type { DebugLayer, DebugRow } from "@takten/render";

import type { Actions } from "./actions";
import { LiveInput } from "./live";
import { monitorInput, type ActionReport } from "./monitor";

/** Device events shown below the actions. */
const EVENTS = 12;

const actionRow = ({ action, value, by, timeline }: ActionReport): DebugRow => ({
  name: action,
  value: [...by, value.toFixed(2)].join("  "),
  // Axes are negative to one side.
  timeline: timeline.map((v) => Math.min(1, Math.abs(v))),
  ...(value !== 0 && { state: "good" as const }),
});

/** Every action of a player with the bindings that move it and its last steps, then the last events of the devices. */
export const inputDebug = (
  actions: Actions,
  { player = 0 }: { readonly player?: number } = {},
): DebugLayer => ({
  name: player === 0 ? "input" : `input ${player}`,
  create(app) {
    if (!app.tryGet(LiveInput)) return undefined;
    return {
      watch() {
        const monitor = monitorInput(app, actions, { player });
        return {
          rows: () => [
            ...monitor.actions.map(actionRow),
            ...monitor.events
              .slice(-EVENTS)
              .reverse()
              .map(({ step, event: { type, ...rest } }) => ({
                name: `${step}  ${type}`,
                value: Object.values(rest).map(eventValue).join("  "),
              })),
          ],
          stop: () => monitor.stop(),
        };
      },
    };
  },
});

const eventValue = (value: unknown) =>
  typeof value === "number" ? String(Math.round(value * 100) / 100) : String(value);
