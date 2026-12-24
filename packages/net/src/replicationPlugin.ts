import {
  defineComponent,
  u16,
  u32,
  u8,
  type AnyDataComponentDef,
  type ComponentSchema,
  type ComponentSnapshot,
  type ScalarKeys,
  type World,
  type EntityId,
} from "@takten/ecs";
import type { Plugin } from "@takten/core";
import { hashString } from "@takten/math";
import { Context, Effect, Layer } from "effect";

import {
  decodeFixed,
  encodeFixed,
  fixedLayout,
  schemaCodec,
  type LayoutField,
  type FixedLayout,
  type SchemaCodec,
  type Values,
} from "./schemaCodec";
import type { PredictionProfile } from "./prediction";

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
  readonly projection?: FixedLayout<Values>;
  readonly bindColumns?: (world: World) => (eid: EntityId) => Values;
}

export interface ReplicateOptions<S extends ComponentSchema> {
  /** Only these columns, in wire order, are public. */
  readonly fields?: readonly LayoutField<keyof S & string>[];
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
  { fields, interpolate = {}, isValid, optional = false }: ReplicateOptions<S> = {},
): ReplicatedComponent {
  const component: AnyDataComponentDef = def;
  const projection: FixedLayout<Values> | undefined =
    fields && fixedLayout<readonly LayoutField[]>(fields);
  const interpolation = Object.entries(interpolate) as [string, Interpolation][];
  if (projection) {
    for (const { name, def: wire } of projection.fields) {
      const source = component.schema[name];
      const element = source?.isFixedArray ? source.element : source;
      const encoding = wire.isFixedArray ? wire.element : wire;
      if (
        !source ||
        !element ||
        element.kind === "eid" ||
        element.stringBytes !== undefined ||
        element.authoring?.role === "derived" ||
        source.isFixedArray !== wire.isFixedArray ||
        (source.isFixedArray && wire.isFixedArray && source.length !== wire.length) ||
        (element.kind === "bool") !== (encoding.kind === "bool") ||
        JSON.stringify(element.symbols) !== JSON.stringify(encoding.symbols)
      ) {
        throw new Error(
          "[net] " +
            def.name +
            "." +
            name +
            " requires a matching public ECS column, use Networked.id for references",
        );
      }
    }
    const positions = projection.fields.map((f) => f.name);
    interpolation.sort(([a], [b]) => positions.indexOf(a) - positions.indexOf(b));
    for (const [name, how] of interpolation) {
      const field = projection.fields.find((f) => f.name === name);
      if (
        !field ||
        field.def.isFixedArray ||
        field.def.kind === "bool" ||
        field.def.symbols ||
        !["linear", "angle"].includes(how)
      )
        throw new Error(
          "[net] " + def.name + "." + name + " requires an interpolatable public scalar",
        );
    }
  }
  return Object.freeze({
    def: component,
    projection,
    bindColumns:
      projection &&
      ((world: World) => {
        const columns = projection.fields.map(({ name }) => {
          const source = component.schema[name]!;
          const element = source.isFixedArray ? source.element : source;
          const col = world.col(component, name);
          const read = (at: number) =>
            element.symbols
              ? element.symbols[col[at]!]!
              : element.kind === "bool"
                ? col[at] !== 0
                : col[at]!;
          return {
            name,
            read: source.isFixedArray
              ? (row: number) =>
                  Array.from({ length: source.length }, (_, i) => read(row * source.length + i))
              : read,
          };
        });
        return (eid: EntityId) => {
          const row = world.indexOf(eid, component);
          const values: Values = Object.create(null);
          for (const c of columns) values[c.name] = c.read(row) as Values[string];
          return values;
        };
      }),
    codec: projection
      ? Object.freeze({
          signature: JSON.stringify([def.name, projection.signature]),
          byteLength: projection.byteLength,
          encode: (values: Values) => encodeFixed(projection, values),
          decode: (bytes: Uint8Array) => decodeFixed(projection, bytes),
        })
      : schemaCodec(def.name, def.schema),
    interpolate: Object.freeze(interpolation.map((pair) => Object.freeze(pair))),
    isValid: isValid as ((values: Values) => boolean) | undefined,
    optional,
  });
}

/** A typed message between machines, e.g. "I hit entity 12". */
export interface NetMessage<S extends ComponentSchema = ComponentSchema> {
  readonly name: string;
  readonly codec: SchemaCodec;
  readonly schema: S;
  readonly reliable: boolean;
  readonly disposition?: string;
}

export interface NetMessageOptions<K extends string = string> {
  /** Payload field identifying the action kind of a terminal outcome. */
  readonly disposition?: K;
  /**
   * True, the default: it arrives exactly once, and all such messages in order. False is for what the next one replaces,
   * e.g. where a player points: it may get lost, but never holds up others or arrives twice or after a newer one.
   */
  readonly reliable?: boolean;
}

export function defineNetMessage<const S extends ComponentSchema>(
  name: string,
  schema: S,
  { reliable = true, disposition }: NetMessageOptions<keyof S & string> = {},
): NetMessage<S> {
  if (disposition && (!schema[disposition] || schema[disposition].isFixedArray))
    throw new Error("[net] " + name + "." + disposition + " requires a scalar disposition key");
  return Object.freeze({
    name,
    schema,
    codec: Object.freeze(schemaCodec(name, schema)),
    reliable,
    disposition,
  });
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
  readonly prediction?: PredictionProfile;
  readonly components: readonly ReplicatedComponent[];
  readonly messages: readonly NetMessage[];
  readonly fingerprint: string;
  /** Set while a session runs. */
  session: { beforeStep(): void; frame(): void; close(): void } | undefined;
}

const profiles = new WeakMap<object, PredictionProfile>();
export const configuredPrediction = (builder: object) => profiles.get(builder);

export class Replication extends Context.Service<Replication, ReplicationConfig>()(
  "@takten/net/Replication",
) {}

/** What the App needs for `hostWorld` and `joinWorld`. Every machine adds it with the same options. */
export function replicationPlugin(options: ReplicationOptions): Plugin {
  return compileReplication(options);
}

export function compileReplication(
  options: ReplicationOptions,
  prediction?: PredictionProfile,
): Plugin {
  const { version, components, messages: rawMessages = [], claims = [] } = options;
  const messages = [...rawMessages];
  for (const channel of claims) {
    for (const message of channel.messages) {
      if (!messages.includes(message)) messages.push(message);
    }
  }
  if (components.length > 14) throw new Error("[net] replication shares at most 14 components");
  if (messages.length > 255) throw new Error("[net] replication has at most 255 messages");
  Object.freeze(messages);
  const signature = hashString(
    [
      ...components.map((c) => c.codec.signature),
      ...messages.map((m) => `${m.codec.signature}${m.reliable ? "" : "?"}`),
    ].join("|"),
  );
  return {
    name: "net.replication",
    build(b) {
      if (prediction) {
        const { stepRate, rollback, deterministic } = b.options;
        if (
          stepRate !== prediction.stepRate ||
          rollback !== false ||
          deterministic !== false ||
          b.has("net")
        ) {
          throw new Error(
            "[net] predicted world requires stepRate=" +
              prediction.stepRate +
              ", rollback=false, deterministic=false, no net sync plugin; got " +
              JSON.stringify({ stepRate, rollback, deterministic, net: b.has("net") }),
          );
        }
        profiles.set(b, prediction);
      }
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
              prediction,
              fingerprint: prediction?.fingerprint ?? `world/${version}/${signature}`,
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
      b.presentationFrame("net.replication", (app) => {
        const config = app.get(Replication);
        return () => config.session?.frame();
      });
    },
  };
}
