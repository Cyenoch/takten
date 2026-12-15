import { Effect, Schema, type Scope } from "effect";

/** Raised when a plugin tries to register a key that another plugin already owns. */
export class DuplicateRegistrationError extends Schema.TaggedError<DuplicateRegistrationError>()(
  "DuplicateRegistrationError",
  {
    what: Schema.String,
    key: Schema.String,
    owner: Schema.String,
    existingOwner: Schema.String,
    message: Schema.String,
  },
) {}

interface Entry<V> {
  readonly value: V;
  readonly owner: string;
}

/**
 * Scoped key-value registry for named plugin contributions (commands, routes, checks, panels, etc.).
 * `add` acquires the registration in the caller's `Scope` and automatically removes it when that scope closes.
 * Duplicate keys fail explicitly with `DuplicateRegistrationError`, naming both plugins.
 */
export class ScopedRegistry<K, V> {
  private readonly items = new Map<K, Entry<V>>();

  /** `what` is used in error messages, e.g. `"command"` or `"route"`. */
  constructor(readonly what: string) {}

  add(
    key: K,
    value: V,
    owner: string,
  ): Effect.Effect<void, DuplicateRegistrationError, Scope.Scope> {
    return Effect.acquireRelease(
      Effect.suspend(() => {
        const existing = this.items.get(key);
        if (existing !== undefined) {
          const keyText = String(key);
          return Effect.fail(
            new DuplicateRegistrationError({
              what: this.what,
              key: keyText,
              owner,
              existingOwner: existing.owner,
              message: `[host] plugin "${owner}" adds the ${this.what} "${keyText}", which "${existing.owner}" already has`,
            }),
          );
        }
        const entry: Entry<V> = { value, owner };
        this.items.set(key, entry);
        return Effect.succeed(entry);
      }),
      (entry) =>
        Effect.sync(() => {
          if (this.items.get(key) === entry) {
            this.items.delete(key);
          }
        }),
    ).pipe(Effect.asVoid);
  }

  get(key: K): V | undefined {
    return this.items.get(key)?.value;
  }

  ownerOf(key: K): string | undefined {
    return this.items.get(key)?.owner;
  }

  has(key: K): boolean {
    return this.items.has(key);
  }

  get size(): number {
    return this.items.size;
  }

  /** Entries in insertion order. */
  entries(): readonly (readonly [K, V])[] {
    return [...this.items].map(([key, { value }]) => [key, value] as const);
  }
}
