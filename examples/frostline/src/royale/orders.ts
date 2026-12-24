import { bool, enumField, u8, u32, type EntityId } from "@takten/ecs";
import { fixedLayout } from "@takten/net";
import { defineRecordedCommand } from "@takten/replay";
import type { Operation } from "./inventory";
import { Intent } from "./control";
import { modes } from "./match";

const slots = ["primary", "secondary", "helmet", "backpack", "evo", "knockdown"] as const;
const mounts = ["magazine", "barrel", "stock", "bolt", "optic"] as const;
const encodeSlot = (slot: number | (typeof slots)[number]) =>
  typeof slot === "number" ? slot : 16 + slots.indexOf(slot);
const decodeSlot = (index: number) => slots[index - 16] ?? index;

export const orderLayout = fixedLayout([
  ["menu", enumField(["none", ...modes, "again", "lobby"])],
  ["captured", bool()],
  ["paused", bool()],
  ["toggle", bool()],
  ["zoom", u8()],
  ["request", Intent.schema.request],
  ["source", u32()],
  ["sourceRevision", u32()],
  ["destinationRevision", u32()],
  ["from", u8()],
  ["to", u8()],
  ["quantity", u8()],
  ["overflow", bool()],
]);
export type Order = Parameters<typeof orderLayout.encode>[0];
export const orders = defineRecordedCommand("RoyaleOrder", { byteLength: orderLayout.byteLength });
export function encodeOperation(op: Operation, revision: number): Partial<Order> {
  const base = {
    destinationRevision: revision,
    overflow: "dropOverflow" in op && !!op.dropOverflow,
  };
  switch (op.kind) {
    case "take":
    case "exchange":
      return {
        ...base,
        request: op.kind === "take" ? "pickup" : "exchange",
        from: encodeSlot(op.slot),
        source: op.source,
        sourceRevision: op.revision,
        quantity: op.kind === "take" ? op.quantity : 1,
        to: op.kind === "take" ? 0 : encodeSlot(op.to),
      };
    case "drop":
      return { ...base, request: "drop", from: encodeSlot(op.from), quantity: op.quantity };
    case "swap":
    case "move":
      return {
        ...base,
        request: op.kind === "move" ? "split" : "swap",
        from: op.from,
        to: op.to,
        quantity: op.kind === "move" ? op.quantity : 1,
      };
    case "fit":
      return { ...base, request: "fit", from: op.from, to: op.gun };
    case "remove":
      return { ...base, request: "remove", from: mounts.indexOf(op.mount), to: op.gun };
  }
}
export function operation({
  request,
  source,
  sourceRevision: revision,
  from,
  to,
  quantity,
  overflow: dropOverflow,
}: Omit<Order, "menu" | "paused">): Operation | undefined {
  const slot = decodeSlot(from);
  switch (request) {
    case "pickup":
      return { kind: "take", source: source as EntityId, slot, revision, quantity };
    case "exchange":
      return {
        kind: "exchange",
        source: source as EntityId,
        slot,
        revision,
        to: decodeSlot(to),
        dropOverflow,
      };
    case "drop":
      return { kind: "drop", from: slot, quantity, dropOverflow };
    case "swap":
      return { kind: "swap", from, to };
    case "split":
      return { kind: "move", from, to, quantity };
    case "fit":
      if (to === 0 || to === 1) return { kind: "fit", from, gun: to, dropOverflow };
      break;
    case "remove":
      if ((to === 0 || to === 1) && mounts[from])
        return { kind: "remove", mount: mounts[from], gun: to, dropOverflow };
      break;
  }
  return undefined;
}
