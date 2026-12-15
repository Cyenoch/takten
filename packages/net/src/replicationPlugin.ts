import {
  defineComponent,
  u16,
  u32,
  u8,
  type AnyDataComponentDef,
  type ComponentSchema,
  type ComponentSnapshot,
  type ScalarKeys,
} from "@takten/ecs";
import type { Plugin } from "@takten/core";
import { hashString } from "@takten/math";
import { Context, Effect, Layer } from "effect";

import { schemaCodec, type SchemaCodec, type Values } from "./schemaCodec";

/** On every entity that is shared between machines. `WorldHost.share` adds it. */
export const Networked = defineComponent("Networked", {
  /** The same on all machines, unlike the entity. Never reused. */
  id: u32(0),
  /** The player whose machine decides about this entity; 0 is the host. */
  owner: u8(0),
  /** Free for the game, e.g. which prefab to complete the entity with in `onSpawn`. */
  kind: u16(0),
});

type Interpolation = "linear" | "angle";

export interface ReplicatedComponent {
  readonly def: AnyDataComponentDef;
  readonly codec: SchemaCodec;
  readonly interpolate: readonly (readonly [field: string, how: Interpolation])[];
  readonly isValid: ((values: Values) => boolean) | undefined;
  readonly optional: boolean;
}

export interface ReplicateOptions<S extends ComponentSchema> {
  /** Number fields that move smoothly on other machines, slightly in the past. The others jump when news arrives. */
  readonly interpolate?: { readonly [K in ScalarKeys<S>]?: Interpolation };
  /** What the host accepts from a player about an entity they own. The player is disconnected otherwise. */
  readonly isValid?: (values: ComponentSnapshot<S>) => boolean;
  /** Whether a player may also add it to an entity they own, and remove it. Otherwise that disconnects them. */
  readonly optional?: boolean;
}

/** Names a component to share. Sent as a whole whenever one of its fields changed. */
export function replicate<S extends ComponentSchema>(
  def: AnyDataComponentDef<S>,
  { interpolate = {}, isValid, optional = false }: ReplicateOptions<S> = {},
): ReplicatedComponent {
  return {
    def: def as unknown as AnyDataComponentDef,
    codec: schemaCodec(def.name, def.schema),
    interpolate: Object.entries(interpolate) as [string, Interpolation][],
    isValid: isValid as ((values: Values) => boolean) | undefined,
    optional,
  };
}

/** A typed message between machines, e.g. "I hit entity 12". */
export interface NetMessage<S extends ComponentSchema = ComponentSchema> {
  readonly name: string;
  readonly codec: SchemaCodec;
  readonly schema: S;
  readonly reliable: boolean;
}

export interface NetMessageOptions {
  /**
   * True, the default: it arrives exactly once, and all such messages in order. False is for what the next one replaces,
   * e.g. where a player points: it may get lost, but never holds up others or arrives twice or after a newer one.
   */
  readonly reliable?: boolean;
}

export function defineNetMessage<const S extends ComponentSchema>(
  name: string,
  schema: S,
  { reliable = true }: NetMessageOptions = {},
): NetMessage<S> {
  return { name, schema, codec: schemaCodec(name, schema), reliable };
}

export interface ReplicationOptions {
  /** Changes whenever two builds do not understand each other. */
  readonly version: string;
  /** At most 14. */
  readonly components: readonly ReplicatedComponent[];
  readonly messages?: readonly NetMessage[];
  /** Authoritative claim channels whose wire messages are registered alongside `messages`. */
  readonly claims?: readonly { readonly messages: readonly NetMessage[] }[];
}

export interface ReplicationConfig {
  readonly components: readonly ReplicatedComponent[];
  readonly messages: readonly NetMessage[];
  readonly fingerprint: string;
  /** Set while a session runs. */
  session: { beforeStep(): void; frame(): void; close(): void } | undefined;
}

export class Replication extends Context.Service<Replication, ReplicationConfig>()(
  "@takten/net/Replication",
) {}

/** What the App needs for `hostWorld` and `joinWorld`. Every machine adds it with the same options. */
export function replicationPlugin(options: ReplicationOptions): Plugin {
  const { version, components, messages: rawMessages = [], claims = [] } = options;
  const messages = [...rawMessages];
  for (const channel of claims) {
    for (const message of channel.messages) {
      if (!messages.includes(message)) messages.push(message);
    }
  }
  if (components.length > 14) throw new Error("[net] replication shares at most 14 components");
  if (messages.length > 255) throw new Error("[net] replication has at most 255 messages");
  const signature = hashString(
    [
      ...components.map((c) => c.codec.signature),
      ...messages.map((m) => `${m.codec.signature}${m.reliable ? "" : "?"}`),
    ].join("|"),
  );
  return {
    name: "net.replication",
    build(b) {
      b.component(Networked, ...components.map((c) => c.def));
      // Other machines change this World, so it cannot be re-run or compared.
      b.provide(Replication, {
        backend: "net.replication",
        capabilities: { deterministic: false, rollback: false },
        layer: Layer.effect(
          Replication,
          Effect.gen(function* () {
            const config: ReplicationConfig = {
              components,
              messages,
              fingerprint: `world/${version}/${signature}`,
              session: undefined,
            };
            yield* Effect.addFinalizer(() => Effect.sync(() => config.session?.close()));
            return config;
          }),
        ),
      });
      b.beforeStep("net.replication", (app) => {
        const config = app.get(Replication);
        return () => config.session?.beforeStep();
      });
      b.frame("net.replication", (app) => {
        const config = app.get(Replication);
        return () => config.session?.frame();
      });
    },
  };
}
