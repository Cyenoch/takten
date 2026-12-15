import { signal, type Signal } from "@takten/signals";

/** `Promise.withResolvers` is too new for many phones. */
export function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** What the person is asked to do now. */
export interface Request {
  readonly text: string;
  /** Labels of the buttons. */
  readonly answers: readonly string[];
  /** A pad that flashes and calls this when it is touched. */
  readonly onPad?: () => void;
  readonly answer: (index: number) => void;
}

export class Person {
  readonly request: Signal<Request | undefined> = signal<Request | undefined>(undefined);

  /** The index of the answer, or of the first once `done` resolves. */
  async ask(
    text: string,
    answers: readonly string[],
    { onPad, done }: { readonly onPad?: () => void; readonly done?: Promise<unknown> } = {},
  ): Promise<number> {
    const { promise, resolve } = deferred<number>();
    this.request.set({ text, answers, answer: resolve, ...(onPad ? { onPad } : {}) });
    void done?.then(() => resolve(0));
    const index = await promise;
    this.request.set(undefined);
    return index;
  }
}
