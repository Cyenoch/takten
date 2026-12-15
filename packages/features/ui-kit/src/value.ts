import { read, type Reactive, type Signal } from "@takten/ui";

/** The value of a control: a signal that it writes itself, or a value with an `onChange`. */
export type Bindable<T> = Signal<T> | Reactive<T>;

export interface ValueProps<T> {
  readonly value: Bindable<T>;
  readonly onChange?: (value: T) => void;
}

const isSignal = <T>(value: Bindable<T>): value is Signal<T> =>
  typeof value === "function" && "set" in value;

export function useValue<T>({ value, onChange }: ValueProps<T>): {
  readonly get: () => T;
  readonly set: (value: T) => void;
} {
  return {
    get: () => read(value as Reactive<T>),
    set(next) {
      if (isSignal(value)) value.set(next);
      onChange?.(next);
    },
  };
}
