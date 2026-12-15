import type { RawResourceDef } from "@takten/ecs";
import { DEFAULT_MAX_ENTITIES, type App, type AppOptions } from "@takten/core";
import type { Physics2DBackend } from "@takten/physics2d";

import { ContactCache } from "./contactCache";
import { BuiltinPhysics2D } from "./device";
import { wrapSyncDevice } from "./layer";
import { SlotState } from "./slotState";

export interface BuiltinPhysics2DOptions {
  /** Most collider pairs in contact at once, sensors included; exceeding it throws. 56 bytes of Arena each. */
  readonly maxContacts?: number;
}

/**
 * Everything it remembers between steps is in the Arena (the contract's components, a contact cache
 * and 16 bytes per entity slot), and it only uses exactly rounded arithmetic, so it is bit-identical everywhere and rolls
 * back exactly.
 */
export function builtinPhysics2d({
  maxContacts = 4096,
}: BuiltinPhysics2DOptions = {}): Physics2DBackend {
  const contacts = ContactCache.define(maxContacts);
  // One backend can serve several apps.
  const slots = new Map<number, RawResourceDef>();
  const slotsFor = ({ maxEntities = DEFAULT_MAX_ENTITIES }: AppOptions): RawResourceDef => {
    const def = slots.get(maxEntities) ?? SlotState.define(maxEntities);
    slots.set(maxEntities, def);
    return def;
  };
  return wrapSyncDevice(
    "builtin",
    (b) => void b.resource(contacts, slotsFor(b.options)),
    (app: App) =>
      new BuiltinPhysics2D(
        app,
        new ContactCache(app.world, contacts),
        new SlotState(app.world, slotsFor(app.options)),
      ),
  );
}
