import { EcsError, MAX_CAPACITY, type AnyComponentDef, type SparseComponentDef } from "@takten/ecs";

/** The plugin option that makes room for more of a component. */
const raisedBy = new WeakMap<AnyComponentDef, string>();

/**
 * The same component with room for another number of entities: the World knows components by their id. `option` is
 * the key in the `capacity` option of the plugin. When the component gets full during startup or in a step, `App` names
 * that option in the error.
 */
export function withCapacity(
  plugin: string,
  option: string,
  def: SparseComponentDef,
  capacity = def.capacity,
): SparseComponentDef {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) {
    throw new Error(
      `[${plugin}] capacity.${option} must be a whole number from 1 to ${MAX_CAPACITY}, got ${capacity}`,
    );
  }
  const sized = { ...def, capacity };
  raisedBy.set(sized, `capacity.${option} of the ${plugin} plugin`);
  return sized;
}

/** @internal `error`, or if a component is full, an error that also says which option to raise. */
export function explainOverflow(
  error: unknown,
  components: ReadonlyMap<string, AnyComponentDef>,
): unknown {
  let source = error;
  while (source instanceof Error && !(source instanceof EcsError)) source = source.cause;
  if (!(source instanceof EcsError) || source.code !== "CAPACITY_EXCEEDED") return error;
  const name = /Sparse component "([^"]+)"/.exec(source.message)?.[1];
  const def = name === undefined ? undefined : components.get(name);
  const option = def && raisedBy.get(def);
  if (option === undefined) return error;
  return new Error(`${(error as Error).message}; raise ${option}`, { cause: error });
}
