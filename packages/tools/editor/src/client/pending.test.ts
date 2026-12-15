import { expect, test } from "bun:test";

import { PendingKeys } from "./pending";

test("PendingKeys tracks in-flight destinations across form lifetimes and releases on settle or error", async () => {
  const pending = new PendingKeys();
  const keyA = "assets/maps/a.wfc.json";
  const keyB = "assets/maps/b.wfc.json";
  let resolveA!: (value: string) => void;
  let rejectB!: (error: Error) => void;
  let runsA = 0;

  const firstA = pending.run(keyA, () => {
    runsA++;
    return new Promise<string>((resolve) => {
      resolveA = resolve;
    });
  });

  expect(pending.has(keyA)).toBe(true);
  expect(pending.state.state.keys.has(keyA)).toBe(true);
  // Same destination is refused while first write is pending (e.g. after Cancel + reopen).
  expect(
    await pending.run(keyA, async () => {
      runsA++;
      return "dup";
    }),
  ).toBeUndefined();
  expect(runsA).toBe(1);

  // A different destination is not blocked, and errors still release its pending lock.
  const runB = pending.run(
    keyB,
    () =>
      new Promise<string>((_resolve, reject) => {
        rejectB = reject;
      }),
  );
  expect(pending.has(keyB)).toBe(true);
  rejectB(new Error("disk full"));
  await expect(runB).rejects.toThrow("disk full");
  expect(pending.has(keyB)).toBe(false);

  // Settling the first write releases keyA so future edits to it are allowed.
  resolveA("ok");
  expect(await firstA).toBe("ok");
  expect(pending.has(keyA)).toBe(false);
});
